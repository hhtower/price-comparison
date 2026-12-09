import assert from 'node:assert/strict';
import test from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import {
  hasCurrentStandardizationResult, productProcessingReason, productProcessingResults,
  productProcessingState, productProcessingSummary, PROCESSING_REASON_CODES,
} from '../src/ai/product-standardization-state.js';

const database = new Kysely({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
} });

test('current queue queries ignore historical offer skips before choosing a result and never inspect live offers', () => {
  for (const query of [productProcessingState(), productProcessingReason(), productProcessingResults(sql`queue_scope`)]) {
    const { sql: queryText } = query.compile(database);
    assert.match(queryText, /where result\.reason_code is distinct from 'offer_unavailable'\s+order by/);
    assert.doesNotMatch(queryText, /\bfrom offers\b/);
  }
  assert.ok(!PROCESSING_REASON_CODES.some(code => String(code) === 'offer_unavailable'));
});

test('absence of a usable result selects current active work or not processed in both queue query paths', () => {
  for (const query of [productProcessingState('item'), productProcessingReason('item', true)]) {
    const { sql: queryText } = query.compile(database);
    assert.match(queryText, /when r\.job_id is null then case when exists/);
    assert.match(queryText, /active\.product_id = "item"\."id"/);
    assert.match(queryText, /then 'in_progress' else 'not_processed' end/);
    assert.doesNotMatch(queryText, /then 'offer_unavailable'/);
  }
});

test('current pending summaries discard historical skip reasons and evidence', () => {
  for (const [reasonCode, reason] of [
    ['not_processed', '尚无模型处理结果。'],
    ['in_progress', '当前资料已有处理任务，请在任务台查看排队、暂停或执行状态。'],
  ]) {
    assert.deepEqual(productProcessingSummary({
      reasonCode, reason: 'Old offer was unavailable', evidence: [{ path: 'name', quote: 'Old evidence' }],
    }), { reasonCode, processingDisposition: 'pending', reason });
  }
});

test('unknown requests retain their policy-independent current result protection', () => {
  const { sql: queryText } = hasCurrentStandardizationResult().compile(database);
  assert.match(queryText, /r\.reason_code = 'request_outcome_unknown' or/);
  assert.match(queryText, /r\.reason_code is distinct from 'offer_unavailable'/);
  assert.match(queryText, /not exists\(select 1 from ai_standardization_results saved/);
  assert.equal(productProcessingSummary({
    reasonCode: 'request_outcome_unknown', requestError: 'timed out after 60000ms private upstream body',
  }).reason, '模型请求超时（60 秒），结果未知');
});
