import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { createMembershipFeatureJob, previewTagJob, previewMembershipFeatureJob, previewProductTextReviewJob } from '../src/ai/tag-extraction-jobs.js';
import { parseStandardizationProtocolResponse } from '../src/ai/ai.schemas.js';
import { saveStandardizationThroughReview } from './standardization-review-fixture.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { StandardizationRepository } from '../src/standardization/standardization.repository.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { readRetryPool } from '../src/ai/ai-retry-pool.js';
import { readAiTaskQueue } from '../src/ai/ai-task-queue.js';
import { scheduleAttributeJobs } from '../src/ai/standardization-finalizer.js';

let db: Kysely<DatabaseSchema>, admin: Pool, schema: string, repository: AiRepository;
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL required');
  schema = `ai_offer_${randomUUID().replaceAll('-', '')}`;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`, max: 4,
  }) }) });
  const migrated = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
  if (migrated.error) throw migrated.error;
  repository = new AiRepository(db);
});
after(async () => {
  await db?.destroy();
  if (schema) await admin?.query(`drop schema "${schema}" cascade`);
  await admin?.end();
});

async function seed() {
  const shop = await db.insertInto('shops').values({ platform: 'test', name: 'Inventory test', enabled: true,
    url: `https://${randomUUID()}.invalid` }).returning('id').executeTakeFirstOrThrow();
  const product = await db.insertInto('products').values({
    shop_id: shop.id, external_id: randomUUID(), name: 'ChatGPT Plus', source_name: 'ChatGPT Plus',
    source_description: 'Monthly subscription', source_data: jsonb({ evidence: 'Monthly subscription' }),
    spec: '', source_category: '', normalized_key: randomUUID(), url: 'https://example.invalid/item',
    content_version: 1n, content_fingerprint: productContentFingerprint({ name: 'ChatGPT Plus',
      description: 'Monthly subscription', spec: '', sourceData: { evidence: 'Monthly subscription' } }),
  }).returningAll().executeTakeFirstOrThrow();
  return product;
}
async function quote(productId: bigint, stock: boolean, capturedAt = new Date(), stale = false) {
  return db.insertInto('offers').values({ product_id: productId, price: '10', currency: 'CNY',
    idempotency_key: randomUUID(), stock_available: stock, is_stale: stale, captured_at: capturedAt })
    .returning('id').executeTakeFirstOrThrow();
}
async function catalog() {
  const existing = await db.selectFrom('standard_products').select('id')
    .where('canonical_family', '=', 'openai').where('canonical_product', '=', 'chatgpt').where('canonical_tier', '=', 'plus')
    .executeTakeFirst();
  if (existing) return existing;
  return db.insertInto('standard_products').values({ name: 'ChatGPT Plus', canonical_family: 'openai',
    canonical_product: 'chatgpt', canonical_tier: 'plus', verification_state: 'verified',
    catalog_definition: 'ChatGPT Plus subscriptions. Other tiers are excluded.' }).returning('id').executeTakeFirstOrThrow();
}
async function reserve(job: { id: bigint; batches: readonly { id: bigint }[] }) {
  const id = job.batches[0]!.id;
  await repository.prepareBatch(id);
  await db.updateTable('ai_jobs').set({ status: 'running' }).where('id', '=', job.id).execute();
  await db.updateTable('ai_job_batches').set({ status: 'running', claimed_by: 'test', attempts: 1n,
    claim_token: 'test-claim', lease_until: new Date(Date.now() + 60_000) }).where('id', '=', id).execute();
  return { id, claim: { workerId: 'test', attempt: 1n, token: 'test-claim' } };
}

test('order warnings exclude existing products from requests, new jobs and backfill', async () => {
  const product = await seed();
  await catalog();
  const job = await repository.createJob({ model: 'mock', productIds: [product.id] });
  const request = await reserve(job);
  await db.updateTable('products').set({ source_description: '不要下单' }).where('id', '=', product.id).execute();
  assert.equal(await repository.reserveBatchRequest(request.id, request.claim), 'skipped');
  assert.equal(Number((await repository.createJob({ model: 'mock', productIds: [product.id] })).total), 0);
  assert.equal((await repository.backfillMissingResults({ model: 'mock' })).productIds.includes(String(product.id)), false);
});

