import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCrawlerHandler, createCrawlerWorker } from '../src/workers/crawler.worker.js';
import { readCrawlerConfig } from '../src/config/env.js';
import { catalogEngine } from '../src/crawler/transport.js';

test('the default worker handles one shop at a time', async () => {
  const worker = createCrawlerWorker({} as never);
  assert.equal(worker.concurrency, 1);
  await worker.stop();
});

test('the default transport uses the configured proxy without exposing credentials', async () => {
  const config = readCrawlerConfig({ CRAWLER_PROXIES: 'http://user:secret@proxy.example,http://other.example' });
  assert.equal(config.publicProxyUrl, config.proxies[0]);
  assert.ok(catalogEngine);
  const { pool } = catalogEngine(config, undefined, {});
  const lease = await pool.acquire();
  assert.equal(lease.proxyUrl, config.proxies[0]);
  lease.release();
  const next = await pool.acquire();
  assert.equal(next.proxyUrl, config.proxies[0]);
  next.release();
  await pool.close();
  assert.throws(() => readCrawlerConfig({ CRAWLER_PROXIES: 'wrong:secret' }),
    (error: Error) => error.message.includes('CRAWLER_PROXIES') && !error.message.includes('secret'));
});

test('standard catalogs always use public-address validation and the configured proxy', async () => {
  const url = 'https://merchant.example/', protocol = 'catalog-json-v1';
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
