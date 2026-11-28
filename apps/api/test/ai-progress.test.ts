import assert from 'node:assert/strict';
import test from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection } from 'kysely';
import type { DatabaseSchema } from '../src/database/types.js';
import { recordAiTiming } from '../src/observability/ai-metrics.js';
import { MetricsRegistry } from '../src/observability/metrics.js';
import { extractionProgressDelta, getJobProgress, incrementJobProgress, progressSnapshotFromRow } from '../src/ai/ai-progress.repository.js';

test('progress exposes stale lifecycle reason even before terminal recovery and preserves request facts', () => {
  const snapshot = progressSnapshotFromRow({
    job_id: 1n, job_type: 'manual_full', status: 'paused', pipeline_current: false,
    error: 'earlier failure', confirmed_requests: 2, unknown_requests: 1,
  });
  assert.match(snapshot.staleReason ?? '', /过期/);
  assert.equal(snapshot.error, 'earlier failure');
  assert.equal(snapshot.requests.confirmed, 2);
  assert.equal(snapshot.requests.unknown, 1);
  assert.equal(progressSnapshotFromRow({ pipeline_current: true }).staleReason, null);
});

test('partial tag outcomes are processed but never reported as full successes', () => {
  const snapshot = progressSnapshotFromRow({
    job_type: 'tag_extraction', member_total: 4,
    tag_counts: { updated: 1, partial_success: 2, failed: 1 },
    tag_accepted: 3, tag_rejected: 1, tag_partial: 2,
  });
  assert.equal(snapshot.processed, '4');
  assert.equal(snapshot.succeeded, '1');
  assert.equal(snapshot.failed, '1');
  assert.equal(snapshot.tagResults?.partial_success, 2);
  assert.equal(snapshot.tagAcceptance?.partialProducts, 2);
});

test('text review uses member progress without inventing tag or identity stages', () => {
  const snapshot = progressSnapshotFromRow({
    job_type: 'text_review', total: 999n, processed: 999n,
    member_total: 4, member_queued: 1, member_running: 1,
    tag_counts: { updated: 1, failed: 1 }, tag_accepted: 99,
  });
  assert.equal(snapshot.total, '4');
  assert.equal(snapshot.queued, '1');
  assert.equal(snapshot.running, '1');
  assert.equal(snapshot.processed, '2');
  assert.equal(snapshot.succeeded, '1');
  assert.equal(snapshot.failed, '1');
  assert.equal(snapshot.tagResults, undefined);
  assert.equal(snapshot.textReviewResults?.updated, 1);
  assert.equal(snapshot.textReviewResults?.failed, 1);
  assert.equal(snapshot.tagAcceptance, undefined);
  assert.equal(snapshot.reviewStages, undefined);
  assert.equal(Reflect.get(snapshot, 'tagStages'), undefined);
  assert.equal(Reflect.get(snapshot, 'standardizationStages'), undefined);
});

for (const jobType of ['tag_extraction', 'membership_features']) {
  test(`${jobType} progress uses member outcomes and exposes its actual task type`, () => {
    const snapshot = progressSnapshotFromRow({
      job_id: 1n, job_type: jobType, status: 'running', phase: 'standardizing',
      total: 999n, queued: 999n, processed: 999n,
      member_total: 5, member_queued: 1, member_running: 1,
      tag_counts: { updated: 1, failed: 1, cancelled: 1 },
      tag_accepted: 2, tag_rejected: 1, tag_partial: 1,
      feature_accepted: 1, feature_rejected: 1,
      extraction_completed: 2, review_queued: 1, review_running: 1, review_completed: 1, publication_queued: 1,
    });
    assert.equal(snapshot.jobType, jobType);
    assert.equal(snapshot.total, '5');
    assert.equal(snapshot.queued, '1');
    assert.equal(snapshot.running, '1');
    assert.equal(snapshot.processed, '3');
    assert.equal(snapshot.succeeded, '1');
    assert.equal(snapshot.failed, '1');
    assert.deepEqual(snapshot.tagAcceptance, { acceptedTags: 2, rejectedTags: 1, partialProducts: 1 });
    assert.deepEqual(snapshot.featureAcceptance, jobType === 'membership_features'
      ? { acceptedProducts: 1, rejectedProducts: 1 } : undefined);
    assert.deepEqual(snapshot.reviewStages, {
      generationCompleted: 2, reviewQueued: 1, reviewRunning: 1, reviewCompleted: 1, publicationQueued: 1,
    });
    assert.equal(Reflect.get(snapshot, 'standardizationStages'), undefined);
    assert.equal(Reflect.get(snapshot, 'tagStages'), undefined);
  });
}

function progressDatabase() {
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<DatabaseConnection> {
      return {
        async executeQuery<R>(query: CompiledQuery) {
          queries.push(query);
          const rows = query.sql.includes('from ai_job_progress p')
            ? [{ job_id: 9n, version: 4n, status: 'running', total: 12n }] : [];
          return { rows: rows as R[], numAffectedRows: 1n };
        },
        async *streamQuery<R>(): AsyncIterableIterator<{ rows: R[] }> { throw new Error('Unexpected streaming query in progress test'); },
      };
    }
  }
  const database = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  return { database, queries };
}