test('identity creation includes missing, sold-out and stale latest quotes', async () => {
  const missing = await seed(), sold = await seed(), stale = await seed(), available = await seed();
  await quote(sold.id, true, new Date(Date.now() - 10_000));
  await quote(sold.id, false);
  await quote(stale.id, true, new Date(), true);
  await quote(available.id, true);
  const job = await repository.createJob({ model: 'mock', productIds: [missing.id, sold.id, stale.id, available.id] });
  assert.equal(Number(job.total), 4);
  const members = await db.selectFrom('ai_job_input_members').select('product_id').where('job_id', '=', job.id).orderBy('product_id').execute();
  assert.deepEqual(members.map(member => member.product_id), [missing.id, sold.id, stale.id, available.id]);
});

test('conflicting quote snapshots do not change identity eligibility', async () => {
  const product = await seed(), at = new Date();
  await quote(product.id, true, at);
  await quote(product.id, false, at);
  const job = await repository.createJob({ model: 'mock', productIds: [product.id] });
  assert.equal(Number(job.total), 1);
  assert.equal(job.batches.length, 1);
});

test('missing quotes do not hide backfill candidates or queued task counts', async () => {
  const product = await seed();
  assert.ok((await repository.backfillMissingResults({ model: 'mock' })).productIds.includes(String(product.id)));
  const job = await repository.createJob({ model: 'mock', productIds: [product.id] });
  const queue = await readAiTaskQueue(db, { jobType: 'identity', scopeShopId: product.shop_id, limit: 20 });
  assert.equal(queue.summary.pendingProducts, 1);
  assert.equal(queue.items.find(item => item.id === String(job.id))?.remaining, 1);
});

test('historical quote skips can be processed with unchanged evidence and no quote', async () => {
  const product = await seed();
  await quote(product.id, true);
  const old = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  await db.updateTable('ai_jobs').set({ status: 'succeeded' }).where('id', '=', old.id).execute();
  await db.updateTable('ai_job_batches').set({ status: 'succeeded', step: 'done' }).where('job_id', '=', old.id).execute();
  await db.updateTable('ai_standardization_executions').set({ status: 'completed' }).where('job_id', '=', old.id).execute();
  await db.updateTable('ai_job_input_members').set({ status: 'unclassified', reason_code: 'offer_unavailable' }).where('job_id', '=', old.id).execute();
  await db.insertInto('ai_standardization_results').values({
    job_id: old.id, product_id: product.id, input_id: product.id, content_version: product.content_version,
    fingerprint: product.content_fingerprint, status: 'unclassified', reason_code: 'offer_unavailable',
    reason: 'Historical quote gate skipped the request', tags: jsonb([]), evidence: jsonb([]), decision: jsonb({}),
  }).execute();
  await db.deleteFrom('offers').where('product_id', '=', product.id).execute();
  const adminRepository = new AdminRepository(db);
  const readSummary = async () => (await adminRepository.listProducts({ pending: true, shopId: product.shop_id, page: 1, limit: 20 }))
    .items.find(item => item.id === product.id)?.processing_summary;
  assert.equal((await readSummary())?.reasonCode, 'not_processed');
  assert.ok((await repository.backfillMissingResults({ model: 'mock' })).productIds.includes(String(product.id)));
  const next = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  assert.equal(Number(next.total), 1);
  assert.equal((await readSummary())?.reasonCode, 'in_progress');
  assert.equal((await db.selectFrom('ai_standardization_results').select('reason_code')
    .where('job_id', '=', old.id).executeTakeFirstOrThrow()).reason_code, 'offer_unavailable');
});

test('retryable failures remain visible and retryable after quotes disappear', async () => {
  const product = await seed();
  await quote(product.id, true);
  const job = await repository.createJob({ model: 'mock', productIds: [product.id] });
  await db.updateTable('ai_jobs').set({ status: 'succeeded' }).where('id', '=', job.id).execute();
  await db.updateTable('ai_job_batches').set({ status: 'succeeded', step: 'done' }).where('job_id', '=', job.id).execute();
  await db.updateTable('ai_job_input_members').set({ status: 'unclassified', reason_code: 'provider_error' }).where('job_id', '=', job.id).execute();
  await db.insertInto('ai_standardization_results').values({
    job_id: job.id, product_id: product.id, input_id: product.id, content_version: product.content_version,
    fingerprint: product.content_fingerprint, status: 'unclassified', reason_code: 'provider_error',
    reason: 'Provider failed', tags: jsonb([]), evidence: jsonb([]), decision: jsonb({}),
  }).execute();
  await db.deleteFrom('offers').where('product_id', '=', product.id).execute();
  const adminRepository = new AdminRepository(db);
  const pending = await adminRepository.listProducts({ pending: true, shopId: product.shop_id, page: 1, limit: 20 });
  assert.equal(pending.items[0]?.processing_summary?.reasonCode, 'provider_error');
  assert.ok((await readRetryPool(db, { limit: 100 })).items.some(item => item.productId === String(product.id)));
  const retry = await repository.retryPool({ model: 'mock', requestId: randomUUID(), productIds: [product.id] });
  assert.equal(Number(retry.total), 1);
});

