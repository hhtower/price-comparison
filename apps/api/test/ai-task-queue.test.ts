import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readAiTaskQueue } from '../src/ai/ai-task-queue.js';
import { connectTaskRedis, RedisTaskQueue } from '../src/ai/redis-task-queue.js';

const url = process.env.TEST_AI_TASK_REDIS_URL;

test('disabled queues are empty and do not query the database', async () => {
  assert.equal((await readAiTaskQueue(null, {})).summary.total, 0);
  await assert.rejects(readAiTaskQueue(null, { status: 'invalid' }));
});

test('task indexes cover concurrent producers, paused work, uncertain requests and expiring summaries',
  { skip: !url }, async context => {
    const redis = await connectTaskRedis({ AI_TASK_REDIS_URL: url });
    const prefix = `test:${randomUUID()}:`;
    const queue = new RedisTaskQueue(redis, prefix);
    context.after(async () => {
      try {
        const keys = await redis.keys(`${prefix}*`);
        if (keys.length) await redis.del(...keys);
      } finally { redis.disconnect(); }
    });
    const metadata = { jobType: 'incremental' as const, productIds: ['42'], model: 'fixture' };
    const race = await Promise.allSettled(['first', 'second'].map(payload => queue.enqueue(payload,
      { members: ['identity:42'], metadata })));
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    const job = await queue.claimNext('ai_batch', 'worker', 30000);
    await queue.reserve(job!);
    await queue.fail('ai_batch', job!.id, 'worker', 'timeout', { claimToken: String(job!.row.claim_token) });
    assert.equal(await redis.hget(`${prefix}task:${job!.id}`, 'payload'), null);
    assert.ok(await redis.ttl(`${prefix}task:${job!.id}`) > 0);
    assert.equal((await queue.available(['identity:42'])).size, 0);
    const paused = await queue.enqueue('tags', { metadata: { ...metadata, jobType: 'tag_extraction' } });
    await queue.control(paused, 'pause');
    assert.equal(await queue.liveCount(), 1);
    const current = await readAiTaskQueue(queue, {});
    assert.deepEqual(current.items.map(item => item.id), [String(paused)]);
    assert.equal(current.summary.pendingProducts, 1);
    assert.equal(current.summary.attention, 1);
    const failed = await readAiTaskQueue(queue, { jobType: 'identity', status: 'attention' });
    assert.deepEqual(failed.items.map(item => item.id), [String(job!.id)]);
    const page = await readAiTaskQueue(queue, { status: 'all', limit: 1 });
    const next = await readAiTaskQueue(queue, { status: 'all', limit: 1, cursor: page.nextCursor! });
    assert.deepEqual(next.items, failed.items);
    await queue.control(paused, 'cancel');
    assert.equal((await readAiTaskQueue(queue, {})).summary.total, 0);
  });
