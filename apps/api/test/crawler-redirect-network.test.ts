import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunFetchFactory } from '../src/crawler/fetch-client.js';
import { ProxyPool } from '../src/crawler/proxy-pool.js';
import { createQualityFetch, getQualityRequest } from '../src/quality/quality-network.js';
import { HostRateLimiter } from '../src/crawler/rate-limiter.js';
const proxy = 'http://user:secret@proxy.example:8080';
function fixture(reply: (url: URL, init: any) => Response, address = '8.8.8.8', maxResponseBytes?: number) {
  const admitted: string[] = [], lookedUp: string[] = [], paused: string[] = [], sent: string[] = [];
  const originalDispatcher = {};
  const pool = new ProxyPool([proxy], { dispatcherFactory: () => originalDispatcher as never });
  const options = {
    pool, publicProxyUrl: proxy, maxResponseBytes,
    limiter: { acquire: async (host: string) => { admitted.push(host); }, pause: async (host: string) => { paused.push(host); } } as never,
    lookup: async (host: string) => { lookedUp.push(host); return [{ address, family: 4 }]; },
    fetchImpl: (async (input: string, init: any) => {
      sent.push(String(input));
      return reply(new URL(input), init);
    }) as never,
  };
  return { fetch: createRunFetchFactory(options)(new AbortController().signal),
    admitted, lookedUp, paused, sent, originalDispatcher, pool };
}

test('unknown redirect domains use validated pinned proxy connections and the source budget', async () => {
  const origins = ['original.example', 'moved.example', 'third.example'];
  const f = fixture((url, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.body, '{"shop_no":"S1"}');
    const next = origins[origins.indexOf(url.hostname) + 1];
    if (url.hostname === origins[0]) assert.equal(init.dispatcher, f.originalDispatcher);
    else {
      assert.notEqual(init.dispatcher, f.originalDispatcher);
      assert.equal(init.dispatcher.constructor.name, 'ProxyAgent');
    }
    return next ? new Response(null, { status: 301, headers: { location: `https://${next}/v2/list` } })
      : Response.json({ code: 1, data: { list: [] } });
  });
  const response = await f.fetch('https://original.example/list', { method: 'POST', body: '{"shop_no":"S1"}' });
  assert.equal(response.status, 200);
  assert.deepEqual(f.lookedUp, ['moved.example', 'third.example']);
  assert.deepEqual(f.admitted, ['original.example', 'original.example', 'moved.example', 'original.example', 'third.example']);
  assert.equal(f.pool.snapshot().proxy_connection_failure ?? 0, 0);
});

test('private redirect DNS is rejected before a target connection or proxy health penalty', async () => {
  const f = fixture(() => new Response(null, { status: 302, headers: { location: 'https://private.example/list' } }), '127.0.0.1');
  await assert.rejects(f.fetch('https://original.example/list'), /公网/);
  assert.deepEqual(f.sent, ['https://original.example/list']);
  assert.equal(f.pool.snapshot().proxy_connection_failure ?? 0, 0);
});

test('following a redirect preserves the original configured response size limit', async () => {
  const payload = JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) });
  const f = fixture(url => url.hostname === 'original.example'
    ? new Response(null, { status: 301, headers: { location: 'https://moved.example/list' } })
    : new Response(payload, { headers: { 'content-type': 'application/json' } }), '8.8.8.8', 4 * 1024 * 1024);
  assert.equal((await (await f.fetch('https://original.example/list')).text()).length, payload.length);
});

test('a request that originated in a pinned public client keeps its existing 2 MiB bound', async t => {
  const payload = JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) });
  const f = fixture(url => url.hostname === 'custom.example'
    ? new Response(null, { status: 301, headers: { location: 'https://moved.example/list' } })
    : new Response(payload, { headers: { 'content-type': 'application/json' } }), '8.8.8.8', 4 * 1024 * 1024);
  const client = await createQualityFetch(undefined, {
    serverProxyUrl: proxy, fetchImpl: f.fetch as typeof fetch,
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
  });
  t.after(() => client.close());
  await assert.rejects(client.fetch('https://custom.example/list'), error => {
    assert.ok(error instanceof Error);
    assert.ok(error.cause instanceof Error);
    assert.match(error.cause.message, /大小限制/);
    return true;
  });
});