test('a newer historical quote skip does not hide an older uncertain request', async () => {
  const product = await seed();
  const jobs = [];
  for (const reasonCode of ['request_outcome_unknown', 'offer_unavailable']) {
    const job = await repository.createJob({ model: 'mock', productIds: [product.id] });
    jobs.push(job);
    await db.updateTable('ai_jobs').set({ status: 'succeeded' }).where('id', '=', job.id).execute();
    await db.updateTable('ai_job_batches').set({ status: 'succeeded', step: 'done' }).where('job_id', '=', job.id).execute();
    await db.updateTable('ai_job_input_members').set({ status: 'unclassified', reason_code: reasonCode }).where('job_id', '=', job.id).execute();
    await db.insertInto('ai_standardization_results').values({
      job_id: job.id, product_id: product.id, input_id: product.id, content_version: product.content_version,
      fingerprint: product.content_fingerprint, status: 'unclassified', reason_code: reasonCode,
      reason: reasonCode, tags: jsonb([]), evidence: jsonb([]), decision: jsonb({}),
    }).execute();
  }
  const adminRepository = new AdminRepository(db);
  const pending = await adminRepository.listProducts({ pending: true, shopId: product.shop_id, page: 1, limit: 20,
    processingReason: 'request_outcome_unknown' });
  assert.equal(pending.items.length, 1);
  assert.equal(pending.items[0]?.processing_summary?.reasonCode, 'request_outcome_unknown');
  assert.ok(!(await repository.backfillMissingResults({ model: 'mock' })).productIds.includes(String(product.id)));
  assert.equal((await readRetryPool(db, { limit: 100 })).items.find(item => item.productId === String(product.id))?.sourceJobId,
    String(jobs[0]!.id));
  const global = (await repository.listGlobalResults({ limit: 100 })).items.find(item => item.productId === String(product.id));
  assert.equal(global?.reasonCode, 'request_outcome_unknown');
  assert.equal(global?.sourceJobId, String(jobs[0]!.id));
  assert.equal(global?.processingDisposition, 'retry_available');
});

test('a newer historical quote skip does not suppress an older executable identity task', async () => {
  const product = await seed();
  const active = await repository.createJob({ model: 'mock', productIds: [product.id] });
  await db.updateTable('ai_jobs').set({ status: 'paused' }).where('id', '=', active.id).execute();
  const skipped = await repository.createJob({ model: 'mock', productIds: [product.id] });
  await db.updateTable('ai_jobs').set({ status: 'succeeded' }).where('id', '=', skipped.id).execute();
  await db.updateTable('ai_job_batches').set({ status: 'succeeded', step: 'done' }).where('job_id', '=', skipped.id).execute();
  await db.updateTable('ai_job_input_members').set({ status: 'unclassified', reason_code: 'offer_unavailable' })
    .where('job_id', '=', skipped.id).execute();
  const queue = await readAiTaskQueue(db, { jobType: 'identity', scopeShopId: product.shop_id, limit: 20 });
  assert.equal(queue.items.find(item => item.id === String(active.id))?.remaining, 1);
  assert.equal(queue.summary.pendingProducts, 1);
});

test('deleted products and disabled shops are excluded and locks still prevent automatic backfill', async () => {
  const deleted = await seed(), locked = await seed(), disabled = await seed();
  await db.updateTable('products').set({ deleted_at: new Date() }).where('id', '=', deleted.id).execute();
  await db.updateTable('products').set({ standardization_locked: true }).where('id', '=', locked.id).execute();
  await db.updateTable('shops').set({ enabled: false }).where('id', '=', disabled.shop_id).execute();
  const job = await repository.createJob({ model: 'mock', productIds: [deleted.id, disabled.id] });
  assert.equal(Number(job.total), 0);
  assert.ok(!(await repository.backfillMissingResults({ model: 'mock' })).productIds.includes(String(locked.id)));
});

