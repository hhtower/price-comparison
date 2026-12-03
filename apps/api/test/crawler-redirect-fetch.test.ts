import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRedirectFetch, crawlResponseUrl, isCrawlResponseFor, type RedirectContext, type RedirectSend } from '../src/crawler/redirect-fetch.js';

const source = 'https://original.example/shop/api?page=2';
const moved = 'https://unknown.example/new/catalog?page=3';

function response(url: string, status = 200, location?: string, cancel?: () => void | Promise<void>) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) { if (!cancel) { controller.enqueue(new TextEncoder().encode('ok')); controller.close(); } },
    cancel,
  });
  return Object.defineProperty(new Response(body, { status, headers: location === undefined ? {} : { location } }), 'url', { value: url });
}

function harness(route: (url: string, init: RequestInit, index: number) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit; context: RedirectContext }> = [];
  const send: RedirectSend = async (url, init, context) => {
    calls.push({ url, init, context });
    return route(url, init, calls.length - 1);
  };
  return { fetch: createRedirectFetch(send), calls };
}

test('follows unknown domains, relative paths and queries with source context and exact provenance', async () => {
  const third = 'https://third.example/catalog?v=4';
  const init = { headers: { accept: 'application/json' } };
  let canceled = 0;
  const { fetch, calls } = harness((url, _init, index) => {
    const targets = ['/other?q=2', moved, third];
    return index < targets.length ? response(url, 302, targets[index], () => { canceled++; }) : response(url);
  });
  const result = await fetch(new URL(source), init);
  assert.deepEqual(calls.map(call => call.url), [source, 'https://original.example/other?q=2', moved, third]);
  assert.deepEqual(calls.map(call => call.context.redirected), [false, true, true, true]);
  assert.ok(calls.every(call => call.context.sourceUrl.href === source && call.context.sourceInit === init));
  assert.ok(calls.every(call => call.init.redirect === 'manual'));
  assert.equal(canceled, 3);
  assert.equal(result.url, third);
  assert.equal(await result.text(), 'ok');
  assert.equal(isCrawlResponseFor(result, source), true);
  assert.equal(isCrawlResponseFor(result, new URL(third)), false);
  assert.equal(isCrawlResponseFor(result, moved), false);
  assert.equal(isCrawlResponseFor(response(third), source), false);
  assert.equal(isCrawlResponseFor(response(third), new URL(third)), true);
  assert.equal(isCrawlResponseFor(response(source + '&other=1'), source), false);
  assert.equal(isCrawlResponseFor(new Response('bounded'), source), true);
});

for (const status of [301, 302, 307, 308]) {
  for (const method of ['GET', 'HEAD', 'POST']) {
    test(`${status} preserves ${method} and a replayable query body`, async () => {
      const body = method === 'POST' ? new URLSearchParams({ page: '2' }) : undefined;
      const { fetch, calls } = harness((url, _init, index) => index === 0 ? response(url, status, moved) : response(url));
      await fetch(source, { method, body });
      assert.deepEqual(calls.map(call => call.init.method), [method, method]);
      assert.ok(calls.every(call => call.init.body === body));
    });
  }
}

test('303 changes POST to GET, drops body/content headers, and never caches POST as GET', async () => {
  const { fetch, calls } = harness(url => url === source ? response(url, 303, moved) : response(url));
  const init = { method: 'POST', body: '{"page":2}', headers: {
    'content-type': 'application/json', 'content-length': '10', 'content-encoding': 'gzip',
    'content-language': 'en', accept: 'application/json',
  } };
  await fetch(source, init);
  await fetch(source, init);
  assert.deepEqual(calls.map(call => call.url), [source, moved, source, moved]);
  assert.equal(calls[1]!.init.method, 'GET');
  assert.equal(calls[1]!.init.body, undefined);
  assert.deepEqual([...new Headers(calls[1]!.init.headers)], [['accept', 'application/json']]);
  assert.equal(init.body, '{"page":2}');
  assert.equal(init.headers['content-type'], 'application/json');
});

test('303 preserves HEAD and its headers', async () => {
  const { fetch, calls } = harness((url, _init, index) => index === 0 ? response(url, 303, moved) : response(url));
  await fetch(source, { method: 'HEAD', headers: { 'content-type': 'text/plain' } });
  assert.equal(calls[1]!.init.method, 'HEAD');
  assert.equal(new Headers(calls[1]!.init.headers).get('content-type'), 'text/plain');
});

