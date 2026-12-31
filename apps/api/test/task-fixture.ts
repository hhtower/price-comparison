import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { connectTaskRedis, RedisTaskQueue } from '../src/ai/redis-task-queue.js';

export async function seedAdminTasks(context: TestContext, shopId: bigint, count: number) {
  if (!process.env.TEST_AI_TASK_REDIS_URL) throw new Error('Dedicated TEST_AI_TASK_REDIS_URL required');
  const redis = await connectTaskRedis({ AI_TASK_REDIS_URL: process.env.TEST_AI_TASK_REDIS_URL });
  const queue = new RedisTaskQueue(redis);
  const ids: string[] = [];
  context.after(async () => {
    try {
      for (const id of ids) {
        await queue.control(BigInt(id), 'cancel');
        await redis.zrem('ai:tasks:history', id);
        await redis.del('ai:tasks:task:' + id);
      }
    } finally { redis.disconnect(); }
  });
  for (let index = 0; index < count; index++) {
    const id = await queue.enqueue(randomUUID(), { metadata: { jobType: 'incremental', model: 'mock',
      productIds: [String(index + 1)], scopeShopId: String(shopId) } });
    ids.unshift(String(id));
  }
  return ids;
}