for (const state of ['completed', 'active', 'unknown'] as const) {
  test(`incremental registration handles ${state} identity work after an unrelated tag version changes`, async () => {
    const product = await seed();
    await quote(product.id, true);
    const old = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
    await db.updateTable('ai_jobs').set({
      pipeline_versions: jsonb({ ...(old.pipeline_versions as Record<string, string>), tagPrompt: 'old-tags' }),
      ...(state === 'active' ? {} : { status: 'succeeded' as const }),
    }).where('id', '=', old.id).execute();
    if (state !== 'active') {
      await db.updateTable('ai_standardization_executions').set({ status: 'completed' }).where('job_id', '=', old.id).execute();
      await db.updateTable('ai_job_input_members').set({ status: 'unclassified',
        reason_code: state === 'unknown' ? 'request_outcome_unknown' : 'insufficient_source',
      }).where('job_id', '=', old.id).execute();
    }
    const next = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
    assert.equal(Number(next.total), 0);
    const execution = await db.selectFrom('ai_standardization_executions').select('job_id')
      .where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(execution.job_id, old.id);
  });
}

for (const unknown of [false, true]) test(`unmaterialized ${unknown ? 'unknown' : 'unresolved'} identity requests survive protocol upgrades and cancellation`, async () => {
  const product = await seed();
  await quote(product.id, true);
  const old = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  await db.updateTable('ai_job_batches').set({ request_budget_used: 1, unknown_requests: unknown ? 1 : 0 })
    .where('id', '=', old.batches[0]!.id).execute();
  await db.updateTable('ai_job_input_members').set({ status: 'processing' }).where('job_id', '=', old.id).execute();
  await db.updateTable('ai_jobs').set({
    pipeline_versions: jsonb({ ...(old.pipeline_versions as Record<string, string>), reviewWorkflow: 'old-workflow' }),
  }).where('id', '=', old.id).execute();
  for (const cancel of [false, true]) {
    if (cancel) await repository.cancelJob(old.id);
    const next = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
    assert.equal(Number(next.total), 0, 'an unmaterialized charge cannot authorize a new automatic request');
    assert.equal((await repository.backfillMissingResults({ model: 'mock' })).productIds.includes(String(product.id)), false);
    const visible = (await repository.listGlobalResults({ limit: 100 })).items.find(item => item.productId === String(product.id));
    assert.equal(visible?.reasonCode, 'request_outcome_unknown');
    assert.equal(visible?.sourceJobId, String(old.id));
    assert.equal((await readRetryPool(db, { limit: 100 })).items.find(item => item.productId === String(product.id))?.sourceJobId, String(old.id));
  }
  const explicit = await repository.retryPool({ model: 'mock', requestId: randomUUID(), productIds: [product.id] });
  const member = await db.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', explicit.id).executeTakeFirstOrThrow();
  await db.insertInto('ai_standardization_results').values({
    job_id: explicit.id, product_id: product.id, input_id: member.input_id, content_version: member.content_version,
    fingerprint: member.fingerprint, status: 'unclassified', reason_code: 'insufficient_source', reason: 'Reviewed unknown product',
    tags: jsonb([]), evidence: jsonb([]), decision: jsonb({}),
  }).execute();
  await db.updateTable('ai_jobs').set({ status: 'succeeded' }).where('id', '=', explicit.id).execute();
  assert.equal((await repository.listGlobalResults({ limit: 100 })).items.find(item => item.productId === String(product.id))?.sourceJobId, String(explicit.id));
  assert.equal((await readRetryPool(db, { limit: 100 })).items.some(item => item.productId === String(product.id)), false);
});

