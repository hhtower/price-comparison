import assert from 'node:assert/strict';
import test from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { AdminRepository } from '../src/admin/admin.repository.js';
import type { DatabaseSchema } from '../src/database/types.js';
import { productProcessingSummary } from '../src/ai/product-standardization-state.js';
import { PIPELINE_VERSIONS, STANDARDIZATION_POLICY_VERSION, taskResultVersions } from '../src/ai/pipeline-versions.js';

test('pending lists disable JIT only within their transaction and fetch summaries after pagination', async () => {
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<any> {
      return { executeQuery: async (query: CompiledQuery) => {
        queries.push(query);
        if (query.sql.includes('as "processing_state"')) {
          return { rows: [{ id: 1n, processing_state: { reasonCode: 'request_outcome_unknown', requestError: 'timed out after 60000ms secret upstream body' } }] };
        }
        if (query.sql.includes('as "_processing_stats"')) return { rows: [{ id: 1n, _total: '3',
          _processing_stats: { total: 3, oldestContentChangedAt: '2026-11-01T00:00:00+00:00',
            reasons: [{ reasonCode: 'request_outcome_unknown', count: 3 }] } }] };
        return { rows: query.sql.includes('from "products"') ? [{ id: 1n, _total: 3 }] : [] };
      } };
    }
  }
  const database = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  try {
    const result = await new AdminRepository(database).listProducts({ pending: true, page: 1, limit: 1 });
    assert.equal(result.total, 3);
    assert.deepEqual(result.processingStats, { total: 3, oldestContentChangedAt: '2026-11-01T00:00:00.000Z',
      reasons: [{ reasonCode: 'request_outcome_unknown', count: 3 }] });
    assert.deepEqual(result.items[0]?.processing_summary, {
      reasonCode: 'request_outcome_unknown', processingDisposition: 'retry_available',
      reason: '模型请求超时（60 秒），结果未知',
    });
    assert.equal(queries[0]?.sql, 'set local jit = off');
    const summary = queries.find(query => query.sql.includes('as "processing_state"'))!;
    assert.ok(summary.parameters.includes(PIPELINE_VERSIONS.prompt));
    assert.ok(summary.parameters.includes(STANDARDIZATION_POLICY_VERSION));
    assert.ok(summary.parameters.includes(JSON.stringify(taskResultVersions('standardization'))));
    assert.equal(summary.parameters.at(-1), 1n);
    assert.ok(queries.indexOf(summary) > queries.findIndex(query => query.sql.includes('limit')));
    queries.length = 0;
    await new AdminRepository(database).listProducts({ page: 1, limit: 1 });
    assert.equal(queries.length, 2, 'raw products only fetch the page and its prices');
    assert.match(queries[1]!.sql, /from "offers"/u);
    assert.deepEqual(queries[1]!.parameters, [1n]);
    assert.ok(!queries[0]!.sql.includes('set local'));
  } finally { await database.destroy(); }
});

test('conflicting pending and processing status filters are rejected before querying', async () => {
  let queries = 0;
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<any> {
      return { executeQuery: async () => { queries++; return { rows: [] }; } };
    }
  }
  const database = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  try {
    for (const pending of [true, false]) {
      for (const processingStatus of ['pending', 'quarantine', 'exclude'] as const) {
        await assert.rejects(new AdminRepository(database).listProducts({ pending, processingStatus }),
          { code: 'INVALID_PROCESSING_FILTER' });
      }
    }
    assert.equal(queries, 0);
  } finally { await database.destroy(); }
});

test('manual review queues show the review reason instead of transport audit metadata', () => {
  const reason = `[codex-offline-manual:review-1] manifest=${'a'.repeat(64)}; Codex user-authorized-offline-rereview-20261120; action=quarantine; unlock=false; allowEvidenceConflict=false; 缺少正式套餐名称，补充账单套餐后重新审核`;
  assert.deepEqual(productProcessingSummary({ reasonCode: 'manual_quarantine', manualReason: reason }), {
    reasonCode: 'manual_quarantine', processingDisposition: 'review_required',
    reason: '缺少正式套餐名称，补充账单套餐后重新审核',
  });
  assert.equal(productProcessingSummary({ reasonCode: 'manual_exclude', manualReason: '目录不收录该服务' }).processingDisposition, 'handled');
  assert.match(productProcessingSummary({ reasonCode: 'assignment_unavailable' }).reason, /标准/);
  assert.match(productProcessingSummary({ reasonCode: 'policy_stale' }).reason, /版本/);
  const condition = `${'待补资料'.repeat(65)}；下次核验条件：补充账单`;
  assert.ok(productProcessingSummary({ reasonCode: 'manual_quarantine', manualReason: condition }).reason.endsWith('补充账单'));
});

test('processing summaries distinguish stale evidence, manual protection and absent historical reasons', () => {
  assert.equal(productProcessingSummary({ reasonCode: 'source_changed', reason: 'old failure' }).reason,
    '商品资料或人工归类已变化，历史处理结果已过期。');
  assert.deepEqual(productProcessingSummary({ reasonCode: 'manual_decision_preserved', manualReason: '需人工核验' }), {
    reasonCode: 'manual_decision_preserved', processingDisposition: 'review_required', reason: '需人工核验',
  });
  assert.equal(productProcessingSummary({ reasonCode: 'provider_error' }).reason, '处理未完成，历史记录未提供具体原因。');
  assert.equal(productProcessingSummary({ reasonCode: 'review_rejected', reason: 'a\n'.repeat(300) }).reason.length, 240);
});

test('processing summaries expose only nonempty current non-manual evidence', () => {
  const evidence = [{ path: 'name', quote: 'Unmatched offer' }];
  assert.deepEqual(productProcessingSummary({ reasonCode: 'unmatched', reason: 'No candidate matches', evidence }), {
    reasonCode: 'unmatched', processingDisposition: 'retry_available', reason: 'No candidate matches', evidence,
  });
  for (const reasonCode of ['manual_decision_preserved', 'source_changed', 'not_processed']) {
    assert.equal(Object.hasOwn(productProcessingSummary({ reasonCode, evidence }), 'evidence'), false);
  }
  for (const empty of [undefined, null, []]) {
    assert.equal(Object.hasOwn(productProcessingSummary({ reasonCode: 'unmatched', evidence: empty }), 'evidence'), false);
  }
});
