import assert from 'node:assert/strict';
import test from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { DiagnosticsRepository } from '../src/crawler/diagnostics.repository.js';
import type { DatabaseSchema } from '../src/database/types.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { up, down } from '../src/database/migrations/024_crawler_monitor_indexes_20261027.js';

test('monitor queries aggregate recent outcomes in SQL, filter active tasks and reuse current offer prices', async () => {
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<any> {
      return { executeQuery: async (query: CompiledQuery) => {
        queries.push(query);
        if (query.sql.includes('as list_succeeded')) return { rows: [{ list_succeeded: '8', list_failed: '2', failed_recent: '3', settlement_failed: '1' }] };
        if (query.sql.includes('as oldest')) return { rows: [{ oldest: null, queued: '12', running: '2', deferred: '4', settlement_queued: '1', settlement_running: '0', settlement_deferred: '1' }] };
        if (query.sql.includes('as eligible')) return { rows: [{ eligible: '20', verified: '15', priced: '20', estimated: '3', expired: '2', missing: '0', recently_verified: '4' }] };
        return { rows: [] };
      } };
    }
  }
  const database = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  try {
    const result = await new DiagnosticsRepository(database).snapshot();
    assert.deepEqual(result.instances, { queued: 12, running: 2, failedRecent: 3 });
    assert.equal(result.windowRuns, 10);
    assert.equal(result.listSucceeded, 8);
    assert.deepEqual(result.coverage, { eligible: 20, verified: 15, priced: 20, estimated: 3, expired: 2, missing: 0, supported: 0, supportedVerified: 0, unsupported: 20 });
    assert.deepEqual(result.settlementQueue, { queued: 1, running: 0, deferred: 1, failedRecent: 1 });
    assert.equal('durations' in result, false);
    assert.equal('requests' in result, false);
    assert.equal(queries.length, 5, 'health reuses the existing snapshot queries');
    const active = queries.find(query => query.sql.includes('as oldest'))!.sql;
    assert.match(active, /where status in \('queued', 'running'\)/u);
    const recent = queries.find(query => query.sql.includes('as list_succeeded'))!.sql;
    assert.match(recent, /where status in \('succeeded', 'failed'\) and finished_at >=/u);
    assert.doesNotMatch(recent, /crawl_metrics|coalesce/iu);
    const coverage = queries.find(query => query.sql.includes('as eligible'))!.sql;
    assert.match(coverage, /catalog_read_offer_prices/u);
    assert.doesNotMatch(coverage, /join lateral/iu);
    assert.match(coverage, /captured_at </u);
    assert.match(coverage, /group by latest.shop_id/u);
    const shops = queries.find(query => query.sql.startsWith('select "id"'))!.sql;
    assert.match(shops, /"last_success_at"/u);
    assert.match(shops, /"protocol"/u);
    const samples = queries.find(query => query.sql.includes('latest.crawl_metrics'))!.sql;
    assert.match(samples, /join lateral/u);
    assert.match(samples, /where shop_id = sh.id/u);
    assert.match(samples, /task_type = 'list' and status = 'succeeded' and crawl_metrics is not null/u);
    assert.match(samples, /limit 1/u);
    assert.doesNotMatch(samples, /distinct on|source_fetch_run_id|settlement_metrics|task_type = 'settlement'/iu);
    assert.equal(samples.match(/\bfetch_runs\b/gu)?.length, 1, 'list samples must not scan verification history');
    assert.equal(samples.match(/\bjoin lateral\b/gu)?.length, 1);
    await new JobsRepository(database).fetchRunCounts();
    assert.match(queries.at(-1)!.sql, /where q.status in \('queued', 'running'\)\s+or \(q.status = 'failed' and q.finished_at >/u);
    await up(database as unknown as Kysely<unknown>);
    await down(database as unknown as Kysely<unknown>);
    const migrations = queries.slice(-4).map(query => query.sql);
    assert.match(migrations[0]!, /include \(status, task_type\) where status in \('succeeded', 'failed'\)/u);
    assert.match(migrations[1]!, /\(shop_id, finished_at desc nulls last, id desc\)/u);
    assert.match(migrations[1]!, /where task_type = 'list' and status = 'succeeded' and crawl_metrics is not null/u);
    assert.equal(migrations[2], 'drop index fetch_runs_latest_list_metrics');
    assert.equal(migrations[3], 'drop index fetch_runs_recent_outcomes');
  } finally { await database.destroy(); }
});