test('a current identity stream with a live lease is not presented as a lost request', async () => {
  const product = await seed();
  await quote(product.id, true);
  const job = await repository.createJob({ model: 'mock', productIds: [product.id] });
  await db.updateTable('ai_jobs').set({ status: 'running' }).where('id', '=', job.id).execute();
  await db.updateTable('ai_job_input_members').set({ status: 'processing' }).where('job_id', '=', job.id).execute();
  await db.updateTable('ai_job_batches').set({
    status: 'running', lease_until: new Date(Date.now() + 60_000), request_budget_used: 1,
  }).where('id', '=', job.batches[0]!.id).execute();
  const current = () => repository.listGlobalResults({ limit: 100 });
  assert.notEqual((await current()).items.find(item => item.productId === String(product.id))?.reasonCode, 'request_outcome_unknown');
  await db.updateTable('ai_job_batches').set({ lease_until: new Date(0) }).where('id', '=', job.batches[0]!.id).execute();
  assert.equal((await current()).items.find(item => item.productId === String(product.id))?.reasonCode, 'request_outcome_unknown');
  await db.updateTable('products').set({ content_version: 2n }).where('id', '=', product.id).execute();
  assert.equal((await current()).items.find(item => item.productId === String(product.id))?.reasonCode, 'source_changed');
});

test('pending product summary stays not_processed regardless of stock', async () => {
  const product = await seed();
  await quote(product.id, false);
  const adminRepository = new AdminRepository(db);
  const waiting = await adminRepository.listProducts({ pending: true, shopId: product.shop_id, page: 1, limit: 20 });
  assert.equal(waiting.items.find(item => item.id === product.id)?.processing_summary?.reasonCode, 'not_processed');
  await quote(product.id, true, new Date(Date.now() + 1000));
  const available = await adminRepository.listProducts({ pending: true, shopId: product.shop_id, page: 1, limit: 20 });
  assert.equal(available.items.find(item => item.id === product.id)?.processing_summary?.reasonCode, 'not_processed');
});

test('sellout after queue does not cancel requests or allow duplicate registration on restock', async () => {
  const product = await seed();
  await catalog();
  await quote(product.id, true, new Date(Date.now() - 10_000));
  const job = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  const request = await reserve(job);
  await quote(product.id, false);
  assert.equal(await repository.reserveBatchRequest(request.id, request.claim), 'reserved');
  const batch = await db.selectFrom('ai_job_batches').select(['request_budget_used', 'status']).where('id', '=', request.id).executeTakeFirstOrThrow();
  assert.equal(batch.request_budget_used, 1);
  assert.equal(batch.status, 'running');
  const member = await db.selectFrom('ai_job_input_members').select('reason_code').where('job_id', '=', job.id).executeTakeFirstOrThrow();
  assert.notEqual(member.reason_code, 'offer_unavailable');
  await quote(product.id, true, new Date(Date.now() + 1000));
  const resumed = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  assert.equal(Number(resumed.total), 0);
  const execution = await db.selectFrom('ai_standardization_executions').select('job_id').where('product_id', '=', product.id).executeTakeFirstOrThrow();
  assert.equal(execution.job_id, job.id);
});

test('sellout cannot erase an unresolved provider request and enable an automatic resend', async () => {
  const product = await seed();
  await quote(product.id, true, new Date(Date.now() - 10_000));
  const job = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  const request = await reserve(job);
  await db.updateTable('ai_job_batches').set({ request_budget_used: 1 }).where('id', '=', request.id).execute();
  await quote(product.id, false);
  await assert.rejects(repository.reserveBatchRequest(request.id, request.claim), /request_outcome_unknown/);
  await quote(product.id, true, new Date(Date.now() + 1000));
  const resumed = await repository.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  assert.equal(Number(resumed.total), 0);
});

