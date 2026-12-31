import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAiConcurrencyCoordinator } from '../src/ai/ai-concurrency.js';
import { connectTaskRedis, RedisTaskQueue } from '../src/ai/redis-task-queue.js';
import { createRedisIdentityWorker, enqueueIdentity } from '../src/ai/redis-identity-worker.js';

const url = process.env.TEST_AI_TASK_REDIS_URL;
const options = { skip: !url && 'Requires a local volatile TEST_AI_TASK_REDIS_URL' };
async function isolated(context: TestContext) {
  const prefix = `test:${randomUUID()}:`;
  const redis = await connectTaskRedis({ AI_TASK_REDIS_URL: url });
  context.after(async () => {
    try {
      const keys = await redis.keys(prefix + '*');
      if (keys.length) await redis.del(...keys);
    } finally { redis.disconnect(); }
  });
  return { redis, prefix, queue: new RedisTaskQueue(redis, prefix) };
}

test('task storage cannot fall back to the catalog', async () => {
  await assert.rejects(connectTaskRedis({}), /Dedicated/);
  await assert.rejects(connectTaskRedis({ REDIS_URL: 'redis://localhost', AI_TASK_REDIS_URL: 'redis://localhost' }), /Dedicated/);
});

test('one claim per payload, independent priority, cancellation and lease fencing', options, async context => {
  const { queue, redis, prefix } = await isolated(context);
  const ids = await Promise.all(Array.from({ length: 30 }, () => queue.enqueue('first')));
  assert.equal(new Set(ids).size, 1);
  const first = ids[0]!;
  const high = await queue.enqueue('second', { priority: 8 });
  const delayed = await queue.enqueue('later', { priority: 9, delayMs: 60_000 });
  assert.equal(await queue.queueDepth(), 2);
  assert.equal(await queue.control(delayed, 'pause'), true);
  assert.equal(await queue.control(delayed, 'resume'), true);
  const claimed = (await Promise.all(Array.from({ length: 10 }, () => queue.claimAvailable('ai_standardization', 'worker', 2, 100)))).flat();
  assert.deepEqual(claimed.map(job => job.id), [high, first]);
  assert.equal(await redis.ttl(`${prefix}task:${high}`), -1);
  const old = String(claimed[0]!.row.claim_token);
  await queue.heartbeat('ai_batch', first, 'worker', 30000, String(claimed[1]!.row.claim_token));
  await sleep(120);
  const again = await queue.claimNext('ai_batch', 'worker', 30_000);
  assert.equal(again?.id, high);
  await assert.rejects(queue.heartbeat('ai_batch', high, 'worker', 10, old), /lease/);
  await assert.rejects(queue.requeue('ai_batch', high, 'worker', 0, old), /lease/);
  await queue.control(high, 'cancel');
  await assert.rejects(queue.reserve(again!), /lease/);
  assert.equal(await queue.claimNext('ai_batch', 'next', 100), null);
});

test('uncertain sends and exhausted request budgets never replay on expiry or retry', options, async context => {
  const { queue } = await isolated(context);
  const id = await queue.enqueue('unknown');
  const job = (await queue.claimNext('ai_batch', 'worker', 50))!;
  await queue.reserve(job);
  await assert.rejects(queue.reserve(job), /invalid transition/);
  await sleep(80);
  assert.equal(await queue.claimNext('ai_batch', 'next', 500), null);
  assert.equal((await queue.status(id))?.reason, 'request_outcome_unknown');
  const confirmed = await queue.enqueue('confirmed', { budget: 1 });
  const last = (await queue.claimNext('ai_batch', 'worker', 500))!;
  await queue.reserve(last);
  await queue.confirmedFailure(last, null);
  await queue.fail('ai_batch', confirmed, 'worker', 'failed', { retry: true, claimToken: String(last.row.claim_token) });
  assert.equal((await queue.status(confirmed))?.status, 'failed');
  assert.equal(await queue.queueDepth(), 0);
});

test('delayed confirmed retry carries its budget and interrupted send is never rescheduled', options, async context => {
  const { queue } = await isolated(context);
  const id = await queue.enqueue('request');
  const first = (await queue.claimNext('ai_batch', 'first', 10000))!;
  await queue.reserve(first);
  await queue.confirmedFailure(first, { code: 'invalid_json' });
  await queue.fail('ai_batch', id, 'first', 'invalid JSON', { retry: true, backoffMs: 60, claimToken: String(first.row.claim_token) });
  assert.equal(await queue.claimNext('ai_batch', 'next', 10000), null);
  await sleep(90);
  const next = (await queue.claimNext('ai_batch', 'next', 10000))!;
  assert.equal(next.row.request_budget_used, 1);
  assert.deepEqual(next.row.response_diagnostic, { code: 'invalid_json' });
  await queue.reserve(next);
  await queue.requeue('ai_batch', id, 'next', 0, String(next.row.claim_token));
  assert.deepEqual(await queue.status(id), { status: 'failed', requests: 2, reason: 'request_outcome_unknown' });
  assert.equal(await queue.queueDepth(), 0);
});

