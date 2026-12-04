import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunFetchFactory } from '../src/crawler/fetch-client.js';
import { ProxyPool } from '../src/crawler/proxy-pool.js';
import { isCrawlResponseFor } from '../src/crawler/redirect-fetch.js';

const original = 'https://www.16688.store';
const moved = 'https://www.16688.com.cn';
const goods = '/shopApi/goods/list';
const post = { method: 'POST', body: '{"shop_no":"S123"}' };

function fixture(reply?: (url: URL, init: RequestInit) => Response, redirectOrigins?: {
  get(origin: string): Promise<string | null>;
  set(origin: string, target: string): Promise<void>;
  delete(origin: string, target: string): Promise<void>;
}) {
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const lookedUp: string[] = [];
  let address = '8.8.8.8';
  const factory = createRunFetchFactory({
    redirectOrigins,
    pool: new ProxyPool([]),
    limiter: { acquire: async () => {}, pause: async () => {} } as never,
    lookup: async host => { lookedUp.push(host); return [{ address, family: 4 }]; },
    fetchImpl: (async (input: string, init: RequestInit) => {
      sent.push({ url: String(input), init });
      const url = new URL(input);
      return reply ? reply(url, init) : url.origin === original
        ? new Response(null, { status: 301, headers: { location: `${moved}${url.pathname}${url.search}` } })
        : Response.json({ code: 1 });
    }) as never,
  });
  return { factory, sent, lookedUp, rebind: () => { address = '127.0.0.1'; },
    run: () => factory(new AbortController().signal) };
}

test('new crawl runs reuse a learned permanent platform origin for lists, metadata and quotes', async () => {
  const f = fixture();
  await f.run()(original + goods, post);
  for (const path of [goods, '/shopApi/shop/detail', '/shopApi/payment/list', '/shopApi/payment/quotePrice?q=2']) {
    const response = await f.run()(original + path, { ...post, headers: {
      authorization: 'secret', cookie: 'private', referer: original + '/shop/S456?token=private',
    } });
    assert.ok(isCrawlResponseFor(response, original + path));
    assert.equal(f.sent.at(-1)!.url, moved + path);
    assert.equal(new Headers(f.sent.at(-1)!.init.headers).has('authorization'), false);
    assert.equal(new Headers(f.sent.at(-1)!.init.headers).has('cookie'), false);
    assert.equal(new Headers(f.sent.at(-1)!.init.headers).get('referer'), moved + '/shop/S456');
    assert.equal(f.sent.at(-1)!.init.body, post.body);
  }
  assert.deepEqual(f.sent.map(s => s.url), [original + goods, moved + goods, moved + goods,
    moved + '/shopApi/shop/detail', moved + '/shopApi/payment/list', moved + '/shopApi/payment/quotePrice?q=2']);
  assert.equal(f.lookedUp.length, 5);
  const independent = fixture();
  await independent.run()(original + goods, post);
  assert.equal(independent.sent[0]!.url, original + goods);
});

test('shared origin hints expire without being extended by later runs', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture();
  await f.run()(original + goods, post);
  now += 299_999;
  await f.run()(original + '/shopApi/shop/detail', post);
  assert.equal(f.sent.length, 3);
  now++;
  await f.run()(original + goods, post);
  assert.deepEqual(f.sent.slice(-2).map(s => s.url), [original + goods, moved + goods]);
});

for (const scenario of ['temporary', 'different-path', 'unknown-domain'] as const) {
  test(`${scenario} remains an exact route hint across runs, not a domain migration`, async () => {
    const target = scenario === 'unknown-domain' ? 'https://unrelated.example' : moved;
    const f = fixture(url => url.origin === original
      ? new Response(null, { status: scenario === 'temporary' ? 302 : 301,
        headers: { location: target + (scenario === 'different-path' ? '/other' : url.pathname) } })
      : Response.json({ code: 1 }));
    await f.run()(original + goods, post);
    await f.run()(original + goods, post);
    assert.equal(f.sent.length, 3);
    await f.run()(original + '/shopApi/shop/detail', post);
    assert.equal(f.sent[3]!.url, original + '/shopApi/shop/detail');
  });
}

test('failed cached destination is forgotten for all later endpoints', async () => {
  let fail = false;
  const f = fixture(url => url.origin === original
    ? new Response(null, { status: 308, headers: { location: moved + url.pathname } })
    : Response.json({ code: 1 }, { status: fail ? 404 : 200 }));
  await f.run()(original + goods, post);
  fail = true;
  assert.equal((await f.run()(original + '/shopApi/shop/detail', post)).status, 404);
  fail = false;
  const before = f.sent.length;
  await f.run()(original + '/shopApi/payment/list', post);
  assert.equal(f.sent[before]!.url, original + '/shopApi/payment/list');
});