test('a sold-out member of a shared identity input is published with its available peer', async () => {
  const available = await seed(), sold = await seed();
  await catalog();
  await quote(available.id, true);
  await quote(sold.id, true, new Date(Date.now() - 10_000));
  const job = await repository.createJob({ model: 'mock', productIds: [available.id, sold.id], jobType: 'incremental' });
  assert.equal(job.inputs.length, 1, 'same evidence shares one input');
  const request = await reserve(job);
  await quote(sold.id, false);
  assert.equal(await repository.reserveBatchRequest(request.id, request.claim), 'reserved');
  const source = await repository.getBatchRequest(request.id);
  const input = source.inputs[0]!;
  const decision = parseStandardizationProtocolResponse({ items: [{
    id: String(input.productId), standardProductId: input.candidateStandardProductIds[0], nullReason: null,
    evidence: [{ path: 'name', quote: 'ChatGPT Plus' }],
  }] }, [{ id: String(input.productId), candidateStandardProductIds: input.candidateStandardProductIds }]);
  const reviewId = await saveStandardizationThroughReview(db, repository, {
    jobId: job.id, batchId: request.id, decision, claim: request.claim,
  });
  await db.updateTable('ai_job_batches').set({ status: 'running', claimed_by: request.claim.workerId,
    attempts: request.claim.attempt, claim_token: request.claim.token, lease_until: new Date(Date.now() + 60_000) })
    .where('id', '=', reviewId).execute();
  await repository.publishBatch(reviewId, request.claim);
  const assignments = await db.selectFrom('standard_product_members').select('product_id')
    .where('product_id', 'in', [available.id, sold.id]).orderBy('product_id').execute();
  assert.deepEqual(assignments.map(row => row.product_id), [available.id, sold.id]);
  assert.equal((await db.selectFrom('ai_standardization_results').select('status')
    .where('job_id', '=', job.id).where('product_id', '=', sold.id).executeTakeFirstOrThrow()).status, 'classified');
  const attributes = await db.selectFrom('ai_job_input_members as m').innerJoin('ai_jobs as j', 'j.id', 'm.job_id')
    .select('m.product_id').where('j.parent_identity_job_id', '=', job.id).where('j.job_type', '=', 'membership_features')
    .orderBy('m.product_id').execute();
  assert.deepEqual(attributes.map(row => row.product_id), [available.id, sold.id]);
});

test('a sold-out member of a shared attribute input proceeds with its peer', async () => {
  const available = await seed(), sold = await seed(), standard = await catalog();
  for (const product of [available, sold]) {
    await quote(product.id, true, new Date(Date.now() - 10_000));
    await db.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id,
      publication_state: 'published', assignment_source: 'ai' }).execute();
  }
  const job = await db.transaction().execute(tx => createMembershipFeatureJob(tx, {
    model: 'mock', productIds: [available.id, sold.id],
  }));
  const inputs = await db.selectFrom('ai_job_inputs').select('input_id').where('job_id', '=', job.id).execute();
  assert.equal(inputs.length, 1);
  const batches = await db.selectFrom('ai_job_batches').select('id').where('job_id', '=', job.id).execute();
  const request = await reserve({ id: job.id, batches });
  await quote(sold.id, false);
  assert.equal(await repository.reserveBatchRequest(request.id, request.claim), 'reserved');
  const pending = await db.selectFrom('ai_job_input_members').select(['reason_code', 'output'])
    .where('job_id', '=', job.id).where('product_id', '=', sold.id).executeTakeFirstOrThrow();
  assert.equal(pending.reason_code, null);
  assert.equal(pending.output, null);
  const queue = await readAiTaskQueue(db, { jobType: 'membership_features', scopeShopId: sold.shop_id, limit: 20 });
  assert.equal(queue.summary.pendingProducts, 1);
});

test('historical quote-skipped attributes can be scheduled again without replacing history', async () => {
  const product = await seed(), standard = await catalog();
  await quote(product.id, true);
  const identity = await repository.createJob({ model: 'mock', productIds: [product.id] });
  await db.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id,
    publication_state: 'published', assignment_source: 'ai' }).execute();
  const old = await db.transaction().execute(tx => createMembershipFeatureJob(tx, {
    model: 'mock', productIds: [product.id], parentIdentityJobId: identity.id,
  }));
  await db.updateTable('ai_jobs').set({ status: 'succeeded' }).where('id', '=', old.id).execute();
  await db.updateTable('ai_job_batches').set({ status: 'succeeded', step: 'done' }).where('job_id', '=', old.id).execute();
  await db.updateTable('ai_job_input_members').set({ status: 'classified', reason_code: 'offer_unavailable',
    output: jsonb({ outcome: 'skipped', reasonCode: 'offer_unavailable' }) }).where('job_id', '=', old.id).execute();
  await db.deleteFrom('offers').where('product_id', '=', product.id).execute();
  await db.transaction().execute(tx => scheduleAttributeJobs(tx, identity.id, 'mock', [product.id]));
  const jobs = await db.selectFrom('ai_jobs').select(['id', 'status']).where('parent_identity_job_id', '=', identity.id)
    .where('job_type', '=', 'membership_features').orderBy('id').execute();
  assert.deepEqual(jobs.map(job => job.status), ['succeeded', 'queued']);
  assert.equal((await db.selectFrom('ai_job_input_members').select('reason_code')
    .where('job_id', '=', old.id).executeTakeFirstOrThrow()).reason_code, 'offer_unavailable');
  await db.transaction().execute(tx => scheduleAttributeJobs(tx, identity.id, 'mock', [product.id]));
  assert.equal((await db.selectFrom('ai_jobs').select('id').where('parent_identity_job_id', '=', identity.id)
    .where('job_type', '=', 'membership_features').execute()).length, 2);
});

