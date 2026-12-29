import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ShopSubmissionsService } from '../src/shop-submissions/shop-submissions.service.js';
import { ShopsService } from '../src/shops/shops.service.js';
import { ProtocolDetectionService } from '../src/platforms/protocol-detection.service.js';
import { platforms } from '../src/platforms/index.js';

const resolveShopUrl = async (url: string) => url;

function harness(match: () => Promise<string>) {
  const writes: any[] = [];
  const row = { id: 1n, name: '示例商铺', url: 'https://merchant.example/', platform: '', status: 'pending' };
  const shops = { upsert: async (input: any) => { writes.push(input); return { ...input, id: 8n }; }, enqueueRefresh: async () => [] };
  const submissions = { findById: async () => row, review: async () => ({ ...row, status: 'approved' }),
    approve: async (_id: bigint, _reviewer: string, createShop: any) => { const shop = await createShop(row, {}); return { ...row, shop_id: shop.id, status: 'approved' }; } };
  return { service: new ShopSubmissionsService(submissions as any, shops as any, { requireMatch: match, resolveShopUrl } as any), writes };
}

test('approval saves the verified protocol independently of the submitted platform label', async () => {
  const { service, writes } = harness(async () => 'catalog-json-v1');
  await service.review(1n, 'approve', 'admin');
  assert.equal(writes[0]?.protocol, 'catalog-json-v1');
  assert.equal(writes[0]?.platform, '');
});

test('unverified approval never creates or enables a shop', async () => {
  const { service, writes } = harness(async () => { throw new Error('unknown protocol'); });
  await assert.rejects(service.review(1n, 'approve', 'admin'), /unknown protocol/);
  assert.deepEqual(writes, []);
});

test('rejecting a submission does not access its network endpoint', async () => {
  let detected = false;
  const { service, writes } = harness(async () => { detected = true; return 'catalog-json-v1'; });
  await service.review(1n, 'reject', 'admin');
  assert.equal(detected, false); assert.equal(writes.length, 0);
});

test('editing a bound shop verifies a new protocol or changed URL before persisting', async () => {
  const updates: any[] = []; const checks: any[] = [];
  const shops = { findById: async () => ({ id: 1n, url: 'https://merchant.example/', protocol: 'catalog-json-v1' }), update: async (_id: bigint, value: any) => { updates.push(value); return value; } };
  const detector = { resolveShopUrl, requireMatch: async (...args: any[]) => { checks.push(args); return 'catalog-json-v1'; } };
  const service = new ShopsService(shops as any, detector as any);
  await service.update(1n, { url: 'https://another.example/' });
  assert.deepEqual(checks, [['https://another.example/', 'catalog-json-v1']]);
  assert.equal(updates[0].protocol, 'catalog-json-v1');
  await service.update(1n, { name: '新名称' });
  assert.equal(checks.length, 1);
});

test('shop creation normalizes fields and rejects invalid input before probing or writing', async () => {
  const writes: any[] = [], probes: any[] = [];
  const shops = { upsert: async (input: any) => { writes.push(input); return input; } };
  const protocols = { resolveShopUrl, requireMatch: async (...args: any[]) => { probes.push(args); return 'catalog-json-v1'; } };
  const service = new ShopsService(shops as any, protocols as any);
  const input = { name: ' Shop ', platform: ' Store ', url: 'https://EXAMPLE.COM', protocol: '', enabled: true };
  for (const invalid of [{ name: ' ' }, { platform: ' ' }, { url: 'file:///tmp/shop' }]) {
    await assert.rejects(service.upsert({ ...input, ...invalid }), { code: 'url' in invalid ? 'INVALID_URL' : 'REQUIRED_FIELD' });
  }
  assert.equal(probes.length, 0);
  assert.equal(writes.length, 0);
  await service.upsert(input);
  assert.deepEqual(probes, [['https://example.com/', undefined]]);
  assert.deepEqual(writes, [{ name: 'Shop', platform: 'Store', url: 'https://example.com/', protocol: 'catalog-json-v1', enabled: true }]);
});

test('平台店铺身份只能来自指定域名的探测结果，失败不能自动通过', async context => {
  const source = 'https://stores.example/alias';
  const canonical = 'https://stores.example/123';
  let target = canonical;
  platforms.push({ ...platforms[0]!, hosts: ['stores.example'], resolveShopUrl: async (url, request) => {
    const response = await request(new URL('/identity', url));
    return (await response.json()).url;
  } });
  context.after(() => { platforms.pop(); });
  const detector = new ProtocolDetectionService({ lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: async () => Response.json({ url: target }) });
  assert.equal(await detector.resolveShopUrl(source), canonical);
  assert.equal(await detector.resolveShopUrl('https://other.example/alias'), 'https://other.example/alias');
  for (target of ['https://other.example/123', 'https://key@stores.example/123', 'invalid']) {
    await assert.rejects(detector.resolveShopUrl(source), { code: 'SHOP_IDENTITY_UNVERIFIED' });
  }
});
