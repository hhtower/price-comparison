import 'reflect-metadata';
import '../config/env.js';
import { NestFactory } from '@nestjs/core';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { AppModule } from '../app.module.js';
import { AiRepository } from '../ai/ai.repository.js';
import { StructuredLogger } from '../observability/request-context.js';
import { createAiConcurrencyCoordinator, createAiConcurrencyRedisClient, readAiConcurrency } from '../ai/ai-concurrency.js';
import { requireAiStandardizationWorker } from '../ai/ai-standardization-features.js';
import { connectTaskRedis, RedisTaskQueue } from '../ai/redis-task-queue.js';
import { createRedisIdentityWorker } from '../ai/redis-identity-worker.js';

export async function main(): Promise<void> {
  requireAiStandardizationWorker();
  const tasks = await connectTaskRedis();
  const queue = new RedisTaskQueue(tasks);
  const context = await NestFactory.createApplicationContext(AppModule);
  const repository = context.get(AiRepository);
  const concurrency = readAiConcurrency();
  const redis = createAiConcurrencyRedisClient();
  const worker = createRedisIdentityWorker({
    queue, concurrency, logger: context.get(StructuredLogger),
    aiCoordinator: createAiConcurrencyCoordinator(redis, { concurrency }),
    catalog: async () => (await repository.loadCandidateCatalog()).index,
    publish: async (versions, results, signal, id) => {
      await repository.publishMissingIdentities(versions, results, signal, id);
      await repository.planAttributes(queue, results[0]!.request.model, versions.map(version => BigInt(version.id)));
    },
    publishAttributes: (task, signal, id) => repository.publishAttributes(task, signal, id),
  });
  const shutdown = async () => {
    tasks.off('end', disconnected);
    await worker.stop();
    tasks.disconnect();
    redis.disconnect?.();
    await context.close();
  };
  const disconnected = () => { process.exitCode = 1; void shutdown(); };
  tasks.once('end', disconnected);
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  worker.start();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) void main();