test('canonical health distinguishes outages, never-success and majority stale without duplicating alias budgets', async t => {
  const previousTarget = process.env.CRAWLER_TARGET_INTERVAL_MS;
  process.env.CRAWLER_TARGET_INTERVAL_MS = '2700000';
  t.after(() => {
    if (previousTarget === undefined) delete process.env.CRAWLER_TARGET_INTERVAL_MS;
    else process.env.CRAWLER_TARGET_INTERVAL_MS = previousTarget;
  });
  const recentSuccess = new Date(Date.now() - 60_000);
  const oldSuccess = new Date(Date.now() - 10_800_000);
  const shops = [
    { id: 1n, platform: '16688', url: 'https://www.16688.store/a', last_success_at: oldSuccess },
    { id: 2n, platform: '16688', url: 'https://WWW.16688.COM.CN./b', last_success_at: oldSuccess },
    { id: 3n, platform: '16688', url: 'https://www.16688.com.cn/c', last_success_at: null },
    { id: 4n, platform: 'unknown', url: 'https://never.example', last_success_at: null },
    { id: 5n, platform: 'test', url: 'https://partial.example/a', last_success_at: recentSuccess },
    { id: 6n, platform: 'test', url: 'https://partial.example/b', last_success_at: oldSuccess },
    { id: 7n, platform: 'test', url: 'https://partial.example/c', last_success_at: null },
    { id: 8n, platform: 'test', url: 'https://fresh.example', last_success_at: recentSuccess },
    { id: 9n, platform: 'test', url: 'https://half.example/a', last_success_at: recentSuccess },
    { id: 10n, platform: 'test', url: 'https://half.example/b', last_success_at: oldSuccess },
  ];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<any> {
      return { executeQuery: async (query: CompiledQuery) => {
        if (query.sql.includes('as list_succeeded')) return { rows: [
          { shop_id: 1n, failure_cause: '缺少店铺编号', list_succeeded: '0', list_failed: '5', failed_recent: '5', settlement_failed: '0' },
          { shop_id: 2n, failure_cause: '缺少店铺编号', list_succeeded: '0', list_failed: '2', failed_recent: '3', settlement_failed: '1' },
          { shop_id: 2n, failure_cause: '请求超时', list_succeeded: '0', list_failed: '1', failed_recent: '1', settlement_failed: '0' },
          { shop_id: 5n, failure_cause: null, list_succeeded: '2', list_failed: '0', failed_recent: '0', settlement_failed: '0' },
          { shop_id: 99n, failure_cause: '其他错误', list_succeeded: '0', list_failed: '20', failed_recent: '20', settlement_failed: '0' },
        ] };
        if (query.sql.includes('as eligible')) return { rows: [
          { shop_id: 1n, eligible: '10', verified: '2', stale: '9', priced: '10', estimated: '0', expired: '8', missing: '0', recently_verified: '2' },
          { shop_id: 2n, eligible: '4', verified: '3', stale: '1', priced: '4', estimated: '1', expired: '0', missing: '0', recently_verified: '3' },
          { shop_id: 8n, eligible: '10', verified: '2', stale: '6', priced: '10', estimated: '8', expired: '0', missing: '0', recently_verified: '2' },
          { shop_id: 9n, eligible: '10', verified: '2', stale: '5', priced: '10', estimated: '0', expired: '8', missing: '0', recently_verified: '2' },
        ] };
        if (query.sql.startsWith('select "id"')) return { rows: shops };
        if (query.sql.includes('latest.crawl_metrics')) return { rows: [{
          shop_id: 1n,
          list_metrics: { version: 1, hosts: {
            'www.16688.store': { requests: 2, retries: 0, list: 2, networkMs: 20 },
            'WWW.16688.COM.CN.': { requests: 3, retries: 1, list: 1, channel: 1, settlement: 1, networkMs: 30 },
          } },
        }] };
        return { rows: [] };
      } };
    }
  }
  const database = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  try {
    const result = await new DiagnosticsRepository(database).snapshot();
    assert.equal(result.targetIntervalMs, 2_700_000);
    assert.equal(result.staleAfterMs, 5_400_000);
    assert.deepEqual(result.health.find(item => item.host === 'www.16688.store'), {
      host: 'www.16688.store', activeShops: 3, lastSuccessAt: oldSuccess.toISOString(),
      oldestSuccessAt: oldSuccess.toISOString(), staleShops: 2, neverSucceededShops: 1,
      listSucceeded: 0, listFailed: 8, settlementFailed: 1,
      topErrors: [{ cause: '缺少店铺编号', list: 7, settlement: 1 }, { cause: '请求超时', list: 1, settlement: 0 }],
      publicOffers: 14, staleOffers: 10, status: 'no_success',
    });
    assert.equal(result.health.length, 5);
    assert.equal(result.health.find(item => item.host === 'never.example')?.status, 'no_history');
    assert.equal(result.health.find(item => item.host === 'partial.example')?.status, 'majority_stale');
    assert.equal(result.health.find(item => item.host === 'fresh.example')?.status, 'stale_offers');
    assert.equal(result.health.find(item => item.host === 'half.example')?.status, 'fresh');
    assert.equal(result.listFailed, 28, 'global recent counts retain existing all-run semantics');
    assert.equal(result.listSucceeded, 2);
    assert.equal(result.coverage.eligible, 34);
    assert.equal(result.coverage.verified, 9);
    assert.deepEqual(result.budgets.find(item => item.host === 'www.16688.store'), {
      host: 'www.16688.store', shops: 3, sampledShops: 1, requests: 5, retries: 1,
      list: 3, channel: 1, settlement: 1, estimatedMs: 18750, recommendedIntervalMs: 18750,
    });
    assert.equal(result.budgets.some(item => item.host === 'www.16688.com.cn'), false);
  } finally { await database.destroy(); }
});

