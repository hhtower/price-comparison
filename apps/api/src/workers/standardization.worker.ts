import { Inject, Injectable } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.providers.js';
import { PgNotifications } from '../database/pg-notifications.js';
import { AiRepository } from '../ai/ai.repository.js';
import { readAiConcurrency } from '../ai/ai-concurrency.js';
import { enqueueIdentity } from '../ai/redis-identity-worker.js';
import { connectTaskRedis, RedisTaskQueue } from '../ai/redis-task-queue.js';

@Injectable()
export class StandardizationWorker {
  constructor(@Inject(AiRepository) private readonly repository: AiRepository, @Inject(PG_POOL) private readonly pool: Pool) {}

  async plan(queue: RedisTaskQueue, model: string, productIds: bigint[], signal: AbortSignal) {
    for await (const batch of this.repository.planMissingIdentities(model, { productIds, queue })) {
      signal.throwIfAborted();
      if (batch.request) await enqueueIdentity(queue, batch.request, batch.versions);
    }
    signal.throwIfAborted();
    await this.repository.planAttributes(queue, model, productIds);
  }

  async start(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const model = process.env.AI_MODEL!.trim();
    const limit = readAiConcurrency() * 2;
    const redis = await connectTaskRedis();
    const queue = new RedisTaskQueue(redis);
    const dirty = new Set<bigint>();
    let listener: PgNotifications | undefined;
    try {
      listener = await PgNotifications.open(this.pool, 'product_evidence_changed', undefined, payload => {
        for (const id of payload.split(',')) if (/^[1-9]\d{0,18}$/u.test(id)) dirty.add(BigInt(id));
      });
      let recovery = this.repository.productPages();
      await redis.set('ai:recovery', '1');
      while (!signal.aborted) {
        listener.check();
        if (await redis.set('ai:recovery', '1', 'NX')) recovery = this.repository.productPages();
        if (await queue.outstanding() >= limit) {
          await sleep(250, undefined, { signal });
          continue;
        }
        const ids: bigint[] = [];
        for (const id of dirty) {
          dirty.delete(id);
          ids.push(id);
          if (ids.length === 128) break;
        }
        const page = ids.length ? ids : (await recovery.next()).value;
        if (page) await this.plan(queue, model, page, signal);
        else await listener.wait(signal);
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      redis.disconnect();
      await listener?.close();
    }
  }
}
