import assert from 'node:assert/strict';
import test from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type QueryResult } from 'kysely';
import { AiRepository } from '../src/ai/ai.repository.js';
import type { DatabaseSchema } from '../src/database/types.js';
import { PIPELINE_VERSIONS, STANDARDIZATION_POLICY_VERSION } from '../src/ai/pipeline-versions.js';
import { buildStandardizationRequest, estimateStandardizationRequest, STANDARDIZATION_PROMPT_VERSION } from '../src/ai/standardization-request.js';
import { buildStandardizationReviewRequest } from '../src/ai/standardization-review-request.js';
import { parseStandardizationProtocolResponse } from '../src/ai/ai.schemas.js';
import { withProtocolRepairFeedback } from '../src/ai/protocol-repair.js';

const inputs = [{ productId: 11n, payload: { name: 'Catalog subscription' }, candidateStandardProductIds: [] }];
const proposals = parseStandardizationProtocolResponse({ items: [{
  id: '11', standardProductId: null, nullReason: 'insufficient_source',
  evidence: [{ path: 'name', quote: 'Catalog subscription' }],
}] }, [{ id: '11', candidateStandardProductIds: [] }]);

function fixture(stage: 'generate' | 'repair' | 'review', overrides: Record<string, unknown> = {}) {
  const batch = {
    job_id: 3n, product_ids: ['11'], step: 'request', job_type: 'manual_full', model: 'mock',
    prompt_version: STANDARDIZATION_PROMPT_VERSION, rule_version: STANDARDIZATION_POLICY_VERSION, pipeline_versions: PIPELINE_VERSIONS,
    request_budget_used: 1, request_budget_limit: 2, confirmed_requests: 1, unknown_requests: 0,
    error_source: 'invalid_response', retry_class: 'invalid_response',
    response_diagnostic: { version: 'response-audit-20261023-v1', finishReason: 'stop', phase: 'schema', code: 'items_type_invalid' },
    reference_snapshot: { reviewStage: stage, strategyVersion: 'approved-candidate-20261119-v1', catalogVersion: '0', candidates: [],
      inputs: [{ id: '11', candidateStandardProductIds: [], stats: { scanned: 0, compared: 0, truncated: false } }] },
    ...overrides,
  };
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<DatabaseConnection> {
      return {
        async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
          queries.push(query);
          return { rows: (query.sql.includes('from "ai_job_batches" as "b"') ? [batch] : []) as R[], numAffectedRows: 1n };
        },
        async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> { throw new Error('unexpected stream'); },
      };
    }
  }
  const db = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: database => new PostgresIntrospector(database), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  const repository = new AiRepository(db);
  const request = { jobId: 3n, model: 'mock', stage, proposals, inputs: inputs.map(input => ({ ...input, fingerprint: 'frozen' })), candidates: [] };
  repository.getBatchRequest = async () => request;
  return { batch, queries, db, repository, request };
}

for (const stage of ['generate', 'repair', 'review'] as const) {
  test(`${stage} preparation records the feedback-inclusive estimate without changing spent budgets or frozen references`, async () => {
    const f = fixture(stage);
    try {
      await f.repository.prepareBatch(7n);
      const built = stage === 'review' ? buildStandardizationReviewRequest(f.request, proposals) : buildStandardizationRequest(f.request);
      const expected = estimateStandardizationRequest(withProtocolRepairFeedback(built, f.batch));
      const update = f.queries.find(query => query.sql.startsWith('update "ai_job_batches"'))!;
      assert.ok(update, 'frozen preparation must save its exact request estimate');
      const index = /"request_estimate" = \$(\d+)/.exec(update.sql)!;
      assert.deepEqual(JSON.parse(String(update.parameters[Number(index[1]) - 1])), expected);
      assert.doesNotMatch(update.sql, /request_budget_|reference_snapshot|product_ids/);
      assert.equal(f.queries.some(query => query.sql.startsWith('insert')), false);
    } finally { await f.db.destroy(); }
  });
  test(`${stage} repair rejects an oversized complete request before any new plan or reservation`, async t => {
    const previous = process.env.AI_REQUEST_MAX_BYTES;
    process.env.AI_REQUEST_MAX_BYTES = '1';
    t.after(() => { if (previous === undefined) delete process.env.AI_REQUEST_MAX_BYTES; else process.env.AI_REQUEST_MAX_BYTES = previous; });
    const f = fixture(stage);
    try {
      await assert.rejects(f.repository.prepareBatch(7n), { retryClass: 'input_too_large', retryable: false });
      assert.equal(f.queries.some(query => /^(insert|update)/.test(query.sql)), false);
    } finally { await f.db.destroy(); }
  });
}

test('a spent request with a missing reference cannot replan or gain new child budgets', async () => {
  const f = fixture('generate', { reference_snapshot: null });
  try {
    await assert.rejects(f.repository.prepareBatch(7n), /reserved request/);
    assert.equal(f.queries.some(query => /^(insert|update)/.test(query.sql)), false);
  } finally { await f.db.destroy(); }
});