test('network-bound list round estimate respects both host and global concurrency limits', async t => {
  const previous = { CRAWLER_CONCURRENCY: process.env.CRAWLER_CONCURRENCY, CRAWLER_HOST_CONCURRENCY: process.env.CRAWLER_HOST_CONCURRENCY };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<any> {
      return { executeQuery: async (query: CompiledQuery) => {
        if (query.sql.startsWith('select "id"')) return { rows: [
          { id: 1n, platform: 'slow', url: 'https://slow.example/a', last_success_at: null },
          { id: 2n, platform: 'slow', url: 'https://slow.example/b', last_success_at: null },
        ] };
        if (query.sql.includes('latest.crawl_metrics')) return { rows: [{
          shop_id: 1n, list_metrics: { version: 1, hosts: {
            'slow.example': { requests: 1, list: 1, networkMs: 240_000 },
          } },
        }] };
        return { rows: [] };
      } };
    }
  }
  const database = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  try {
    for (const [global, host, expected] of [[30, 4, 150_000], [2, 4, 300_000]]) {
      process.env.CRAWLER_CONCURRENCY = String(global);
      process.env.CRAWLER_HOST_CONCURRENCY = String(host);
      const result = await new DiagnosticsRepository(database).snapshot();
      assert.equal(result.budgets[0]?.estimatedMs, expected);
    }
  } finally { await database.destroy(); }
});