test('progress writes update every counter and notify without aggregating job data', async () => {
  const f = progressDatabase();
  try {
    const result = await incrementJobProgress(f.database, {
      jobId: 9n, queued: -3, running: -2, processed: 3, succeeded: 2, failed: 1,
    });
    assert.equal(f.queries.length, 2, 'only the counter upsert and notification may execute');
    const [write, notify] = f.queries;
    assert.match(write!.sql, /insert into ai_job_progress/);
    assert.deepEqual(write!.parameters, [9n, 9n, -3n, -2n, 3n, 2n, 1n]);
    for (const counter of ['queued', 'running', 'processed', 'succeeded', 'failed']) {
      assert.ok(write!.sql.includes(`${counter} = greatest(0, ai_job_progress.${counter} + excluded.${counter})`));
    }
    assert.match(write!.sql, /version = ai_job_progress.version \+ 1/);
    assert.match(notify!.sql, /pg_notify\('ai_job_progress_changed'/);
    assert.deepEqual(notify!.parameters, ['9']);
    assert.equal(result, undefined);
  } finally { await f.database.destroy(); }
});

test('progress writes without deltas still advance the version and notify', async () => {
  const f = progressDatabase();
  try {
    await incrementJobProgress(f.database, { jobId: 9n });
    assert.equal(f.queries.length, 2);
    assert.deepEqual(f.queries[0]!.parameters, [9n, 9n, 0n, 0n, 0n, 0n, 0n]);
    assert.match(f.queries[0]!.sql, /version = ai_job_progress.version \+ 1/);
    assert.match(f.queries[1]!.sql, /pg_notify/);
  } finally { await f.database.destroy(); }
});

test('explicit progress reads retain aggregates and the version filter', async () => {
  const f = progressDatabase();
  try {
    const result = await getJobProgress(f.database, 9n, 3n);
    assert.equal(result?.version, '4');
    assert.equal(result?.total, '12');
    assert.equal(f.queries.length, 1);
    assert.match(f.queries[0]!.sql, /left join lateral/);
    assert.deepEqual(f.queries[0]!.parameters.slice(-3), [['account', 'top_up', 'top_up_half_price', 'rental', 'short_term'], 9n, 3n]);
  } finally { await f.database.destroy(); }
});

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

test('extraction progress moves expanded products for cache, oversized, claim and completion', () => {
  assert.deepEqual(extractionProgressDelta('initialize', 5), { queued: 5 });
  assert.deepEqual(extractionProgressDelta('cached', 2), { queued: -2, processed: 2, succeeded: 2 });
  assert.deepEqual(extractionProgressDelta('oversized', 2), { queued: -2, failed: 2 });
  assert.deepEqual(extractionProgressDelta('claimed', 3), { queued: -3, running: 3 });
  assert.deepEqual(extractionProgressDelta('succeeded', 3), { running: -3, processed: 3, succeeded: 3 });
  assert.deepEqual(extractionProgressDelta('retry', 3), { running: -3, queued: 3, failed: -3 });
  assert.deepEqual(extractionProgressDelta('failed', 3), { running: -3, failed: 3 });
});

test('progress snapshot reports request, publication and terminal result dimensions', () => {
  const snapshot = progressSnapshotFromRow({
    job_id: 9n, version: 4n, phase: 'standardizing', status: 'running', total: 12n,
    queued: 2n, running: 3n, processed: 7n, succeeded: 6n, failed: 1n, unique_input_count: 8,
    batch_total: 3, batch_queued: 1, batch_running: 1, batch_succeeded: 1,
    confirmed_requests: 2, unknown_requests: 1, request_budget_used: 3, request_budget_limit: 5,
    unit_total: 4, unit_queued: 1, unit_running: 1, unit_succeeded: 2, published_members: 6, pending_members: 4,
    classified: 6, unclassified: 2, standard_products: 3, reason_counts: { invalid_response: 1, input_too_large: 1 },
    updated_at: new Date('2026-09-20T00:00:00.000Z'),
  });
  assert.equal(snapshot.rawProductCount, 12);
  assert.equal(snapshot.uniqueInputCount, 8);
  assert.deepEqual(snapshot.requests, { totalBatches: 3, queuedBatches: 1, runningBatches: 1, succeededBatches: 1, failedBatches: 0, cancelledBatches: 0, confirmed: 2, unknown: 1, budgetUsed: 3, budgetLimit: 5 });
  assert.equal(snapshot.publication.publishedMembers, 6);
  assert.deepEqual(snapshot.results.unclassifiedReasons, { invalid_response: 1, input_too_large: 1 });
  assert.equal(Object.hasOwn(snapshot, 'missing'), false);
});

test('progress snapshot does not count failed inputs as failed request batches', () => {
  for (const batchFailed of [0, 1]) {
    const snapshot = progressSnapshotFromRow({ job_id: 9n, status: 'failed', failed: 1n, batch_failed: batchFailed });
    assert.equal(snapshot.requests.failedBatches, batchFailed);
    assert.equal(snapshot.failed, '1');
    assert.equal(snapshot.status, 'failed');
  }
});

test('standardization stages report batch work without inventing published product results', () => {
  const snapshot = progressSnapshotFromRow({
    job_type: 'manual_full', extraction_completed: 3, review_queued: 2,
    review_running: 1, review_completed: 4, publication_queued: 5,
    batch_succeeded: 7, total: 20n,
  });
  assert.deepEqual(snapshot.reviewStages, {
    generationCompleted: 3, reviewQueued: 2, reviewRunning: 1, reviewCompleted: 4, publicationQueued: 5,
  });
  assert.equal(Reflect.get(snapshot, 'tagStages'), undefined);
  assert.equal(Reflect.get(snapshot, 'standardizationStages'), undefined);
  assert.equal(snapshot.results.classified, 0);
  assert.equal(snapshot.publication.publishedMembers, 0);
  assert.equal(snapshot.processed, '0');
  assert.deepEqual(progressSnapshotFromRow({ job_type: 'tag_extraction' }).reviewStages, {
    generationCompleted: 0, reviewQueued: 0, reviewRunning: 0, reviewCompleted: 0, publicationQueued: 0,
  });
});
