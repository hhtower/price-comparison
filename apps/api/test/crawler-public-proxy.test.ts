import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crawlerProxyAdmission, createCrawlerHandler } from '../src/workers/crawler.worker.js';
import { readCrawlerConfig } from '../src/config/env.js';
import { createCrawlerTransport } from '../src/crawler/transport.js';
import { platformForUrl } from '../src/platforms/index.js';

test('the default transport uses the configured proxy without exposing credentials', async () => {
  const config = readCrawlerConfig({ CRAWLER_PROXIES: 'http://user:secret@proxy.example' });
  assert.equal(config.publicProxyUrl, config.proxies[0]);
  const { pool } = createCrawlerTransport(config, undefined, {});
  const lease = await pool.acquire();
  assert.equal(lease.proxyUrl, config.proxies[0]);
  lease.release();
  await pool.close();
  assert.throws(() => readCrawlerConfig({ CRAWLER_PROXIES: 'wrong:secret' }),
    (error: Error) => error.message.includes('CRAWLER_PROXIES') && !error.message.includes('secret'));
});

test('storefront admission checks the same pinned, pooled or independent route as the handler', () => {
  const shop = { url: 'https://store.invalid', protocol: 'xingbao' };
  const pinned = 'http://first.invalid';
  const checks: Array<[string | undefined, string | undefined]> = [];
  const pool = { hasReadyEndpoint: (url?: string, platformId?: string) => { checks.push([url, platformId]); return false; } };
  assert.equal(crawlerProxyAdmission(pool, { publicProxyUrl: pinned })(shop), false);
  assert.equal(crawlerProxyAdmission(pool, {})(shop), false);
  assert.equal(crawlerProxyAdmission(pool, { selfHostedProxyUrl: 'http://independent.invalid' })(shop), true);
  assert.equal(crawlerProxyAdmission(pool, {})({ url: 'https://www.16688.com.cn/shop', protocol: null }), false);
  assert.deepEqual(checks, [[pinned, 'xingbao'], [undefined, 'xingbao'], [undefined, '16688']]);
});

test('Yunmao has its own admission and request identity without a second protocol', async () => {
  const shop = { id: 1n, url: 'https://catfk.com/shop/test', protocol: 'liandong', enabled: true, deleted_at: null };
  assert.equal(platformForUrl(shop.url).id, 'liandong');
  const seen: (string | undefined)[] = [];
  const admit = crawlerProxyAdmission({ hasReadyEndpoint: (_url, id) => { seen.push(id); return true; } }, {});
  admit(shop);
  admit({ ...shop, protocol: null });
  admit({ ...shop, url: 'https://wzyp.cn/shop/test' });
  admit({ ...shop, url: 'https://catfk.com.example/shop/test' });
  const selected = { selectAll: () => selected, where: () => selected, executeTakeFirst: async () => shop, execute: async () => [] };
  const database = { selectFrom: () => selected, updateTable: () => ({ set: () => selected }),
    transaction: () => ({ execute: async () => {} }) } as never;
  const handler = createCrawlerHandler(database, {} as never, {
    fetchFactory: (_signal, _observe, id) => { seen.push(id); throw new Error('stop before network'); },
  });
  await assert.rejects(handler({ kind: 'fetch_run', id: 1n, attempts: 1n, claimed_by: 'test',
    lease_until: new Date(Date.now() + 30000), row: { shop_id: 1n, claim_token: 'test' } }), /stop before network/);
  assert.deepEqual(seen, ['yunmao', 'yunmao', 'liandong', 'liandong', 'yunmao']);
});

