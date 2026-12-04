import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { type AddressInfo, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { fetch as undiciFetch } from 'undici';
import * as transport from '../src/common/transport-error.js';
import { proxyEndpointConnector } from '../src/common/proxy-client.js';
import { createDispatcher } from '../src/crawler/proxy-pool.js';
import { createQualityFetch } from '../src/quality/quality-network.js';

const target = 'https://user-endpoint.example/goods';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/quality-proxy-tls.json', import.meta.url), 'utf8'));
const modes = ['crawler', 'quality-pinned', 'quality-proxy-dns', 'quality-chained'] as const;
type Mode = typeof modes[number];

const classify = transport.isProxyEndpointFailure;

async function listen(t: TestContext, server: Server): Promise<string> {
  const sockets = new Set<Socket>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return `http://user:secret@127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function sender(t: TestContext, mode: Mode, proxyUrl: string) {
  if (mode === 'crawler') {
    const dispatcher = createDispatcher(proxyUrl, { reuseConnections: false });
    t.after(() => dispatcher.destroy());
    return (signal?: AbortSignal) => undiciFetch(target, { dispatcher, signal: signal ?? AbortSignal.timeout(2_000) });
  }
  const client = await createQualityFetch(mode === 'quality-chained'
    ? { type: 'socks', host: '9.9.9.9', port: 1080, display: 'socks' } : undefined, {
    serverProxyUrl: proxyUrl, proxyDns: mode === 'quality-proxy-dns',
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
  });
  t.after(() => client.close());
  return (signal?: AbortSignal) => client.fetch(target, { signal: signal ?? AbortSignal.timeout(2_000) });
}

for (const mode of modes) {
  test(`${mode}: refused proxy endpoint is proven through fetch and diagnostic wrappers`, { timeout: 5_000 }, async t => {
    const server = createServer();
    const proxyUrl = await listen(t, server);
    await new Promise<void>(resolve => server.close(() => resolve()));
    const send = await sender(t, mode, proxyUrl);
    await assert.rejects(send(), error => {
      assert.equal(classify(error), true);
      const safe = transport.transportError('request failed', error);
      assert.equal(classify(safe), true);
      assert.equal(safe.cause, error);
      assert.equal(transport.transportDetails(safe).code, 'ECONNREFUSED');
      assert.doesNotMatch(safe.message, /secret|127\.0\.0\.1|user|https?:/);
      return true;
    });
  });

  for (const status of [407, 408, 502]) {
    test(`${mode}: CONNECT ${status} does not prove proxy endpoint failure`, { timeout: 5_000 }, async t => {
      const server = createServer();
      server.on('connect', (_request, socket) => socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\n\r\n`));
      const send = await sender(t, mode, await listen(t, server));
      await assert.rejects(send(), error => {
        assert.equal(transport.transportDetails(error).proxyStatus, status);
        assert.equal(classify(error), false);
        return true;
      });
    });
  }

  test(`${mode}: cancellation of a pending CONNECT remains unproven`, { timeout: 5_000 }, async t => {
    const server = createServer();
    let connected!: () => void;
    const connecting = new Promise<void>(resolve => { connected = resolve; });
    server.on('connect', connected);
    const send = await sender(t, mode, await listen(t, server));
    const controller = new AbortController();
    const reason = new Error('request cancelled');
    const checked = assert.rejects(send(controller.signal), error => {
      assert.equal(error, reason);
      assert.equal(classify(error), false);
      return true;
    });
    await connecting;
    controller.abort(reason);
    await checked;
  });

  test(`${mode}: HTTPS proxy certificate failures retain verification and endpoint attribution`, { timeout: 5_000 }, async t => {
    const server = createHttpsServer(fixture);
    const proxyUrl = (await listen(t, server)).replace('http:', 'https:').replace('127.0.0.1', 'localhost');
    const send = await sender(t, mode, proxyUrl);
    await assert.rejects(send(), error => {
      assert.equal(transport.transportDetails(error).transportStage, 'tls');
      assert.equal(classify(error), true);
      return true;
    });
  });
}

