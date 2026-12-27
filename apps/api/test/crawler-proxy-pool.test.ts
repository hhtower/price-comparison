import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FixedProxy } from '../src/crawler/proxy-pool.js';

function harness(url?: string) {
  let clock = 0;
  const sleeps: number[] = [];
  const pool = new FixedProxy(url, {
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    dispatcherFactory: () => ({}) as never,
  });
  return { pool, sleeps };
}

test('empty pool yields a direct lease that ignores health reports', async () => {
  const { pool } = harness();
  const lease = await pool.acquire();
  assert.equal(lease.proxyUrl, null);
  assert.equal(lease.dispatcher, undefined);
  lease.reportFailure('connection');
  assert.equal((await pool.acquire()).proxyUrl, null);
});

test('each failed connection uses the same cooldown', async () => {
  const { pool, sleeps } = harness('http://a');
  for (let attempt = 0; attempt < 3; attempt++) (await pool.acquire()).reportFailure('connection');
  (await pool.acquire()).release();
  assert.deepEqual(sleeps, [5000, 5000, 5000]);
});

test('default cooldown wait stops on cancellation and preserves the abort reason', async () => {
  const pool = new FixedProxy('http://proxy.invalid', {
    dispatcherFactory: () => ({}) as never,
  });
  (await pool.acquire()).reportFailure('connection');
  const controller = new AbortController();
  const reason = new Error('crawl cancelled');
  const waiting = pool.acquire(controller.signal);
  controller.abort(reason);
  await assert.rejects(waiting, error => error === reason);
});

test('an older successful lease cannot clear a newer failure or reuse the cooled proxy', async () => {
  const { pool, sleeps } = harness('http://a');
  const old = await pool.acquire();
  const failing = await pool.acquire();
  failing.reportFailure('connection');
  old.reportSuccess();
  assert.equal(old.isHealthy(), false);
  await pool.acquire();
  assert.deepEqual(sleeps, [5000]);
});

test('route-restricted acquisition cannot fall back to direct or another protocol', async () => {
  for (const url of [undefined, 'http://domestic']) {
    const { pool } = harness(url);
    await assert.rejects(pool.acquire(undefined, undefined, undefined, address => address.startsWith('socks5://')));
  }
});

test('readiness excludes cooling and disabled endpoints', async () => {
  let now = 0;
  const pool = new FixedProxy('http://a', { now: () => now, dispatcherFactory: () => ({}) as never });
  (await pool.acquire()).reportFailure('connection');
  now = 4_999;
  assert.equal(pool.ready(), false);
  now = 5_000;
  assert.equal(pool.ready(), true);
  const leases = await Promise.all([pool.acquire(), pool.acquire()]);
  for (const lease of leases) lease.release();
  (await pool.acquire()).reportFailure('authentication');
  now = 1_000_000;
  assert.equal(pool.ready(), false);
  assert.equal(pool.snapshot().proxy_unavailable_ms, now);
  await assert.rejects(pool.acquire(), { name: 'ProxyAuthenticationError' });
});
