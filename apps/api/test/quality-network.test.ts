import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { createQualityFetch, isPublicAddress, resolvePublicHost } from '../src/quality/quality-network.js';
import { parseIpTarget } from '../src/quality/quality-input.js';

for (const [code, stage] of [
  ['ENOTFOUND', 'dns'], ['ECONNREFUSED', 'connect'], ['ECONNRESET', 'connect'],
  ['UND_ERR_CONNECT_TIMEOUT', 'connect'], ['CERT_HAS_EXPIRED', 'tls'],
  ['UND_ERR_HEADERS_TIMEOUT', 'headers'], ['UND_ERR_BODY_TIMEOUT', 'body'],
]) test(`network diagnostics retain nested ${code} without exposing upstream secrets`, async t => {
  let failure: Error = Object.assign(new Error('https://user:password@private.example/?token=secret'), { code });
  for (let depth = 0; depth < 6; depth++) failure = new TypeError('wrapper secret', { cause: failure });
  const client = await createQualityFetch(undefined, {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: async () => { throw failure; },
  });
  t.after(() => client.close());
  await assert.rejects(client.fetch('https://shop.example/?token=request-secret'), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, new RegExp(`stage=${stage}`));
    assert.match(error.message, new RegExp(`code=${code}`));
    assert.doesNotMatch(String(error), /secret|password|private|https?:/);
    assert.equal(error.cause, failure);
    return true;
  });
});

test('DNS failures preserve safe diagnostics and their cause without starting a request', async t => {
  const failure = Object.assign(new Error('getaddrinfo private.example secret'), { code: 'EAI_AGAIN' });
  let sent = false;
  const client = await createQualityFetch(undefined, {
    lookup: async () => { throw new Error('resolver secret', { cause: failure }); },
    fetchImpl: async () => { sent = true; return new Response(); },
  });
  t.after(() => client.close());
  await assert.rejects(client.fetch('https://shop.example/'), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /stage=dns.*code=EAI_AGAIN/);
    assert.doesNotMatch(String(error), /private|secret/);
    assert.ok(error.cause instanceof Error);
    return true;
  });
  assert.equal(sent, false);
});

test('aggregate and cyclic causes retain known codes and reject token-shaped names and codes', async t => {
  const cyclic = Object.assign(new Error('secret'), { name: 'PRIVATE_TOKEN', code: 'PRIVATE_TOKEN', cause: undefined as unknown });
  cyclic.cause = cyclic;
  const failure = new AggregateError([
    cyclic,
    Object.assign(new Error('password', { cause: new Error('unknown leaf') }), { code: 'ECONNRESET' }),
  ], 'https://user:secret@private.example');
  const client = await createQualityFetch(undefined, {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: async () => { throw failure; },
  });
  t.after(() => client.close());
  await assert.rejects(client.fetch('https://shop.example/'), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /code=ECONNRESET/);
    assert.doesNotMatch(String(error), /PRIVATE_TOKEN|secret|password|https?:/);
    return true;
  });
});

test('network diagnostics never treat arbitrary uppercase tokens as error codes', async t => {
  const client = await createQualityFetch(undefined, {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: async () => { throw Object.assign(new Error('secret'), { code: 'PRIVATE_TOKEN', name: 'PRIVATE_TOKEN' }); },
  });
  t.after(() => client.close());
  await assert.rejects(client.fetch('https://shop.example/'), error => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(String(error), /PRIVATE_TOKEN|secret/);
    return true;
  });
});

test('blocks private loopback reserved multicast and mapped addresses before any network call', async () => {
  for (const address of ['127.0.0.1', '0.0.0.0', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '2001:db8::1']) assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  await assert.rejects(resolvePublicHost('metadata.test', async () => [{ address: '169.254.169.254', family: 4 }]), /公网/);
  await assert.rejects(resolvePublicHost('mixed.test', async () => [{ address: '8.8.8.8', family: 4 }, { address: '::1', family: 6 }]), /公网/);
});