for (const mode of ['crawler', 'quality-pinned', 'quality-proxy-dns'] as const) {
  test(`${mode}: target TLS validation failure is not a proxy endpoint failure`, { timeout: 5_000 }, async t => {
    const origin = createHttpsServer(fixture);
    const server = createServer();
    server.on('connect', (request, socket, head) => {
      assert.equal(request.url, mode === 'quality-pinned' ? '8.8.8.8:443' : 'user-endpoint.example:443');
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.unshift(head);
      origin.emit('connection', socket);
    });
    const send = await sender(t, mode, await listen(t, server));
    await assert.rejects(send(), error => {
      assert.equal(transport.transportDetails(error).transportStage, 'tls');
      assert.equal(classify(error), false);
      return true;
    });
  });

  test(`${mode}: target reset after CONNECT is not a proxy endpoint failure`, { timeout: 5_000 }, async t => {
    const server = createServer();
    server.on('connect', (_request, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', () => socket.destroy());
    });
    const send = await sender(t, mode, await listen(t, server));
    await assert.rejects(send(), error => {
      assert.equal(transport.transportDetails(error).code, 'ECONNRESET');
      assert.equal(classify(error), false);
      return true;
    });
  });
}

test('untagged errors, SOCKS messages, spoofed tags and cyclic causes remain unproven', () => {
  const cyclic = new Error('cycle');
  cyclic.cause = cyclic;
  for (const error of [
    null, 'ECONNREFUSED', { proxyEndpointFailure: true },
    Object.assign(new Error('proxy endpoint refused'), { code: 'ECONNREFUSED', name: 'ProxyEndpointError' }),
    new Error('Socks5 proxy rejected connection - ConnectionRefused'),
    new AggregateError([cyclic, new Error('unknown')]),
  ]) assert.equal(classify(error), false);
});

test('endpoint tags survive bounded aggregate/cause traversal without leaking diagnostics', () => {
  const original = Object.assign(new Error('https://user:secret@private.example'), { code: 'ECONNREFUSED', name: 'SECRET' });
  const tagged = new transport.ProxyEndpointError(original);
  assert.equal(tagged.cause, original);
  const cycle = new Error('secret');
  cycle.cause = cycle;
  const wrapped = transport.transportError('request failed', new AggregateError([cycle, new Error('wrapper', { cause: tagged })]));
  assert.equal(classify(wrapped), true);
  assert.doesNotMatch(JSON.stringify(transport.transportDetails(wrapped)), /secret|SECRET|private|https?:/);
  assert.doesNotMatch(tagged.message, /secret|private|https?:/);
  let tooDeep: Error = tagged;
  for (let index = 0; index < 32; index++) tooDeep = new Error('wrapper', { cause: tooDeep });
  assert.equal(classify(tooDeep), false);
});

test('proxy connector preserves cancellation instead of marking the endpoint unhealthy', () => {
  for (const error of [
    new DOMException('cancelled', 'AbortError'),
    Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }),
    Object.assign(new Error('cancelled'), { code: 'UND_ERR_ABORTED' }),
  ]) {
    let called = false;
    const connect = proxyEndpointConnector((_options, callback) => callback(error, null));
    connect({ hostname: 'proxy.invalid', protocol: 'http:', port: '80' }, (failure, socket) => {
      called = true;
      assert.equal(failure, error);
      assert.equal(socket, null);
      assert.equal(classify(failure), false);
    });
    assert.equal(called, true);
  }
});

for (const mode of ['crawler', 'quality-pinned'] as const) {
  test(`${mode}: untagged SOCKS refusal stays conservatively unproven`, { timeout: 5_000 }, async t => {
    const server = createServer();
    const proxyUrl = (await listen(t, server)).replace('http:', 'socks5:');
    await new Promise<void>(resolve => server.close(() => resolve()));
    const send = await sender(t, mode, proxyUrl);
    await assert.rejects(send(), error => {
      assert.equal(classify(error), false);
      return true;
    });
  });
}
