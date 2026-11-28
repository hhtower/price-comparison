import assert from 'node:assert/strict';
import { seedUsableOffers } from './standardization-review-fixture.js';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { finalizeAiJob } from '../src/ai/standardization-finalizer.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { createAiWorker, createOpenAiModelCall } from '../src/ai/ai.worker.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { createTagJob } from '../src/ai/tag-extraction-jobs.js';
import { seedAttributePublication } from './attribute-publication-fixture.js';

describe('standardization and attribute response completeness', () => {
  let database: Kysely<DatabaseSchema>;
  let admin: Pool;
  let schema = '';
  let sequence = 0;

  beforeEach(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required for AI integration tests');
    schema = `ai_missing_batch_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    process.env.PG_SCHEMA = schema;
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path="${schema}",public`, max: 12 });
    database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
    await migrateToLatest(database);
    await database.insertInto('standard_products').values({
      name: 'Fixture subscription', canonical_family: 'fixture', canonical_product: 'subscription', canonical_tier: 'standard',
      verification_state: 'verified', catalog_definition: 'Only the named fixture subscription; unrelated listings are not matches.',
    }).execute();
  });

  afterEach(async () => {
    await database?.destroy();
    if (admin && schema) await admin.query(`drop schema if exists "${schema}" cascade`);
    await admin?.end();
    delete process.env.PG_SCHEMA;
  });

  async function missingJob(batchSize = 2, attribute = true) {
    const shop = await database.insertInto('shops').values({
      platform: 'integration', url: `https://shop.invalid/missing-${++sequence}`, name: `missing-${sequence}`,
      enabled: true, deleted_at: null, last_fetch_at: null, last_error: null,
    }).returning('id').executeTakeFirstOrThrow();
    const productIds: bigint[] = [];
    for (const name of [`alpha-${sequence}`, `beta-${sequence}`]) {
      const sourceData = { evidence: name.repeat(name.startsWith('alpha') ? 50 : 65) };
      const fingerprint = productContentFingerprint({ name, spec: 'monthly', sourceData });
      const product = await database.insertInto('products').values({
        shop_id: shop.id, external_id: name, name, spec: 'monthly', source_category: '', source_data: jsonb(sourceData),
        normalized_key: name, url: `https://product.invalid/${name}`, deleted_at: null, content_version: 1n,
        content_fingerprint: fingerprint, standardization_locked: false,
      }).returning('id').executeTakeFirstOrThrow();
      productIds.push(product.id);
    }
    await seedUsableOffers(database, productIds);
    if (!attribute) return new AiRepository(database).createJob({ model: `missing-${sequence}`, productIds, batchSize });
    const standard = await database.selectFrom('standard_products').select('id').executeTakeFirstOrThrow();
    await database.insertInto('standard_product_members').values(productIds.map(productId => ({
      product_id: productId, standard_product_id: standard.id, assignment_source: 'ai' as const, publication_state: 'published' as const,
    }))).execute();
    const job = await database.transaction().execute(tx => createTagJob(tx, { model: `missing-${sequence}`, productIds }));
    const batches = await database.selectFrom('ai_job_batches').selectAll().where('job_id', '=', job.id).orderBy('id').execute();
    assert.equal(batches.length, 1);
    return { ...job, batches };
  }

  test('complete but incomplete-ID output gets one diagnostic repair then fails at the existing budget without partial writes', async () => {
    const job = await missingJob(2, false);
    const repository = new AiRepository(database);
    const jobs = new JobsRepository(database);
    let calls = 0;
    let settled = Promise.withResolvers<void>();
    const call = createOpenAiModelCall(repository, {
      AI_BASE_URL: 'https://model.invalid/v1', AI_API_KEY: 'mock', AI_MODEL: job.model,
    }, async (_url, init) => {
      calls++;
      const sent = JSON.parse(String(init?.body));
      assert.equal(sent.stream, true);
      if (calls === 2) assert.match(sent.messages[2].content, /missing_item_id/);
      const request = await repository.getBatchRequest(job.batches[0]!.id);
      const first = request.inputs[0]!;
      const name = (first.payload as { name: string }).name;
      const content = JSON.stringify({ items: [{
        id: String(first.productId), standardProductId: null, nullReason: 'insufficient_source', evidence: [{ path: 'name', quote: name }],
      }] });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
    const worker = createAiWorker({
      claimNext: jobs.claimNext.bind(jobs), heartbeat: jobs.heartbeat.bind(jobs),
      complete: jobs.complete.bind(jobs), fail: jobs.fail.bind(jobs), requeue: jobs.requeue.bind(jobs),
      onSettled: () => settled.resolve(),
    }, { repository, modelCall: call, workerId: 'missing-standardization', concurrency: 1 });
    try {
      assert.equal(await worker.runOnce(), 1);
      await settled.promise;
      assert.equal(calls, 1, JSON.stringify(await database.selectFrom('ai_job_batches').select(['error_source', 'error'])
        .where('job_id', '=', job.id).execute()));
      const queued = await database.selectFrom('ai_job_batches').selectAll().where('id', '=', job.batches[0]!.id).executeTakeFirstOrThrow();
      assert.equal(queued.status, 'queued');
      assert.equal(queued.request_budget_used, 1);
      assert.equal(queued.confirmed_requests, 1);
      assert.equal(queued.validated_decision, null);
      assert.equal((await database.selectFrom('ai_standardization_results').select('product_id').where('job_id', '=', job.id).execute()).length, 0);
      await database.updateTable('ai_job_batches').set({ available_at: new Date(0) }).where('id', '=', queued.id).execute();
      settled = Promise.withResolvers<void>();
      assert.equal(await worker.runOnce(), 1);
      await settled.promise;
      assert.equal(calls, 2);
      assert.equal(await worker.runOnce(), 0);
      const batches = await database.selectFrom('ai_job_batches')
        .select(['status', 'error_source', 'round', 'validated_decision', 'request_budget_used', 'confirmed_requests'])
        .where('job_id', '=', job.id).execute();
      assert.deepEqual(batches, [{
        status: 'failed', error_source: 'invalid_response', round: 0, validated_decision: null,
        request_budget_used: 2, confirmed_requests: 2,
      }]);
      const results = await database.selectFrom('ai_standardization_results').select(['status', 'reason_code'])
        .where('job_id', '=', job.id).execute();
      assert.deepEqual(results, [
        { status: 'unclassified', reason_code: 'invalid_response' }, { status: 'unclassified', reason_code: 'invalid_response' },
      ]);
      const members = await database.selectFrom('ai_job_input_members').select('missing_reprocess_count').where('job_id', '=', job.id).execute();
      assert.ok(members.every(member => member.missing_reprocess_count === 0));
      const finished = await database.selectFrom('ai_jobs').select('status').where('id', '=', job.id).executeTakeFirstOrThrow();
      assert.equal(finished.status, 'ready_with_errors');
    } finally { await worker.stop(); }
  });

  test('diagnostic repair uses a new fenced claim and atomically checkpoints a complete valid response', async () => {
    const job = await missingJob(2, false);
    const batchId = job.batches[0]!.id;
    const repository = new AiRepository(database);
    const jobs = new JobsRepository(database);
    let settled = Promise.withResolvers<void>();
    let calls = 0;
    let oldToken = '';
    const call = createOpenAiModelCall(repository, {
      AI_BASE_URL: 'https://model.invalid/v1', AI_API_KEY: 'mock', AI_MODEL: job.model,
    }, async (_url, init) => {
      calls++;
      const sent = JSON.parse(String(init?.body));
      assert.equal(sent.stream, true);
      if (calls === 1) return new Response('data: {"choices":[{"delta":{"content":"{\\"items\\":true}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      assert.match(sent.messages[2].content, /items_type_invalid/);
      const before = await database.selectFrom('ai_job_batches').selectAll().where('id', '=', batchId).executeTakeFirstOrThrow();
      await assert.rejects(jobs.fail('ai_batch', batchId, 'protocol-repair', 'late failure', {
        retry: true, retryClass: 'invalid_response', claimToken: oldToken,
      }), /lease/);
      await assert.rejects(repository.reserveBatchRequest(batchId, {
        workerId: 'protocol-repair', attempt: 1n, token: oldToken,
      }), /stale_lease/);
      assert.deepEqual(await database.selectFrom('ai_job_batches').selectAll().where('id', '=', batchId).executeTakeFirstOrThrow(), before);
      const request = await repository.getBatchRequest(batchId);
      const content = JSON.stringify({ items: request.inputs.map(input => ({
        id: String(input.productId), standardProductId: null, nullReason: 'insufficient_source',
        evidence: [{ path: 'name', quote: (input.payload as { name: string }).name }],
      })) });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, 12) } }] })}\n\n`
        + `data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(12) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
    const worker = createAiWorker({
      claimNext: async (...args) => {
        const next = await jobs.claimNext(...args);
        if (!oldToken && next) oldToken = String(next.row.claim_token);
        return next;
      },
      heartbeat: jobs.heartbeat.bind(jobs), complete: jobs.complete.bind(jobs),
      fail: jobs.fail.bind(jobs), requeue: jobs.requeue.bind(jobs), onSettled: () => settled.resolve(),
    }, { repository, modelCall: call, workerId: 'protocol-repair', concurrency: 1 });
    try {
      assert.equal(await worker.runOnce(), 1);
      await settled.promise;
      const queued = await database.selectFrom('ai_job_batches').selectAll().where('id', '=', batchId).executeTakeFirstOrThrow();
      assert.equal(queued.status, 'queued');
      assert.equal(queued.validated_decision, null);
      await database.updateTable('ai_job_batches').set({ available_at: new Date(0) }).where('id', '=', batchId).execute();
      settled = Promise.withResolvers<void>();
      assert.equal(await worker.runOnce(), 1);
      await settled.promise;
      const complete = await database.selectFrom('ai_job_batches').selectAll().where('id', '=', batchId).executeTakeFirstOrThrow();
      assert.equal(calls, 2);
      assert.equal(complete.status, 'succeeded');
      assert.equal(complete.step, 'done');
      assert.equal(complete.request_budget_used, 2);
      assert.equal(complete.confirmed_requests, 2);
      assert.equal(complete.unknown_requests, 0);
      assert.equal((complete.validated_decision as { items: unknown[] }).items.length, 2);
      assert.equal((await database.selectFrom('ai_standardization_results').select('product_id').where('job_id', '=', job.id).execute()).length, 0);
      const review = await database.selectFrom('ai_job_batches').selectAll()
        .where('job_id', '=', job.id).where('id', '!=', batchId).execute();
      assert.equal(review.length, 1);
      assert.equal((review[0]!.reference_snapshot as { reviewStage: string }).reviewStage, 'review');
      assert.equal(review[0]!.request_budget_used, 0);
    } finally { await worker.stop(); }
  });

  for (const invalid of ['empty', 'missing', 'duplicate', 'unknown'] as const) {
    test(`attribute ${invalid} IDs reject the whole checkpoint and saved publication without partial writes`, async () => {
      const job = await missingJob();
      const batch = job.batches[0]!;
      const repository = new AiRepository(database);
      const claim = { workerId: 'attribute-completeness', attempt: 1n, token: 'complete-claim' };
      await database.updateTable('ai_job_batches').set({
        status: 'running', claimed_by: claim.workerId, attempts: claim.attempt, claim_token: claim.token,
        lease_until: new Date(Date.now() + 60_000),
      }).where('id', '=', batch.id).execute();
      await repository.prepareBatch(batch.id);
      assert.equal(await repository.reserveBatchRequest(batch.id, claim), 'reserved');
      const request = await repository.getTagExtractionBatchInputs(batch.id);
      assert.equal(request.inputs.length, 2);
      const decisions = request.inputs.map(input => ({ productId: input.productId, tags: [], rejectedTags: [],
        reviewed: true, complete: true, reviewDecisions: [] }));
      const items = invalid === 'empty' ? [] : invalid === 'missing' ? decisions.slice(0, 1)
        : invalid === 'duplicate' ? [decisions[0]!, decisions[0]!]
        : [decisions[0]!, { ...decisions[1]!, productId: 999999999n }];
      const batchBefore = await database.selectFrom('ai_job_batches').selectAll().where('id', '=', batch.id).executeTakeFirstOrThrow();
      const membersBefore = await database.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', job.id).orderBy('product_id').execute();
      const productsBefore = await database.selectFrom('products').selectAll().where('id', 'in', membersBefore.map(member => member.product_id)).orderBy('id').execute();
      const cacheBefore = await database.selectFrom('catalog_cache_versions').selectAll().execute();
      await assert.rejects(repository.checkpointTagExtractionBatchDecision(job.id, batch.id, items, {}, claim, 'generate'), /does not match/);
      assert.deepEqual(await database.selectFrom('ai_job_batches').selectAll().where('id', '=', batch.id).executeTakeFirstOrThrow(), batchBefore);
      assert.equal(batchBefore.confirmed_requests, 0);
      await seedAttributePublication(database, batch.id, items);
      const saved = await database.selectFrom('ai_job_batches').selectAll().where('id', '=', batch.id).executeTakeFirstOrThrow();
      await assert.rejects(repository.publishTagExtractionBatch(batch.id, claim), /does not match/);
      await database.transaction().execute(tx => finalizeAiJob(tx, job.id));
      assert.deepEqual(await database.selectFrom('ai_job_batches').selectAll().where('job_id', '=', job.id).execute(), [saved]);
      assert.deepEqual(await database.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', job.id).orderBy('product_id').execute(), membersBefore);
      assert.deepEqual(await database.selectFrom('products').selectAll().where('id', 'in', membersBefore.map(member => member.product_id)).orderBy('id').execute(), productsBefore);
      assert.deepEqual(await database.selectFrom('catalog_cache_versions').selectAll().execute(), cacheBefore);
      assert.equal((await database.selectFrom('ai_jobs').select('status').where('id', '=', job.id).executeTakeFirstOrThrow()).status, 'queued');
      await repository.cancelJob(job.id);
    });
  }
});