test('selecting a recovery address still checks every DNS answer and membership', async t => {
  for (const addresses of [
    [{ address: '172.67.195.96', family: 4 }, { address: '104.21.52.46', family: 4 }, { address: '10.0.0.1', family: 4 }],
    [{ address: '104.21.52.46', family: 6 }],
    [{ address: '172.67.195.96', family: 4 }],
    [],
  ]) {
    let sent = 0;
    const client = await createQualityFetch(undefined, {
      targetAddress: '104.21.52.46', lookup: async () => addresses,
      fetchImpl: async () => { sent++; return new Response(); },
    });
    t.after(() => client.close());
    await assert.rejects(client.fetch('https://shop.example/'), /公网/);
    assert.equal(sent, 0);
  }
  assert.deepEqual(await resolvePublicHost('shop.example', async () => [
    { address: '2606:4700:4700::1111', family: 6 }, { address: '104.21.52.46', family: 4 },
  ]), { address: '2606:4700:4700::1111', family: 6 });
});

test('rejects unsafe URLs and redirects, fixes connection addresses, and destroys its dispatchers', async () => {
  let calls = 0; let redirect: unknown;
  const client = await createQualityFetch(undefined, {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    fetchImpl: async (_url, options) => { calls++; redirect = options?.redirect; assert.ok((options as any).dispatcher); return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }); },
  });
  for (const url of ['http://127.0.0.1', 'file:///secret', 'https://user:password@example.com']) await assert.rejects(client.fetch(url));
  assert.equal(calls, 0);
  await assert.rejects(client.fetch('https://example.com'), /重定向/);
  assert.equal(calls, 1); assert.equal(redirect, 'manual');
  await client.close();
  await assert.rejects(client.fetch('https://example.com'), /关闭/);
});

test('validates and pins proxy hosts without falling back to a direct connection', async () => {
  const proxy = parseIpTarget('socks5://user:password@proxy.example:1080')!;
  await assert.rejects(createQualityFetch(proxy, { lookup: async () => [{ address: '10.0.0.1', family: 4 }] }), /公网/);
  const client = await createQualityFetch(proxy, { lookup: async () => [{ address: '8.8.8.8', family: 4 }], fetchImpl: async () => { throw new Error('upstream secret'); } });
  await assert.rejects(client.fetch('https://example.com'), error => !String(error).includes('secret') && !String(error).includes('password'));
  await client.close();
});

test('deployment HTTP and SOCKS exits still pin public destinations and never send private targets', async () => {
  for (const serverProxyUrl of ['http://127.0.0.1:7890', 'socks5://user:password@127.0.0.1:1080']) {
    let sent = 0;
    const client = await createQualityFetch(undefined, { serverProxyUrl, lookup: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchImpl: async (_url, init) => { sent++; assert.ok((init as any).dispatcher); return Response.json({ ok: true }); },
    });
    await assert.rejects(client.fetch('https://127.0.0.1/'), /公网/);
    assert.equal(sent, 0);
    assert.equal((await client.fetch('https://shop.example/')).status, 200);
    assert.equal(sent, 1);
    await client.close();
  }
});

