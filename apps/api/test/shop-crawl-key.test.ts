import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptCrawlKey, decryptCrawlKey, validateCrawlKey } from '../src/shops/crawl-key.js';
import { ShopsService } from '../src/shops/shops.service.js';
import { ProtocolDetectionService } from '../src/platforms/protocol-detection.service.js';
import { feedPage } from './fixtures/catalog-feed.js';
import { FX_URL } from '../src/platforms/exchange-rate.js';

const secret = 'merchant_readonly_test_key';
const url = 'https://shop.example/';

function configure(t: any) {
  const previous = process.env.CRAWLER_KEY_ENCRYPTION_KEY;
  process.env.CRAWLER_KEY_ENCRYPTION_KEY = '7'.repeat(64);
  t.after(() => {
    if (previous === undefined) delete process.env.CRAWLER_KEY_ENCRYPTION_KEY;
    else process.env.CRAWLER_KEY_ENCRYPTION_KEY = previous;
  });
}

test('crawl keys use randomized authenticated encryption bound to the source origin', t => {
  configure(t);
  const first = encryptCrawlKey(secret, url)!;
  assert.notEqual(first, encryptCrawlKey(secret, url));
  assert.ok(!first.includes(secret));
  assert.equal(decryptCrawlKey(first, url), secret);
  assert.throws(() => decryptCrawlKey(first, 'https://another.example/'));
  const parts = first.split('.');
  parts[3] = Buffer.from('tampered').toString('base64url');
  assert.throws(() => decryptCrawlKey(parts.join('.'), url));
  process.env.CRAWLER_KEY_ENCRYPTION_KEY = '8'.repeat(64);
  assert.throws(() => decryptCrawlKey(first, url));
});

test('missing encryption config fails closed while public feeds and revocation remain usable', t => {
  configure(t);
  delete process.env.CRAWLER_KEY_ENCRYPTION_KEY;
  assert.throws(() => encryptCrawlKey(secret, url), /CRAWLER_KEY_ENCRYPTION_KEY/);
  assert.equal(encryptCrawlKey('', url), null);
  assert.equal(decryptCrawlKey(null, url), undefined);
  for (const value of ['x'.repeat(515), `${secret}\r\nother: header`, `${secret} `]) {
    assert.throws(() => validateCrawlKey(value), error => {
      assert.ok(!String(error).includes(value));
      return true;
    });
  }
});

test('merchant-issued keys retain their value without a platform-generated format or minimum length', t => {
  configure(t);
  for (const value of ['tiny', 'vendor.key-v2_2026/abc+123==']) {
    assert.equal(decryptCrawlKey(encryptCrawlKey(value, url), url), value);
  }
  assert.throws(() => validateCrawlKey(''));
});

for (const status of [401, 403, 429]) {
  for (const apiKey of [secret, undefined]) {
    test(`merchant HTTP ${status} ends ${apiKey ? 'authorized' : 'public'} detection without switching egresses`, async () => {
      let requests = 0;
      const pauses: Array<{ host: string; ms: number }> = [];
      const detector = new ProtocolDetectionService({
        lookup: async () => [{ address: '8.8.8.8', family: 4 }], egresses: [{}, {}],
        limiter: { acquire: async () => {}, pause: async (host: string, ms: number) => { pauses.push({ host, ms }); } } as any,
        fetchImpl: async () => {
          requests++;
          return new Response(null, { status, headers: { 'retry-after': '3600' } });
        },
      });
      const result = await detector.detect(url, 'catalog-json-v1', undefined, apiKey);
      assert.equal(result.status, 'failed');
      assert.equal(requests, 1);
      assert.equal(result.attempts[0]?.reason, status === 429 ? '商家限制采集频率，请稍后重试' : '商家拒绝采集，请确认密钥或授权');
      assert.deepEqual(pauses, [{ host: 'shop.example', ms: 3600000 }]);
      assert.ok(!JSON.stringify(result).includes(secret));
    });
  }
}