test('cached destinations are DNS checked again for every new run', async () => {
  const f = fixture();
  await f.run()(original + goods, post);
  f.rebind();
  await assert.rejects(f.run()(original + goods, post), /public|private|公网|私有|内网/i);
  assert.equal(f.sent.length, 2);
});

test('manual and error policies do not use a shared origin hint', async () => {
  const f = fixture();
  await f.run()(original + goods, post);
  assert.equal((await f.run()(original + goods, { ...post, redirect: 'manual' })).status, 301);
  await assert.rejects(f.run()(original + goods, { ...post, redirect: 'error' }), /redirect/);
  assert.deepEqual(f.sent.slice(-2).map(s => s.url), [original + goods, original + goods]);
});

test('cancelling one run does not erase a shared origin learned by another run', async () => {
  const f = fixture();
  await f.run()(original + goods, post);
  const cancelled = new AbortController();
  cancelled.abort(new Error('cancelled'));
  await assert.rejects(f.factory(cancelled.signal)(original + goods, post), /cancelled/);
  await f.run()(original + goods, post);
  assert.equal(f.sent.length, 3);
});

test('a reverse redirect clears the shared origin instead of looping or reviving it', async () => {
  let reversed = false;
  const f = fixture(url => {
    if (reversed) return url.origin === moved
      ? new Response(null, { status: 301, headers: { location: original + url.pathname } })
      : Response.json({ code: 1 });
    return url.origin === original
      ? new Response(null, { status: 301, headers: { location: moved + url.pathname } })
      : Response.json({ code: 1 });
  });
  await f.run()(original + goods, post);
  reversed = true;
  await f.run()(original + '/shopApi/shop/detail', post);
  assert.deepEqual(f.sent.slice(-2).map(s => s.url), [moved + '/shopApi/shop/detail', original + '/shopApi/shop/detail']);
  const before = f.sent.length;
  await f.run()(original + goods, post);
  assert.deepEqual(f.sent.slice(before).map(s => s.url), [original + goods]);
});

function persistentOrigins() {
  let target: string | null = null;
  return {
    async get(_origin: string) { return target; },
    async set(_origin: string, value: string) { target = value; },
    async delete(_origin: string, previous: string) { if (target === previous) target = null; },
  };
}

test('separate workers and restarted factories reuse the durable origin without a TTL', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = persistentOrigins();
  const first = fixture(undefined, store);
  await first.run()(original + goods, post);
  assert.equal(await store.get(original), moved);
  for (const path of ['/shopApi/shop/detail', '/shopApi/payment/list', goods]) {
    now += 86_400_000;
    const restarted = fixture(undefined, store);
    await restarted.run()(original + path, post);
    assert.deepEqual(restarted.sent.map(s => s.url), [moved + path]);
  }
});

test('a durable route failure is invalidated for other workers, without replaying the failed request', async () => {
  const store = persistentOrigins();
  await fixture(undefined, store).run()(original + goods, post);
  const failed = fixture(() => Response.json({}, { status: 404 }), store);
  assert.equal((await failed.run()(original + goods, post)).status, 404);
  assert.deepEqual(failed.sent.map(s => s.url), [moved + goods]);
  assert.equal(await store.get(original), null);
  const next = fixture(undefined, store);
  await next.run()(original + goods, post);
  assert.deepEqual(next.sent.map(s => s.url), [original + goods, moved + goods]);
});

test('a reverse migration updates the shared preferred origin for both aliases', async () => {
  const store = persistentOrigins();
  await fixture(undefined, store).run()(original + goods, post);
  const reversed = fixture(url => url.origin === moved
    ? new Response(null, { status: 301, headers: { location: original + url.pathname } })
    : Response.json({ code: 1 }), store);
  await reversed.run()(original + goods, post);
  assert.equal(await store.get(moved), original);
  const other = fixture(() => Response.json({ code: 1 }), store);
  await other.run()(moved + goods, post);
  assert.deepEqual(other.sent.map(s => s.url), [original + goods]);
  await other.run()(original + goods, post);
  assert.equal(await store.get(original), original);
});

test('cancellation interrupts a pending durable lookup without sending or forgetting a route', { timeout: 1000 }, async () => {
  let deleted = false;
  const f = fixture(undefined, {
    get: async () => new Promise<string | null>(() => {}),
    set: async () => { throw new Error('unexpected write'); },
    delete: async () => { deleted = true; },
  });
  const controller = new AbortController();
  const pending = f.factory(controller.signal)(original + goods, post);
  controller.abort(new Error('stop lookup'));
  await assert.rejects(pending, /stop lookup/);
  assert.equal(deleted, false);
  assert.equal(f.sent.length, 0);
});