test('redirected throttling pauses the source budget instead of opening a new host allowance', async () => {
  const f = fixture(url => url.hostname === 'original.example'
    ? new Response(null, { status: 302, headers: { location: 'https://moved.example/list' } })
    : new Response(null, { status: 429, headers: { 'retry-after': '60' } }));
  await assert.rejects(f.fetch('https://original.example/list'), /429/);
  assert.deepEqual(f.paused, ['original.example', 'moved.example']);
});

test('a pinned custom-store request preserves its configured exit through a redirect', async t => {
  const alternateProxy = 'http://other-proxy.example:8080';
  const destinations: string[] = [];
  const f = fixture((url, init) => {
    assert.equal(getQualityRequest(init)?.serverProxyUrl, alternateProxy);
    return url.hostname === 'custom.example'
      ? new Response(null, { status: 301, headers: { location: 'https://new-custom.example/list' } })
      : Response.json({ ok: true });
  });
  const client = await createQualityFetch(undefined, {
    serverProxyUrl: alternateProxy,
    lookup: async host => { destinations.push(host); return [{ address: '8.8.8.8', family: 4 }]; },
    fetchImpl: f.fetch as typeof fetch,
  });
  t.after(() => client.close());
  assert.equal((await client.fetch('https://custom.example/list')).status, 200);
  assert.deepEqual(destinations, ['custom.example', 'new-custom.example']);
  assert.deepEqual(f.admitted, ['custom.example', 'custom.example', 'new-custom.example']);
});

test('an alternate pinned proxy authentication failure is terminal after redirect', async t => {
  const f = fixture(url => url.hostname === 'custom.example'
    ? new Response(null, { status: 302, headers: { location: 'https://moved.example/list' } })
    : new Response(null, { status: 407 }));
  const client = await createQualityFetch(undefined, {
    serverProxyUrl: 'http://alternate-proxy.example:8080', fetchImpl: f.fetch as typeof fetch,
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
  });
  t.after(() => client.close());
  await assert.rejects(client.fetch('https://custom.example/list'), error => {
    assert.ok(error instanceof Error && error.cause instanceof Error);
    assert.equal(error.cause.name, 'ProxyAuthenticationError');
    return true;
  });
  assert.equal(f.sent.length, 2);
  assert.equal(f.pool.snapshot().proxy_auth_failure, 0);
});

test('different sources converging on one host honor its interval and Retry-After pause', async () => {
  let clock = 0, blocked = false;
  const targets: number[] = [];
  const limiter = new HostRateLimiter(new Map([['target.example', 10_000]]), () => clock,
    async ms => { clock += ms; });
  const factory = createRunFetchFactory({
    limiter, pool: new ProxyPool([]), lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: (async (input: string) => {
      if (new URL(input).hostname !== 'target.example') return new Response(null, {
        status: 301, headers: { location: 'https://target.example/list' },
      });
      targets.push(clock);
      return blocked ? new Response(null, { status: 429, headers: { 'retry-after': '60' } }) : Response.json({ ok: true });
    }) as never,
  });
  await factory(new AbortController().signal)('https://first.example/list');
  await factory(new AbortController().signal)('https://second.example/list');
  assert.ok(targets[1]! - targets[0]! >= 10_000);
  blocked = true;
  await assert.rejects(factory(new AbortController().signal)('https://first.example/list'), /429/);
  blocked = false;
  await factory(new AbortController().signal)('https://third.example/list');
  assert.ok(targets[3]! - targets[2]! >= 60_000);
});