test('automatic detection stops at a standard endpoint denial without trying another egress', async () => {
  let standardRequests = 0;
  const detector = new ProtocolDetectionService({
    lookup: async () => [{ address: '8.8.8.8', family: 4 }], egresses: [{}, {}],
    fetchImpl: async input => {
      if (new URL(String(input)).pathname === '/.well-known/shijia-catalog.json') {
        standardRequests++;
        return new Response(null, { status: 401 });
      }
      return new Response(null, { status: 404 });
    },
  });
  assert.equal((await detector.detect(url)).status, 'failed');
  assert.equal(standardRequests, 1);
});

test('credentialed detection probes only the standard endpoint and never follows redirects', async () => {
  const calls: string[] = [];
  const detector = new ProtocolDetectionService({
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: async (input, init) => {
      calls.push(String(input));
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${secret}`);
      return Response.json(feedPage());
    },
  });
  assert.equal((await detector.detect(url, undefined, undefined, secret)).protocol, 'catalog-json-v1');
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!).pathname, '/.well-known/shijia-catalog.json');
  await assert.rejects(detector.detect(url, 'unknown', undefined, secret), { code: 'INVALID_SHOP_PROTOCOL' });
  assert.equal(calls.length, 1);
  const redirect = new ProtocolDetectionService({
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: async input => {
      assert.equal(new URL(String(input)).origin, new URL(url).origin);
      return new Response(null, { status: 302, headers: { location: 'https://other.example/' } });
    },
  });
  const result = await redirect.detect(url, undefined, undefined, secret);
  assert.equal(result.status, 'failed');
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('credentialed detection retains private DNS protection', async () => {
  let sent = false;
  const detector = new ProtocolDetectionService({
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    fetchImpl: async () => { sent = true; return Response.json(feedPage()); },
  });
  assert.equal((await detector.detect(url, undefined, undefined, secret)).status, 'failed');
  assert.equal(sent, false);
});

test('USD standard detection pins the official rate request without merchant credentials', async () => {
  const calls: string[] = [], resolved: string[] = [];
  const detector = new ProtocolDetectionService({
    lookup: async host => { resolved.push(host); return [{ address: '8.8.8.8', family: 4 }]; },
    fetchImpl: async (input, init) => {
      calls.push(String(input));
      if (String(input) === FX_URL) {
        assert.equal(new Headers(init?.headers).get('authorization'), null);
        return Response.json({ cny: { usd: 0.125 } });
      }
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${secret}`);
      return Response.json(feedPage({ currency: 'USD' }));
    },
  });
  const result = await detector.detect(url, 'catalog-json-v1', undefined, secret);
  assert.equal(result.status, 'matched');
  assert.equal(result.products[0]?.price, '100.00');
  assert.equal(result.products[0]?.sourceCurrency, 'USD');
  assert.equal(calls.length, 2);
  assert.ok(resolved.includes(new URL(FX_URL).hostname));
});

test('rotation is verified, revocation works offline, and source changes cannot silently reuse a key', async t => {
  configure(t);
  const ciphertext = encryptCrawlKey(secret, url)!;
  const current = { id: 1n, url, protocol: 'catalog-json-v1', crawl_key_ciphertext: ciphertext };
  const writes: any[] = [], checks: any[] = [];
  const service = new ShopsService({
    findById: async () => current,
    update: async (_id: bigint, input: any, expected: any) => { writes.push({ input, expected }); return current; },
  } as any, {
    resolveShopUrl: async (value: string) => value,
    requireMatch: async (...args: any[]) => { checks.push(args); return 'catalog-json-v1'; },
  } as any);
  await assert.rejects(service.update(1n, { url: 'https://other.example/' }), { code: 'CRAWL_KEY_SOURCE_CHANGED' });
  await assert.rejects(service.update(1n, { protocol: 'unknown' }), { code: 'CRAWL_KEY_SOURCE_CHANGED' });
  assert.equal(writes.length, 0);
  await service.update(1n, { crawlKey: 'replacement_readonly_key' });
  assert.deepEqual(checks, [[url, 'catalog-json-v1', 'replacement_readonly_key']]);
  assert.equal(writes[0].expected.crawl_key_ciphertext, ciphertext);
  await service.update(1n, { crawlKey: '' });
  assert.equal(writes[1].input.crawlKey, '');
  assert.equal(checks.length, 1);
  await service.update(1n, { name: 'Renamed' });
  assert.equal(checks.length, 1);
});