test('historical quote-skipped attributes cannot hide an older uncertain request from automatic scheduling', async () => {
  const product = await seed(), standard = await catalog();
  const identity = await repository.createJob({ model: 'mock', productIds: [product.id] });
  await db.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id,
    publication_state: 'published', assignment_source: 'ai' }).execute();
  for (const reasonCode of ['request_outcome_unknown', 'offer_unavailable']) {
    const job = await db.transaction().execute(tx => createMembershipFeatureJob(tx, {
      model: 'mock', productIds: [product.id],
    }));
    await db.updateTable('ai_jobs').set({ status: 'succeeded' }).where('id', '=', job.id).execute();
    await db.updateTable('ai_job_batches').set({ status: 'succeeded', step: 'done' }).where('job_id', '=', job.id).execute();
    await db.updateTable('ai_job_input_members').set({ status: 'classified', reason_code: reasonCode,
      output: jsonb({ outcome: reasonCode === 'offer_unavailable' ? 'skipped' : 'failed', reasonCode }) })
      .where('job_id', '=', job.id).execute();
  }
  await assert.rejects(db.transaction().execute(tx => createMembershipFeatureJob(tx, {
    model: 'mock', productIds: [product.id], parentIdentityJobId: identity.id,
  })), { code: 'AI_TAG_SCOPE_EMPTY' });
  const queue = await readAiTaskQueue(db, { jobType: 'membership_features', scopeShopId: product.shop_id, status: 'attention', limit: 20 });
  assert.equal(queue.summary.currentReasons?.request_outcome_unknown, 1);
});

test('shop disablement after enqueue still prevents sending a request', async () => {
  const product = await seed();
  await quote(product.id, true);
  const job = await repository.createJob({ model: 'mock', productIds: [product.id] });
  const request = await reserve(job);
  await db.updateTable('shops').set({ enabled: false }).where('id', '=', product.shop_id).execute();
  assert.equal(await repository.reserveBatchRequest(request.id, request.claim), 'skipped');
  assert.equal((await db.selectFrom('ai_job_batches').select('request_budget_used')
    .where('id', '=', request.id).executeTakeFirstOrThrow()).request_budget_used, 0);
});

test('attribute previews include sold-out published products with valid source evidence', async () => {
  const product = await seed(), standard = await catalog();
  await quote(product.id, false);
  await db.insertInto('standard_product_members').values({ standard_product_id: standard.id, product_id: product.id,
    publication_state: 'published', assignment_source: 'ai' }).execute();
  await db.updateTable('products').set({ source_data: jsonb({ evidence: 'Monthly subscription',
    ratingText: { unitId: 'test', name: 'ChatGPT Plus', description: 'Monthly subscription', hash: 'a'.repeat(64) } }) })
    .where('id', '=', product.id).execute();
  for (const preview of [previewTagJob, previewMembershipFeatureJob, previewProductTextReviewJob]) {
    const result = await preview(db, { model: 'mock', productIds: [product.id] });
    assert.equal(result.counts.eligible, 1);
    assert.equal(result.counts.requestBatches, 1);
  }
});