test('shop response checks see the protected response before parsing and can stop the crawl', async () => {
  const shop = { id: 1n, url: 'https://custom.example/', protocol: 'public-products-v1', enabled: true, deleted_at: null };
  const selected = { selectAll: () => selected, where: () => selected, executeTakeFirst: async () => shop,
    leftJoin: () => selected, distinctOn: () => selected, select: () => selected, orderBy: () => selected, execute: async () => [] };
  const database = { selectFrom: () => selected, updateTable: () => ({ set: () => selected }),
    transaction: () => ({ execute: async () => {} }) } as never;
  const reason = new Error('shop unavailable');
  const response = new Response('not a product');
  const handler = createCrawlerHandler(database, {} as never, {
    fetchFactory: (_signal, _observe, platformId) => {
      assert.equal(platformId, shop.protocol);
      return globalThis.fetch;
    },
    publicFetchFactory: async () => ({ fetch: async () => response, close: async () => {}, dial: async () => ({ ok: true, ms: 0 }) }),
    checkResponse: async (protocol, url, result) => {
      assert.equal(protocol, shop.protocol);
      assert.equal(url.origin, new URL(shop.url).origin);
      assert.equal(result, response);
      throw reason;
    },
  });
  await assert.rejects(handler({ kind: 'fetch_run', id: 1n, attempts: 1n, claimed_by: 'test',
    lease_until: new Date(Date.now() + 30000), row: { shop_id: 1n, claim_token: 'test' } }), error => error === reason);
});

for (const [url, protocol] of [['https://custom.example/', 'public-products-v1'], ['https://ouvg.top/', 'dujiaoka'], ['https://chong.nerver.cc/', 'orion-key'], ['https://douyiner.cn/', 'acg-faka'], ['https://geminipro.vip/', 'emshop'], ['https://catcard.uk/', 'catcard'], ['https://lemon-watermelon.com/', 'acg-faka-v5']]) {
test(`custom protocol ${protocol} uses the configured proxy and public-address validation on ${url}`, async () => {
  const shop = { id: 1n, url, protocol, enabled: true, deleted_at: null };
  const selected = { selectAll: () => selected, where: () => selected, executeTakeFirst: async () => shop };
  const diagnostic = { set: () => diagnostic, where: () => diagnostic, execute: async () => [] };
  const database = {
    selectFrom: () => selected,
    updateTable: () => diagnostic,
    transaction: () => ({ execute: async () => {} }),
  } as never;
  const reason = new Error('stop before network');
  const handler = createCrawlerHandler(database, {} as never, {
    fetchFactory: () => globalThis.fetch,
    publicProxyUrl: 'http://domestic.example:24976',
    publicFetchFactory: async (_proxy, options) => {
      assert.equal(options?.serverProxyUrl, 'http://domestic.example:24976');
      assert.ok(options?.signal);
      assert.notEqual(options?.proxyDns, true);
      throw reason;
    },
  });
  await assert.rejects(handler({ kind: 'fetch_run', id: 1n, attempts: 1n, claimed_by: 'test',
    lease_until: new Date(Date.now() + 30000), row: { shop_id: 1n, claim_token: 'test' } }), error => error === reason);
});
}

// 自建站出口覆盖：配置 CRAWLER_SELFHOSTED_PROXY_URL 后公共客户端改走自建出口，缺省仍回退 publicProxyUrl。
test('custom protocol uses selfHostedProxyUrl when configured', async () => {
  const shop = { id: 1n, url: 'https://custom.example/', protocol: 'public-products-v1', enabled: true, deleted_at: null };
  const selected = { selectAll: () => selected, where: () => selected, executeTakeFirst: async () => shop };
  const diagnostic = { set: () => diagnostic, where: () => diagnostic, execute: async () => [] };
  const database = {
    selectFrom: () => selected,
    updateTable: () => diagnostic,
    transaction: () => ({ execute: async () => {} }),
  } as never;
  const reason = new Error('stop before network');
  const handler = createCrawlerHandler(database, {} as never, {
    fetchFactory: () => globalThis.fetch,
    publicProxyUrl: 'http://domestic.example:24976',
    selfHostedProxyUrl: 'http://172.17.0.1:12795',
    publicFetchFactory: async (_proxy, options) => {
      assert.equal(options?.serverProxyUrl, 'http://172.17.0.1:12795');
      assert.equal(options?.proxyDns, true);
      throw reason;
    },
  });
  await assert.rejects(handler({ kind: 'fetch_run', id: 1n, attempts: 1n, claimed_by: 'test',
    lease_until: new Date(Date.now() + 30000), row: { shop_id: 1n, claim_token: 'test' } }), error => error === reason);
});