test('303 can change POST to GET on the same URL without mistaking it for a request loop', async () => {
  const { fetch, calls } = harness((url, init) => init.method === 'POST' ? response(url, 303, url) : response(url));
  await fetch(source, { method: 'POST', body: 'page=2' });
  assert.deepEqual(calls.map(call => call.init.method), ['POST', 'GET']);
  assert.equal(calls[1]!.init.body, undefined);
  assert.equal(calls[1]!.context.redirected, true);
  await fetch(source, { method: 'POST', body: 'page=3' });
  assert.deepEqual(calls.slice(-2).map(call => call.init.method), ['POST', 'GET']);
});

test('cache is an exact URL/method hint, handles reverse/new redirects and stays factory scoped', async () => {
  let phase = 0;
  const { fetch, calls } = harness(url => {
    if (phase === 0) return url === source ? response(url, 301, moved) : response(url);
    if (phase === 1) return url === moved ? response(url, 302, source) : response(url);
    return url === moved ? response(url, 307, '/newer?q=7') : response(url);
  });
  await fetch(source);
  await fetch(source);
  assert.deepEqual(calls.map(call => call.url), [source, moved, moved]);
  assert.equal(calls[2]!.context.redirected, true);
  await fetch('https://original.example/other');
  await fetch(source, { method: 'POST', body: 'page=9' });
  assert.deepEqual(calls.slice(3).map(call => call.url), ['https://original.example/other', source, moved]);
  phase = 1;
  const reversed = await fetch(source);
  assert.deepEqual(calls.slice(-2).map(call => call.url), [moved, source]);
  assert.equal(isCrawlResponseFor(reversed, source), true);
  await fetch(source);
  assert.equal(calls.at(-1)!.url, source);
  phase = 0;
  await fetch(source);
  phase = 2;
  await fetch(source);
  assert.equal(calls.at(-1)!.url, 'https://unknown.example/newer?q=7');
  const independent = harness(url => response(url));
  await independent.fetch(source);
  assert.equal(independent.calls[0]!.url, source);
});

test('route hints expire after five minutes and are bounded', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { fetch, calls } = harness(url => url.startsWith('https://original.example/')
    ? response(url, 301, `https://unknown.example${new URL(url).pathname}${new URL(url).search}`) : response(url));
  await fetch(source);
  now += 299_999;
  await fetch(source);
  assert.equal(calls.at(-1)!.url, 'https://unknown.example/shop/api?page=2');
  now++;
  await fetch(source);
  assert.equal(calls.at(-2)!.url, source);
  for (let i = 0; i < 260; i++) await fetch(`https://original.example/item/${i}`);
  const before = calls.length;
  await fetch(source);
  assert.equal(calls[before]!.url, source);
});

for (const failure of ['throw', 'http', 'loop'] as const) {
  test(`${failure} invalidates a cached hint without retrying or poisoning independent requests`, async () => {
    let fail = false;
    const { fetch, calls } = harness(url => {
      if (url === source) return response(url, 301, moved);
      if (!fail) return response(url);
      if (failure === 'throw') throw new Error('transport failed');
      return response(url, failure === 'http' ? 503 : 302, failure === 'loop' ? moved : undefined);
    });
    await fetch(source);
    fail = true;
    const before = calls.length;
    if (failure === 'http') assert.equal((await fetch(source)).status, 503);
    else await assert.rejects(fetch(source));
    assert.equal(calls.length, before + 1);
    fail = false;
    await fetch(source);
    assert.deepEqual(calls.slice(-2).map(call => call.url), [source, moved]);
  });
}

