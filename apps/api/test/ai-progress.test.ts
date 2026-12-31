import assert from 'node:assert/strict';
import test from 'node:test';
import { recordAiTiming } from '../src/observability/ai-metrics.js';
import { MetricsRegistry } from '../src/observability/metrics.js';
test('AI timing writes bounded Redis hash counters and 48h expiry', async () => {
  const calls: string[] = [];
  const redis = {
    async hincrby(key: string, field: string, value: number) { calls.push(`h:${key}:${field}:${value}`); },
    async expire(key: string, seconds: number) { calls.push(`e:${key}:${seconds}`); },
  };
  await recordAiTiming(redis, { stage: 'standardization', workerId: 'w1', queueWaitMs: 12, firstContentMs: 34, responseMs: 56, inputBytes: 100, outputBytes: 20, retryClass: 'network', jobId: 1n });
  assert.ok(calls.some((line) => line.includes(':count:1')));
  assert.ok(calls.some((line) => line.includes(':retry_network:1')));
  assert.ok(calls.some((line) => line.endsWith(':172800')));
  assert.equal(calls.some((line) => line.includes('api_key') || line.includes('prompt')), false);
});

test('missing Redis is a no-op', async () => {
  await recordAiTiming(undefined, { stage: 'standardization', queueWaitMs: 0, firstContentMs: null, responseMs: 1, inputBytes: 0, outputBytes: 0, retryClass: null });
});

test('local metrics still receive AI timing when Redis is unavailable', async () => {
  const metrics = new MetricsRegistry();
  await recordAiTiming(undefined, { stage: 'standardization', queueWaitMs: 12, firstContentMs: 34, responseMs: 56, inputBytes: 100, outputBytes: 20, retryClass: 'network' }, undefined, metrics);
  assert.deepEqual(metrics.snapshot().standardization, {
    standardizationPlanningMs: 0,
    aiQueueWaitMs: 12,
    aiFirstContentMs: 34,
    aiResponseMs: 56,
    aiRetryTotal: 1,
  });
});