test('proxyDns deployment exit skips local resolution and CONNECTs by hostname', async () => {
  const seen: string[] = [];
  const proxy = createServer(socket => {
    socket.once('data', chunk => {
      const match = /^CONNECT (\S+) HTTP/.exec(String(chunk));
      if (!match) { socket.destroy(); return; }
      seen.push(match[1]!);
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n', () => setTimeout(() => socket.destroy(), 50));
    });
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const port = (proxy.address() as AddressInfo).port;
  // 本地解析被污染时仍可工作：lookup 抛错也不影响，CONNECT 必须是域名而非预解析 IP。
  const client = await createQualityFetch(undefined, { serverProxyUrl: `http://127.0.0.1:${port}`, proxyDns: true,
    lookup: async () => { throw new Error('must not resolve locally'); } });
  await assert.rejects(client.fetch('https://shop.example/'), /检测网络请求失败/);
  assert.deepEqual(seen, ['shop.example:443']);
  await client.close(); proxy.close();
});

test('cancellation interrupts pending target and proxy DNS resolution without starting a request', async () => {
  const controller = new AbortController();
  let entered!: () => void; const resolving = new Promise<void>(resolve => { entered = resolve; });
  const lookup = async () => { entered(); return new Promise<Array<{address:string;family:number}>>(() => {}); };
  const client = await createQualityFetch(undefined, { lookup, fetchImpl: async () => { throw new Error('must not send'); } });
  const running = client.fetch('https://pending.example', { signal: controller.signal });
  await resolving; controller.abort(new Error('user cancelled'));
  await assert.rejects(Promise.race([running, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('DNS ignored cancellation')), 100))]), /user cancelled/);
  await client.close();
  const proxyController = new AbortController();
  const opening = createQualityFetch(parseIpTarget('socks5://proxy.example:1080')!, { lookup, signal: proxyController.signal });
  proxyController.abort(new Error('proxy cancelled'));
  await assert.rejects(opening, /proxy cancelled/);
});

for (const action of ['cancel', 'close'] as const) test(`deployment SOCKS ${action} closes a stalled handshake immediately`, async () => {
  const sockets = new Set<Socket>();
  let accepted!: () => void, disconnected!: () => void;
  const greeting = new Promise<void>(resolve => { accepted = resolve; });
  const released = new Promise<void>(resolve => { disconnected = resolve; });
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', accepted); // Never answer the SOCKS greeting.
    socket.once('close', () => { sockets.delete(socket); disconnected(); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const controller = new AbortController(), reason = new Error('cancel handshake');
  const client = await createQualityFetch(undefined, { serverProxyUrl: `socks5://127.0.0.1:${address.port}`, lookup: async () => [{ address: '8.8.8.8', family: 4 }] });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const running = client.fetch('https://shop.example/', { signal: controller.signal }).then(() => assert.fail('stalled handshake must not return a response'), error => error);
  try {
    await greeting;
    if (action === 'cancel') controller.abort(reason);
    else await client.close();
    const error = await running;
    assert.ok(error instanceof Error);
    if (action === 'cancel') assert.equal(error, reason);
    await client.close();
    await Promise.race([released, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('SOCKS handshake survived cancellation/close')), 300); })]);
  } finally {
    clearTimeout(timer);
    await client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('deployment SOCKS pins the actual destination and keeps concurrent handshake cancellation isolated', async () => {
  const sockets = new Set<Socket>(), destinations: number[][] = [], requests: string[] = [];
  let connections = 0, firstReady!: () => void, secondReady!: (socket: Socket) => void;
  const firstGreeting = new Promise<void>(resolve => { firstReady = resolve; });
  const secondGreeting = new Promise<Socket>(resolve => { secondReady = resolve; });
  const server = createServer(socket => {
    const first = ++connections === 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    socket.once('data', () => first ? firstReady() : secondReady(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = await createQualityFetch(undefined, { serverProxyUrl: `socks5://127.0.0.1:${address.port}`, lookup: async () => [{ address: '8.8.8.8', family: 4 }] });
  const controller = new AbortController(), reason = new Error('cancel only the first handshake');
  const first = client.fetch('http://shop.example/', { signal: controller.signal }).catch(error => error);
  try {
    await firstGreeting;
    const second = client.fetch('http://shop.example/').then(response => response.text(), error => error);
    const socket = await secondGreeting;
    controller.abort(reason);
    assert.equal(await first, reason);
    socket.once('data', data => {
      destinations.push([...Buffer.from(data)]);
      socket.once('data', request => {
        requests.push(request.toString());
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK');
      });
      socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
    });
    socket.write(Buffer.from([5, 0]));
    assert.equal(await second, 'OK');
    assert.deepEqual(destinations, [[5, 1, 0, 1, 8, 8, 8, 8, 0, 80]]);
    assert.match(requests[0]!, /host: shop\.example\r\n/i);
  } finally {
    await client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