test('strips credentials permanently, updates public referrer path, and discards pinned dispatcher on every hop/hint', async () => {
  const pinned = {};
  const metadata = Symbol('request metadata');
  const egress = { proxy: 'configured' };
  const headers = new Headers({
    Authorization: 'secret', Cookie: 'session=secret', 'Proxy-Authorization': 'proxy secret', Host: 'original.example',
    Origin: 'https://original.example', Referer: 'https://original.example/shop/public?token=secret#private',
  });
  const init = { headers, dispatcher: pinned, [metadata]: egress };
  let hop = 0;
  const { fetch, calls } = harness(url => {
    const destinations = ['/same/path', moved, 'https://original.example/final'];
    return hop < destinations.length ? response(url, 302, destinations[hop++]) : response(url);
  });
  await fetch(source, init);
  assert.equal((calls[0]!.init as typeof init).dispatcher, pinned);
  assert.equal(new Headers(calls[1]!.init.headers).get('authorization'), 'secret');
  for (const call of calls.slice(1)) {
    assert.equal('dispatcher' in call.init, false);
    assert.equal((call.context.sourceInit as typeof init).dispatcher, pinned);
    assert.equal((call.init as typeof init)[metadata], egress);
  }
  for (const call of calls.slice(2)) {
    const forwarded = new Headers(call.init.headers);
    for (const key of ['authorization', 'cookie', 'proxy-authorization', 'host']) assert.equal(forwarded.has(key), false);
    assert.equal(forwarded.get('origin'), new URL(call.url).origin);
    assert.equal(forwarded.get('referer'), new URL('/shop/public', call.url).href);
  }
  await fetch(source, init);
  assert.equal(calls.at(-1)!.url, 'https://original.example/final');
  assert.equal(new Headers(calls.at(-1)!.init.headers).has('authorization'), false);
  assert.equal('dispatcher' in calls.at(-1)!.init, false);
  assert.equal(headers.get('authorization'), 'secret');
  assert.equal(headers.get('referer'), 'https://original.example/shop/public?token=secret#private');
});

test('does not add absent Origin/Referer and drops malformed Referer when redirecting', async () => {
  const { fetch, calls } = harness(url => url === source ? response(url, 302, moved) : response(url));
  await fetch(source);
  assert.equal(new Headers(calls[1]!.init.headers).has('origin'), false);
  assert.equal(new Headers(calls[1]!.init.headers).has('referer'), false);
  await fetch(source, { headers: { referer: 'invalid url' } });
  assert.equal(new Headers(calls.at(-1)!.init.headers).has('referer'), false);
});

for (const location of [undefined, '', 'http://insecure.example/', 'ftp://wrong.example/',
  'https://user:pass@private.example/', 'https://wrong.example:8443/', 'https://wrong.example/#fragment',
  'https://wrong.example/#', 'https://[invalid']) {
  test(`rejects invalid Location ${String(location)} and releases redirect body`, async () => {
    let canceled = 0;
    const { fetch, calls } = harness(url => response(url, 302, location, () => { canceled++; }));
    await assert.rejects(fetch(source));
    assert.equal(calls.length, 1);
    assert.equal(canceled, 1);
  });
}

test('rejects unsafe initial URLs, mutating methods and GET/HEAD bodies before sending', async () => {
  const { fetch, calls } = harness(url => response(url));
  for (const url of ['http://example.com/', 'https://u:p@example.com/', 'https://example.com:8080/', source + '#f']) {
    await assert.rejects(fetch(url));
  }
  for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE']) {
    await assert.rejects(fetch(source, { method }));
  }
  for (const method of ['GET', 'HEAD']) await assert.rejects(fetch(source, { method, body: 'bad' }));
  assert.equal(calls.length, 0);
  await fetch(source, { method: 'post', body: 'page=2' });
  assert.equal(calls[0]!.init.method, 'POST');
});

test('allows five redirects, rejects the sixth, and detects a same-origin loop', async () => {
  let canceled = 0;
  const { fetch, calls } = harness((url, _init, index) => response(url, 302, `/hop/${index}`, () => { canceled++; }));
  await assert.rejects(fetch(source), /redirect/i);
  assert.equal(calls.length, 6);
  assert.equal(canceled, 6);
  const allowed = harness((url, _init, index) => index < 5 ? response(url, 302, `/hop/${index}`) : response(url));
  assert.equal((await allowed.fetch(source)).url, 'https://original.example/hop/4');
  const loop = harness(url => response(url, 307, source));
  await assert.rejects(loop.fetch(source), /loop/i);
  assert.equal(loop.calls.length, 1);
});

test('rejects stream body replay after releasing the redirect but permits a single send and 303', async () => {
  let canceled = 0;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  const { fetch, calls } = harness(url => response(url, 307, moved, () => { canceled++; }));
  await assert.rejects(fetch(source, { method: 'POST', body: stream }), /replay/i);
  assert.equal(calls.length, 1);
  assert.equal(canceled, 1);
  const direct = harness(url => response(url));
  await direct.fetch(source, { method: 'POST', body: stream });
  assert.equal(direct.calls.length, 1);
  const seeOther = harness((url, _init, index) => index === 0 ? response(url, 303, moved) : response(url));
  await seeOther.fetch(source, { method: 'POST', body: stream });
  assert.equal(seeOther.calls[1]!.init.body, undefined);
  assert.equal(seeOther.calls[1]!.init.method, 'GET');
});

