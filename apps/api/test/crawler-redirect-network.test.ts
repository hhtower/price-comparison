import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunFetchFactory } from '../src/crawler/fetch-client.js';
import { ProxyPool } from '../src/crawler/proxy-pool.js';
import { createQualityFetch, getQualityRequest } from '../src/quality/quality-network.js';
import { HostRateLimiter } from '../src/crawler/rate-limiter.js';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

for (const scenario of ['pinned', 'redirected', 'both-fail', 'ipv4-only', 'ipv6-first', 'tls-mismatch', 'selected-second'] as const) test(`verified address recovery: ${scenario}`, { timeout: 5000 }, async t => {
  const redirected = scenario === 'redirected';
  const unreachable = scenario === 'selected-second' ? '104.21.52.46' : scenario === 'ipv6-first' ? '[2606:4700:4700::1111]' : '172.67.195.96';
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/quality-proxy-tls.json', import.meta.url), 'utf8'));
  const certificates = tls.getCACertificates();
  tls.setDefaultCACertificates([...certificates, fixture.cert]);
  const tunnels: string[] = [], hosts: string[] = [], names: string[] = [], lookups: string[] = [];
  const sockets = new Set<net.Socket>();
  const origin = createHttpsServer(fixture, (request, response) => {
    hosts.push(request.headers.host!);
    names.push(String((request.socket as tls.TLSSocket).servername));
    assert.equal(request.headers['proxy-authorization'], undefined);
    if (request.url === '/start') {
      response.writeHead(302, { location: 'https://user-endpoint.example/goods' }).end();
    } else response.writeHead(200, { 'content-type': 'application/json' }).end('{"code":0,"products":[1,2,3]}');
  });
  const server = createServer();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('connect', (request, socket, head) => {
    tunnels.push(request.url!);
    socket.on('end', () => socket.end());
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (request.url === `${unreachable}:443` || scenario === 'both-fail') { socket.destroy(); return; }
    if (head.length) socket.unshift(head);
    origin.emit('connection', socket);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const proxyUrl = `http://test-user:test-secret@127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const pool = new ProxyPool([proxyUrl]);
  const events: unknown[] = [];
  const run = createRunFetchFactory({
    pool, publicProxyUrl: proxyUrl,
    limiter: { acquire: async () => {}, pause: async () => {} } as never,
    logger: { warn: (...args) => { events.push(args); } },
  })(new AbortController().signal);
  const client = await createQualityFetch(undefined, {
    serverProxyUrl: proxyUrl, fetchImpl: run as typeof fetch,
    targetAddress: scenario === 'selected-second' ? '104.21.52.46' : undefined,
    lookup: async hostname => {
      lookups.push(hostname);
      // Any additional lookup would rebind to a private destination.
      if (lookups.length > (redirected ? 2 : 1)) return [{ address: '127.0.0.1', family: 4 }];
      if (hostname === 'localhost') return [{ address: '8.8.8.8', family: 4 }];
      if (scenario === 'ipv6-first') return [{ address: '2606:4700:4700::1111', family: 6 }, { address: '104.21.52.46', family: 4 }];
      if (scenario === 'ipv4-only') return [{ address: '172.67.195.96', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];
      return [
        { address: '172.67.195.96', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 },
        { address: '172.67.195.96', family: 4 },
        { address: '104.21.52.46', family: 4 },
      ];
    },
  });
  t.after(async () => {
    await client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    tls.setDefaultCACertificates(certificates);
  });
  const pending = client.fetch(redirected ? 'https://localhost/start'
    : scenario === 'tls-mismatch' ? 'https://wrong-host.example/goods' : 'https://user-endpoint.example/goods');
  if (['both-fail', 'ipv4-only', 'tls-mismatch'].includes(scenario)) {
    await assert.rejects(pending, scenario === 'tls-mismatch' ? /ERR_TLS_CERT_ALTNAME_INVALID/ : /ECONNRESET/);
    assert.deepEqual(tunnels, ['172.67.195.96:443', scenario === 'ipv4-only' ? '172.67.195.96:443' : '104.21.52.46:443']);
    assert.deepEqual(hosts, []);
    return;
  }
  const response = await pending;
  assert.deepEqual(await response.json(), { code: 0, products: [1, 2, 3] });
  assert.deepEqual(tunnels, [...(redirected ? ['8.8.8.8:443'] : []), `${unreachable}:443`,
    scenario === 'selected-second' ? '172.67.195.96:443' : '104.21.52.46:443']);
  assert.deepEqual(hosts, redirected ? ['localhost', 'user-endpoint.example'] : ['user-endpoint.example']);
  assert.deepEqual(names, hosts);
  assert.deepEqual(lookups, redirected ? ['localhost', 'user-endpoint.example'] : ['user-endpoint.example']);
  assert.equal(pool.snapshot().proxy_connection_failure ?? 0, 0);
  assert.doesNotMatch(JSON.stringify(events), /test-user|test-secret/);
  await assert.rejects(client.fetch('https://user-endpoint.example/goods'), /公网/);
});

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
