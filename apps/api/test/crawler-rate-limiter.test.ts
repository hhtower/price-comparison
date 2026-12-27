import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostRateLimiter } from '../src/crawler/rate-limiter.js';

function harness(intervals: Record<string, number>) {
  let clock = 0;
  const requested: number[] = [];
  const sleep = async (ms: number) => { requested.push(ms); clock += ms; };
  const limiter = new HostRateLimiter(new Map(Object.entries(intervals)), () => clock, sleep);
  return { limiter, sleepDelays: requested, clock: () => clock };
}

test('first request starts immediately, second waits the configured interval', async () => {
  const { limiter, sleepDelays } = harness({ 'shop.example': 1_000 });
  await limiter.acquire('shop.example');
  assert.deepEqual(sleepDelays, []);
  await limiter.acquire('shop.example');
  assert.deepEqual(sleepDelays, [1_000]);
});

test('resources are rechecked after waiting and before claiming a shared host slot', async () => {
  const events: string[] = [];
  const delays = [30000, 0];
  const limiter = new HostRateLimiter(new Map(), Date.now, async () => { events.push('sleep'); }, {
    acquire: async () => { events.push('claim'); return delays.shift()!; }, pause: async () => {},
  });
  await limiter.acquire('shop.example', undefined, async () => { events.push('ready'); });
  assert.deepEqual(events, ['ready', 'claim', 'sleep', 'ready', 'claim']);
});

test('different hosts do not block each other', async () => {
  const { limiter, sleepDelays } = harness({ 'shop.example': 1_000, 'second.example': 500 });
  await limiter.acquire('shop.example');
  await limiter.acquire('second.example');
  assert.deepEqual(sleepDelays, []);
});

test('prepared resources claim the canonical host budget independently and recheck after a wait', { timeout: 3000 }, async () => {
  const sleeping = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  const limiter = new HostRateLimiter(new Map([['second.example', 800]]), Date.now, async () => {
    sleeping.resolve();
    await resume.promise;
  });
  const prepare = (id: number) => async () => async (host: string, interval: number) => {
    calls.push([id, host, interval]);
    return calls.length === 1 ? 20 : 0;
  };
  const first = limiter.acquire('second.example', undefined, prepare(1));
  await Promise.race([sleeping.promise, first.then(() => assert.fail('missing claim'))]);
  await limiter.acquire('second.example', undefined, prepare(2));
  resume.resolve();
  await first;
  assert.deepEqual(calls, [1, 2, 1].map(id => [id, 'second.example', 800]));
  await assert.rejects(limiter.acquire('example.org', undefined, async () => async () => -1), /invalid.*delay/);
});

test('local host pauses apply before a prepared resource claims a slot', async () => {
  const { limiter, clock } = harness({});
  await limiter.pause('shop.example', 1200);
  await limiter.acquire('shop.example', undefined, async () => async () => {
    assert.equal(clock(), 1200);
    return 0;
  });
  assert.equal(clock(), 1200);
});

test('unconfigured hosts get a conservative domain budget instead of unrestricted requests', async () => {
  const { limiter, sleepDelays } = harness({ 'shop.example': 1_000 });
  await limiter.acquire('shop.example');
  await limiter.acquire('other.example.com');
  await limiter.acquire('other.example.com');
  assert.deepEqual(sleepDelays, [1_000]);
});

test('queued same-host requests space by one interval each', async () => {
  const { limiter, sleepDelays } = harness({ 'shop.example': 1_000 });
  const pending = [limiter.acquire('shop.example'), limiter.acquire('shop.example'), limiter.acquire('shop.example')];
  await Promise.all(pending);
  assert.deepEqual(sleepDelays, [1_000, 1_000]);
});

test('a host pause delays only its host and cannot be shortened by an older pause', async () => {
  const { limiter, sleepDelays } = harness({ 'shop.example': 100 });
  await limiter.pause('shop.example', 500);
  await limiter.pause('shop.example', 200);
  await limiter.acquire('other.example.com');
  await limiter.acquire('shop.example');
  assert.deepEqual(sleepDelays, [500]);
});

test('a queued request exits promptly when cancelled behind a pending admission', async () => {
  let clock = 0;
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const limiter = new HostRateLimiter(new Map([['shop.example', 100]]), () => clock, async () => first);
  await limiter.acquire('shop.example');
  const waiting = limiter.acquire('shop.example');
  const controller = new AbortController();
  const cancelled = limiter.acquire('shop.example', controller.signal);
  const reason = new Error('cancelled');
  controller.abort(reason);
  await assert.rejects(cancelled, error => error === reason);
  clock = 100;
  release();
  await waiting;
});