test('manual and error optouts bypass cache; manual returns one response, error cancels it', async () => {
  let canceled = 0;
  const { fetch, calls } = harness(url => url === source
    ? response(url, 302, moved, () => { canceled++; }) : response(url));
  await fetch(source);
  const manual = await fetch(source, { redirect: 'manual' });
  assert.equal(manual.status, 302);
  assert.equal(calls.at(-1)!.url, source);
  assert.equal(calls.at(-1)!.context.redirected, false);
  assert.ok(calls.at(-1)!.init.signal instanceof AbortSignal);
  assert.equal(canceled, 1);
  await manual.body!.cancel();
  await assert.rejects(fetch(source, { redirect: 'error' }), /redirect/i);
  assert.ok(calls.at(-1)!.init.signal instanceof AbortSignal);
  assert.equal(canceled, 3);
  assert.equal(calls.length, 4);
  const direct = harness(url => response(url));
  assert.equal((await direct.fetch(source, { redirect: 'error' })).status, 200);
});

test('abort before sending does not touch transport', async () => {
  const controller = new AbortController();
  const reason = new Error('external stop');
  controller.abort(reason);
  const { fetch, calls } = harness(url => response(url));
  await assert.rejects(fetch(source, { signal: controller.signal }), error => error === reason);
  assert.equal(calls.length, 0);
});

test('external abort stops a pending send and cancels a late response', async () => {
  const controller = new AbortController();
  const reason = new Error('external stop');
  let resolve!: (value: Response) => void;
  let canceled = 0;
  const { fetch, calls } = harness(() => new Promise<Response>(done => { resolve = done; }));
  const pending = fetch(source, { signal: controller.signal });
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(calls[0]!.init.signal!.reason, reason);
  resolve(response(source, 200, undefined, () => { canceled++; }));
  await new Promise<void>(done => setImmediate(done));
  assert.equal(canceled, 1);
});

test('abort releases an arrived response and never follows its redirect', async () => {
  const controller = new AbortController();
  let canceled = 0;
  const { fetch, calls } = harness(url => {
    controller.abort(new Error('stop'));
    return response(url, 302, moved, () => { canceled++; });
  });
  await assert.rejects(fetch(source, { signal: controller.signal }), /stop/);
  assert.equal(calls.length, 1);
  assert.equal(canceled, 1);
});

test('one five-minute deadline bounds the whole chain including stalled redirect cleanup', async t => {
  const timeout = new AbortController();
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    deadlines.push(milliseconds);
    return timeout.signal;
  });
  let canceled = 0;
  const { fetch, calls } = harness((url, _init, index) => response(url, 302, index === 0 ? moved : '/last', () => {
    canceled++;
    return index === 0 ? undefined : new Promise<void>(() => {});
  }));
  const pending = fetch(source);
  await new Promise<void>(done => setImmediate(done));
  assert.equal(calls.length, 2);
  const reason = new DOMException('deadline', 'TimeoutError');
  timeout.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.deepEqual(deadlines, [300_000]);
  assert.equal(canceled, 2);
  assert.equal(calls[0]!.init.signal, calls[1]!.init.signal);
});

test('a nonredirect request can wait forty seconds for admission without the helper abandoning it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    const timeout = new AbortController();
    setTimeout(() => timeout.abort(new DOMException('deadline', 'TimeoutError')), milliseconds);
    return timeout.signal;
  });
  const { fetch, calls } = harness(async (url, init) => {
    await new Promise<void>(done => setTimeout(done, 40_000));
    init.signal!.throwIfAborted();
    return response(url);
  });
  const pending = fetch(source);
  const completed = assert.doesNotReject(pending);
  t.mock.timers.tick(40_000);
  await completed;
  assert.equal((await pending).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.init.signal!.aborted, false);
  assert.equal(calls[0]!.context.redirected, false);
});

test('redirect provenance prevents empty-url bounded responses from being attributed to another request', async () => {
  const { fetch } = harness((url, _init, index) => index === 0
    ? response(url, 302, moved) : new Response('bounded result'));
  const result = await fetch(source);
  assert.equal(result.url, '');
  assert.equal(isCrawlResponseFor(result, source), true);
  assert.equal(isCrawlResponseFor(result, new URL(source)), true);
  assert.equal(isCrawlResponseFor(result, moved), false);
  assert.equal(isCrawlResponseFor(result, 'https://unrelated.example/shop/api?page=2'), false);
  assert.equal(isCrawlResponseFor(result, 'invalid'), false);
  const direct = harness(() => new Response('direct bounded result'));
  assert.equal(isCrawlResponseFor(await direct.fetch(source), source), true);
});

