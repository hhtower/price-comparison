import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProxyPool } from '../src/crawler/proxy-pool.js';

function harness(urls: string[], cooldownMs = 50) {
  let clock = 0;
  const sleeps: number[] = [];
  const dispatchers = new Map(urls.map(u => [u, { dispatcher: u }]));
  const pool = new ProxyPool(urls, {
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    cooldownMs,
    dispatcherFactory: url => dispatchers.get(url) as never,
  });
  return { pool, sleeps, clock: () => clock };
}

test('bounded leases return capacity once on cancellation', async () => {
  const capacity = { available: 1 };
  const pool = new ProxyPool(['http://proxy'], {
    capacity: new Map([['http://proxy', capacity]]), dispatcherFactory: () => ({}) as never,
  });
  const controller = new AbortController();
  const lease = await pool.acquire(controller.signal);
  assert.equal(pool.hasReadyEndpoint(), false);
  const waiting = pool.acquire();
  controller.abort();
  lease.release();
  (await waiting).reportSuccess();
  assert.equal(capacity.available, 1);
});

test('acquire round-robins healthy entries per crawl run', async () => {
  const { pool } = harness(['http://a', 'http://b']);
  assert.equal((await pool.acquire()).proxyUrl, 'http://a');
  assert.equal((await pool.acquire()).proxyUrl, 'http://b');
  assert.equal((await pool.acquire()).proxyUrl, 'http://a');
});

test('empty pool yields a direct lease that ignores health reports', async () => {
  const { pool } = harness([]);
  const lease = await pool.acquire();
  assert.equal(lease.proxyUrl, null);
  assert.equal(lease.dispatcher, undefined);
  lease.reportFailure('connection');
  assert.equal((await pool.acquire()).proxyUrl, null);
});

test('failed connection cools down and rotation skips it', async () => {
  const { pool } = harness(['http://a', 'http://b']);
  const a = await pool.acquire();          // http://a
  a.reportFailure('connection');
  assert.equal((await pool.acquire()).proxyUrl, 'http://b');
  assert.equal((await pool.acquire()).proxyUrl, 'http://b'); // a 仍冷却
});

test('each failed connection uses the same cooldown', async () => {
  const { pool, sleeps } = harness(['http://a']);
  for (let attempt = 0; attempt < 3; attempt++) (await pool.acquire()).reportFailure('connection');
  (await pool.acquire()).release();
  assert.deepEqual(sleeps, [50, 50, 50]);
});

test('acquire waits for the earliest cooldown when all entries are cooling', async () => {
  const { pool, sleeps } = harness(['http://a', 'http://b']);
  (await pool.acquire()).reportFailure('connection');
  (await pool.acquire()).reportFailure('connection');
  const lease = await pool.acquire();
  assert.equal(lease.proxyUrl, 'http://a');
  assert.deepEqual(sleeps, [50]);
});

test('default cooldown wait stops on cancellation and preserves the abort reason', async () => {
  const pool = new ProxyPool(['http://proxy.invalid'], {
    cooldownMs: 50, dispatcherFactory: () => ({}) as never,
  });
  (await pool.acquire()).reportFailure('connection');
  const controller = new AbortController();
  const reason = new Error('crawl cancelled');
  const waiting = pool.acquire(controller.signal);
  controller.abort(reason);
  await assert.rejects(waiting, error => error === reason);
});

test('an older successful lease cannot clear a newer failure or reuse the cooled proxy', async () => {
  const { pool, sleeps } = harness(['http://a']);
  const old = await pool.acquire();
  const failing = await pool.acquire();
  failing.reportFailure('connection');
  old.reportSuccess();
  assert.equal(old.isHealthy(), false);
  await pool.acquire();
  assert.deepEqual(sleeps, [50]);
});

test('route-restricted acquisition waits for SOCKS recovery instead of using a healthy HTTP proxy', async () => {
  const { pool, sleeps } = harness(['http://domestic', 'socks5://overseas']);
  const onlySocks = (url: string) => url.startsWith('socks5://');
  const first = await pool.acquire(undefined, undefined, undefined, onlySocks);
  assert.equal(first.proxyUrl, 'socks5://overseas');
  first.reportFailure('connection');
  const recovered = await pool.acquire(undefined, 'http://domestic', undefined, onlySocks);
  assert.equal(recovered.proxyUrl, 'socks5://overseas');
  assert.deepEqual(sleeps, [50]);
  recovered.reportSuccess();
  assert.equal((await pool.acquire()).proxyUrl, 'http://domestic');
});

test('route-restricted acquisition fails closed when no eligible proxies exist', async () => {
  for (const urls of [[], ['http://domestic']]) {
    const { pool } = harness(urls);
    await assert.rejects(pool.acquire(undefined, undefined, undefined, url => url.startsWith('socks5://')));
  }
});

test('authentication failure of all eligible SOCKS proxies cannot fall back to HTTP', async () => {
  const { pool } = harness(['http://domestic', 'socks5://overseas']);
  const onlySocks = (url: string) => url.startsWith('socks5://');
  (await pool.acquire(undefined, undefined, undefined, onlySocks)).reportFailure('authentication');
  await assert.rejects(pool.acquire(undefined, undefined, undefined, onlySocks), { name: 'ProxyAuthenticationError' });
});

test('readiness includes direct mode and healthy entries without reserving a lease', async () => {
  assert.equal(new ProxyPool([]).hasReadyEndpoint(), true);
  const { pool } = harness(['http://a', 'http://b']);
  assert.equal(pool.hasReadyEndpoint(), true);
  (await pool.acquire()).reportFailure('connection');
  assert.equal(pool.hasReadyEndpoint(), true);
  assert.equal(pool.hasReadyEndpoint('http://a'), false);
  assert.equal(pool.hasReadyEndpoint('http://b'), true);
  assert.equal(pool.hasReadyEndpoint('http://unknown'), false);
  (await pool.acquire()).reportFailure('authentication');
  assert.equal(pool.hasReadyEndpoint(), false);
});

test('readiness excludes cooling and disabled endpoints', async () => {
  let now = 0;
  const pool = new ProxyPool(['http://a'], { now: () => now, dispatcherFactory: () => ({}) as never });
  (await pool.acquire()).reportFailure('connection');
  now = 4_999;
  assert.equal(pool.hasReadyEndpoint(), false);
  now = 5_000;
  assert.equal(pool.hasReadyEndpoint(), true);
  const leases = await Promise.all([pool.acquire(), pool.acquire()]);
  for (const lease of leases) lease.release();
  (await pool.acquire()).reportFailure('authentication');
  now = 1_000_000;
  assert.equal(pool.hasReadyEndpoint(), false);
  assert.equal(pool.snapshot().proxy_unavailable_ms, now);
  await assert.rejects(pool.acquire(), { name: 'ProxyAuthenticationError' });
});