const version = { id: '11', contentVersion: '2', fingerprint: 'abc', revision: '1', displayRevision: '0' };

function identity(queue: RedisTaskQueue) {
  return enqueueIdentity(queue, {
    model: 'mock', candidates: [{ id: '91', family: 'openai', product: 'chatgpt', tier: 'plus', aliases: [] }],
    inputs: [{ productId: 11n, payload: { name: 'ChatGPT Plus' }, candidateStandardProductIds: ['91'] }],
  }, [version]);
}

for (const outcome of ['obsolete', 'cancelled', 'timeout', 'truncated'] as const) {
  test(`identity publication rejects ${outcome} requests and discards the payload`, options, async context => {
    const { queue, redis, prefix } = await isolated(context);
    const id = outcome === 'obsolete' ? await queue.enqueue(JSON.stringify({ pipeline: {} })) : await identity(queue);
    let requests = 0, publishes = 0;
    const worker = createRedisIdentityWorker({ queue, concurrency: 1,
      aiCoordinator: createAiConcurrencyCoordinator(redis, { concurrency: 1, key: prefix + 'semaphore' }),
      environment: { AI_BASE_URL: 'https://mock.invalid/v1', AI_API_KEY: 'mock', AI_MODEL: 'mock', AI_TIMEOUT_MS: '1000' },
      catalog: async () => assert.fail('Unexpected repair'),
      fetchImpl: async (_url, init) => {
        requests++;
        if (outcome === 'cancelled') await queue.control(id, 'cancel');
        if (outcome === 'timeout') await sleep(5000, undefined, { signal: init?.signal ?? undefined });
        return new Response('data: {"choices":[{"delta":{"content":"{"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
      },
      publish: async () => { publishes++; },
    });
    worker.start();
    try {
      const signal = AbortSignal.timeout(10000);
      while (await queue.outstanding()) await sleep(25, undefined, { signal });
    } finally { await worker.stop(); }
    const result = await queue.status(id);
    assert.equal(result?.status, outcome === 'cancelled' ? 'cancelled' : 'failed');
    if (outcome === 'timeout') assert.equal(result?.reason, 'request_outcome_unknown');
    if (outcome === 'truncated') assert.ok(requests >= 1 && requests <= 2);
    else assert.equal(requests, outcome === 'obsolete' ? 0 : 1);
    assert.equal(publishes, 0);
    assert.equal(await redis.hexists(`${prefix}task:${id}`, 'payload'), 0);
  });
}

test('identity streams through generation, review and retryable publication without replaying model calls', options, async context => {
  const { queue, redis, prefix } = await isolated(context);
  const id = await identity(queue);
  let requests = 0, publishes = 0;
  const worker = createRedisIdentityWorker({ queue, concurrency: 1,
    aiCoordinator: createAiConcurrencyCoordinator(redis, { concurrency: 1, key: prefix + 'semaphore' }),
    environment: { AI_BASE_URL: 'https://mock.invalid/v1', AI_API_KEY: 'mock', AI_MODEL: 'mock' },
    catalog: async () => assert.fail('Unexpected repair'),
    fetchImpl: async (_url, init) => {
      assert.equal(JSON.parse(String(init?.body)).stream, true);
      const item = ++requests === 1
        ? { id: '11', standardProductId: '91', nullReason: null, evidence: [{ path: 'name', quote: 'ChatGPT Plus' }] }
        : { id: '11', approved: true, code: null, evidence: [] };
      const content = JSON.stringify({ items: [item] });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, 9) } }] })}\n\n`
        + `data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(9) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    },
    publish: async (versions, results) => {
      if (++publishes === 1) throw new Error('temporary publication failure');
      assert.deepEqual(versions, [version]);
      assert.equal(results[0]?.decision.items[0]?.review?.approved, true);
    },
  });
  worker.start();
  try {
    for (let index = 0; index < 150; index++) {
      if (['failed', 'succeeded'].includes((await queue.status(id))!.status)) break;
      await sleep(30);
    }
    assert.deepEqual(await queue.status(id), { status: 'succeeded', reason: '', requests: 2 });
    assert.equal(requests, 2);
    assert.equal(publishes, 2);
    const ttl = await redis.ttl(`${prefix}task:${id}`);
    assert.ok(ttl <= 604800 && ttl > 604790);
    assert.equal(await redis.hexists(`${prefix}task:${id}`, 'payload'), 0);
  } finally { await worker.stop(); }
});