test('parallel requests retain independent provenance and abort state', async () => {
  const controller = new AbortController();
  const other = 'https://separate.example/list';
  const { fetch } = harness((url, _init) => {
    if (url === source) return response(url, 302, moved);
    if (url === other) return response(url, 302, '/final');
    return response(url);
  });
  const [first, second] = await Promise.all([fetch(source, { signal: controller.signal }), fetch(other)]);
  controller.abort();
  assert.equal(first.url, moved);
  assert.equal(second.url, 'https://separate.example/final');
  assert.equal(isCrawlResponseFor(first, source), true);
  assert.equal(isCrawlResponseFor(first, other), false);
  assert.equal(isCrawlResponseFor(second, other), true);
  assert.equal(isCrawlResponseFor(second, source), false);
  assert.equal(await second.text(), 'ok');
});

test('provenance recognizes the original URL spelling after URL normalization, without trusting unrelated responses', async () => {
  const original = 'https://ORIGINAL.example:443';
  const { fetch } = harness((url, _init, index) => index === 0 ? response(url, 302, moved) : response(url));
  const result = await fetch(original);
  assert.equal(isCrawlResponseFor(result, original), true);
  assert.equal(isCrawlResponseFor(result, new URL(original)), true);
  assert.equal(isCrawlResponseFor(response(moved), original), false);
  assert.equal(isCrawlResponseFor(result, 'invalid'), false);
});

test('a synchronously aborting and throwing transport propagates only the external abort reason', async () => {
  const controller = new AbortController();
  const reason = new Error('synchronous abort');
  const fetch = createRedirectFetch(() => {
    controller.abort(reason);
    throw new Error('transport after abort');
  });
  await assert.rejects(fetch(source, { signal: controller.signal }), error => error === reason);
  await new Promise<void>(done => setImmediate(done));
});

for (const bounded of [false, true]) {
  test(`document URL keeps the final origin/path/query for ${bounded ? 'empty-url bounded' : 'ordinary'} redirected responses and cache hits`, async () => {
    const target = 'https://third.example/relocated/shop/front?page=4';
    const { fetch, calls } = harness(url => {
      if (url === source) return response(url, 302, moved);
      if (url === moved) return response(url, 301, target);
      return bounded ? new Response('bounded HTML') : response(url);
    });
    for (let request = 0; request < 2; request++) {
      const result = await fetch(source);
      assert.equal(result.url, bounded ? '' : target);
      assert.equal(crawlResponseUrl(result, source), target);
      assert.equal(crawlResponseUrl(result, new URL(source)), target);
      assert.equal(crawlResponseUrl(result, 'https://ORIGINAL.example:443/shop/api?page=2'), target);
      assert.throws(() => crawlResponseUrl(result, target), /requested URL/);
      assert.throws(() => crawlResponseUrl(result, source + '&unrelated=1'), /requested URL/);
      assert.throws(() => crawlResponseUrl(result, 'invalid'), /requested URL/);
    }
    assert.deepEqual(calls.map(call => call.url), [source, moved, target, target]);
    assert.equal(calls.at(-1)!.context.redirected, true);
  });
}

test('document URL records same-origin path redirects instead of returning the requested path', async () => {
  const target = 'https://original.example/relocated/store/index.html?view=list';
  const { fetch } = harness(url => url === source
    ? response(url, 302, '/relocated/store/index.html?view=list') : new Response('bounded HTML'));
  const result = await fetch(source);
  assert.equal(crawlResponseUrl(result, source), target);
  assert.throws(() => crawlResponseUrl(result, target), /requested URL/);
});

test('document URL preserves direct exact/empty responses and rejects unproved mismatches', () => {
  assert.equal(crawlResponseUrl(response(source), source), source);
  assert.equal(crawlResponseUrl(response(source), new URL(source)), source);
  assert.equal(crawlResponseUrl(new Response('bounded HTML'), source), source);
  assert.equal(crawlResponseUrl(new Response('bounded HTML'), new URL(source)), source);
  assert.throws(() => crawlResponseUrl(response(moved), source), /requested URL/);
  assert.throws(() => crawlResponseUrl(response(source + '&other=1'), source), /requested URL/);
});