test('outbox claims and consumption proceed without any quote', async t => {
  const previousModel = process.env.AI_MODEL;
  process.env.AI_MODEL = 'mock';
  t.after(() => {
    if (previousModel === undefined) delete process.env.AI_MODEL;
    else process.env.AI_MODEL = previousModel;
  });
  const product = await seed();
  const event = await db.insertInto('product_change_events').values({ product_id: product.id, shop_id: product.shop_id,
    content_version: product.content_version, fingerprint: product.content_fingerprint, event_type: 'created', payload: jsonb({}) })
    .returning('id').executeTakeFirstOrThrow();
  const outbox = await db.insertInto('standardization_outbox').values({ product_id: product.id, event_id: event.id,
    fingerprint: product.content_fingerprint, status: 'queued' }).returning('id').executeTakeFirstOrThrow();
  const queue = await readAiTaskQueue(db, { jobType: 'identity', scopeShopId: product.shop_id, limit: 20 });
  assert.equal(queue.summary.pendingEvents, 1);
  const worker = new StandardizationRepository(db, repository);
  const claims = await worker.claimOutbox('stock-worker');
  assert.ok(claims.some(claim => claim.id === outbox.id));
  assert.equal((await db.selectFrom('standardization_outbox').select('attempts').where('id', '=', outbox.id).executeTakeFirstOrThrow()).attempts, 1n);
  const job = await worker.createIncrementalJob({ outbox: claims, workerId: 'stock-worker', priority: 50 });
  assert.ok(job);
  assert.equal((await db.selectFrom('ai_jobs').select('total').where('id', '=', job.id).executeTakeFirstOrThrow()).total, 1n);
});

test('stock-only replenishment preserves evidence and remains a quote-only update', async () => {
  const product = await seed();
  await quote(product.id, false);
  const changes = await db.transaction().execute(tx => new ProductsRepository(db).upsertFetchedProducts(tx, [{
    shopId: product.shop_id, externalId: product.external_id, name: product.name,
    sourceName: product.source_name, description: product.source_description, spec: '', sourceCategory: '',
    sourceData: { evidence: 'Monthly subscription' }, normalizedKey: product.normalized_key, url: product.url,
    price: '10', stockAvailable: true,
  }]));
  assert.deepEqual(changes.changedProducts, []);
  assert.deepEqual(changes.quoteOnlyProducts, [product.id]);
  const current = await db.selectFrom('products').select(['content_version', 'content_fingerprint']).where('id', '=', product.id).executeTakeFirstOrThrow();
  assert.equal(current.content_version, product.content_version);
  assert.equal(current.content_fingerprint, product.content_fingerprint);
});

test('actual restoration without quotes keeps a published identity and schedules only missing attribute work', async t => {
  const previousModel = process.env.AI_MODEL;
  process.env.AI_MODEL = 'mock';
  t.after(() => {
    if (previousModel === undefined) delete process.env.AI_MODEL;
    else process.env.AI_MODEL = previousModel;
  });
  const product = await seed(), standard = await catalog();
  await db.insertInto('standard_product_members').values({ standard_product_id: standard.id, product_id: product.id,
    publication_state: 'published', assignment_source: 'ai' }).execute();
  const worker = new StandardizationRepository(db, repository);
  const restore = async () => {
    const event = await db.insertInto('product_change_events').values({ product_id: product.id, shop_id: product.shop_id,
      content_version: product.content_version, fingerprint: product.content_fingerprint, event_type: 'restored', payload: jsonb({}) })
      .returning('id').executeTakeFirstOrThrow();
    const claim = await db.insertInto('standardization_outbox').values({ product_id: product.id, event_id: event.id,
      fingerprint: product.content_fingerprint, status: 'running', claimed_by: 'restore', attempts: 1n,
      claim_token: randomUUID(), lease_until: new Date(Date.now() + 60_000) }).returningAll().executeTakeFirstOrThrow();
    return worker.createIncrementalJob({ outbox: [claim], workerId: 'restore', priority: 50 });
  };
  const first = await restore();
  assert.ok(first);
  assert.equal(Number((await db.selectFrom('ai_jobs').select('total').where('id', '=', first.id).executeTakeFirstOrThrow()).total), 0);
  const before = await db.selectFrom('ai_job_input_members as m').innerJoin('ai_jobs as j', 'j.id', 'm.job_id')
    .select('j.id').where('m.product_id', '=', product.id).where('j.job_type', 'in', ['membership_features', 'tag_extraction', 'text_review']).execute();
  assert.ok(before.length > 0);
  await restore();
  const afterJobs = await db.selectFrom('ai_job_input_members as m').innerJoin('ai_jobs as j', 'j.id', 'm.job_id')
    .select('j.id').where('m.product_id', '=', product.id).where('j.job_type', 'in', ['membership_features', 'tag_extraction', 'text_review']).execute();
  assert.equal(afterJobs.length, before.length);
  assert.equal((await db.selectFrom('standard_product_members').select('standard_product_id').where('product_id', '=', product.id).executeTakeFirstOrThrow()).standard_product_id, standard.id);
});
