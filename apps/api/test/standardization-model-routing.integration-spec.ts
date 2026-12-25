import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { recordManualDecisions } from '../src/standardization/decision-history.js';
import { parseStandardizationProtocolResponse } from '../src/ai/ai.schemas.js';
import { finalizeAiJob } from '../src/ai/standardization-finalizer.js';
import { pipelineVersionSnapshot } from '../src/ai/pipeline-versions.js';
import { createMembershipFeatureJob } from '../src/ai/tag-extraction-jobs.js';
import { saveStandardizationThroughReview, seedUsableOffers } from './standardization-review-fixture.js';

let db: Kysely<DatabaseSchema>, admin: Pool;
const schema = `model_routing_${randomUUID().replaceAll('-', '')}`;
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL).hostname));
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`,
  }) }) });
  assert.ifError((await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest()).error);
});
after(async () => {
  await db?.destroy();
  if (admin) { await admin.query(`drop schema "${schema}" cascade`); await admin.end(); }
});

async function fixture(names: string[]) {
  const identity = { family: 'openai', product: 'chatgpt', tier: 'plus' };
  let target = await db.selectFrom('standard_products').selectAll()
    .where('standard_key', '=', buildCanonicalStandardKey(identity)).executeTakeFirst();
  target ??= await db.insertInto('standard_products').values({
    name: 'ChatGPT Plus', canonical_family: identity.family, canonical_product: identity.product, canonical_tier: identity.tier,
    standard_key: buildCanonicalStandardKey(identity), catalog_definition: 'ChatGPT Plus subscription accounts.',
    verification_state: 'verified',
  }).returningAll().executeTakeFirstOrThrow();
  const shop = await db.insertInto('shops').values({ name: 'Model routing', platform: 'test', url: `https://${randomUUID()}.invalid` })
    .returning('id').executeTakeFirstOrThrow();
  const products = await db.insertInto('products').values(names.map((name, i) => ({
    shop_id: shop.id, external_id: String(i), name, source_name: name, spec: '', source_description: '', source_data: jsonb({}),
    normalized_key: String(i), url: 'https://test.invalid/product', content_version: 1n,
    content_fingerprint: productContentFingerprint({ name, spec: '', sourceData: {} }),
  }))).returningAll().execute();
  await seedUsableOffers(db, products.map(p => p.id));
  return { target, products, repo: new AiRepository(db) };
}

test('exact names and merchant declarations all enter model generation without publishing', async () => {
  const f = await fixture(['ChatGPT Plus', 'ChatGPT Plus', 'Claude Pro', 'Gemini Ultra 20x',
    'ChatGPT Plus 成品号｜质保订阅30天', '【官方充值】Codex 1000额度 非Api',
    '微软Outlook邮箱 老号 账密登录', 'Claude 接码 美国手机号']);
  const ids = f.products.map(p => p.id);
  const job = await f.repo.createJob({ model: 'mock', productIds: ids });
  assert.equal(job.classified, 0n);
  assert.equal(job.processed, 0n);
  assert.equal(job.status, 'queued');
  assert.ok(job.batches.length > 0);
  const inputs = await db.selectFrom('ai_job_inputs').selectAll().where('job_id', '=', job.id).execute();
  assert.equal(inputs.length, ids.length - 1, 'the existing complete-input deduplication remains');
  assert.ok(inputs.every(i => i.status === 'queued'));
  assert.deepEqual(await db.selectFrom('standard_product_members').selectAll().where('product_id', 'in', ids).execute(), []);
  assert.deepEqual(await db.selectFrom('ai_standardization_results').selectAll().where('job_id', '=', job.id).execute(), []);
});

test('a published manual identity supplies the same name without copying manual protection', async () => {
  const f = await fixture(['ChatGPT Plus 成品号【手工审核样例】', 'ChatGPT Plus 成品号【手工审核样例】']);
  await db.transaction().execute(async tx => {
    await recordManualDecisions(tx, [f.products[0]!.id], {
      action: 'assign', standardProductId: f.target.id, reason: 'Reviewed this product only',
    });
    await tx.insertInto('standard_product_members').values({
      product_id: f.products[0]!.id, standard_product_id: f.target.id, assignment_source: 'human', publication_state: 'published',
    }).execute();
  });
  const peer = f.products[1]!;
  const job = await f.repo.createJob({ model: 'mock', productIds: [peer.id] });
  assert.equal(job.classified, 1n);
  assert.deepEqual(job.batches, []);
  assert.deepEqual(await db.selectFrom('standard_product_members').select(['standard_product_id', 'assignment_source'])
    .where('product_id', '=', peer.id).execute(), [{ standard_product_id: f.target.id, assignment_source: 'ai' }]);
  assert.equal(await db.selectFrom('product_standardization_decisions').select('id').where('product_id', '=', peer.id).executeTakeFirst(), undefined);
});

test('a later job reuses the published identity without another model request or invented review', async () => {
  const f = await fixture(['ChatGPT Plus', 'ChatGPT Plus']);
  const product = f.products[0]!;
  const job = await f.repo.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  assert.equal(job.classified, 0n);
  const repeated = await f.repo.createJob({ model: 'mock', productIds: [product.id], jobType: 'incremental' });
  assert.equal(repeated.total, 0n, 'an active current execution is not registered twice');
  const batchId = job.batches[0]!.id;
  const claim = { workerId: 'model-routing-test', attempt: 1n, token: randomUUID() };
  await db.updateTable('ai_job_batches').set({
    status: 'running', attempts: claim.attempt, claimed_by: claim.workerId, claim_token: claim.token,
    lease_until: new Date(Date.now() + 60_000),
  }).where('id', '=', batchId).execute();
  await f.repo.prepareBatch(batchId);
  assert.equal(await f.repo.reserveBatchRequest(batchId, claim), 'reserved');
  const request = await f.repo.getBatchRequest(batchId);
  const decision = parseStandardizationProtocolResponse({ items: request.inputs.map(input => ({
    id: String(input.productId), standardProductId: String(f.target.id), nullReason: null,
    evidence: [{ path: 'name', quote: String((input.payload as Record<string, JsonValue>).name) }],
  })) }, request.inputs.map(input => ({ id: String(input.productId), candidateStandardProductIds: input.candidateStandardProductIds })));
  const reviewId = await saveStandardizationThroughReview(db, f.repo, { jobId: job.id, batchId, decision, claim });
  assert.notEqual(reviewId, batchId);
  assert.deepEqual(await db.selectFrom('standard_product_members').selectAll().where('product_id', '=', product.id).execute(), []);
  const reviewClaim = { ...claim, token: randomUUID() };
  await db.updateTable('ai_job_batches').set({
    status: 'running', attempts: reviewClaim.attempt, claimed_by: reviewClaim.workerId, claim_token: reviewClaim.token,
    lease_until: new Date(Date.now() + 60_000),
  }).where('id', '=', reviewId).execute();
  await f.repo.publishBatch(reviewId, reviewClaim);
  await db.transaction().execute(tx => finalizeAiJob(tx, job.id));
  const result = await db.selectFrom('ai_standardization_results').selectAll().where('job_id', '=', job.id).executeTakeFirstOrThrow();
  assert.equal(result.status, 'classified');
  assert.equal((result.decision as { review: { approved: boolean } }).review.approved, true);
  const peerJob = await f.repo.createJob({ model: 'mock', productIds: [f.products[1]!.id], jobType: 'incremental' });
  assert.equal(peerJob.classified, 1n);
  assert.equal(peerJob.processed, 1n);
  assert.equal(peerJob.status, 'succeeded');
  assert.deepEqual(peerJob.batches, []);
  const reused = await db.selectFrom('ai_standardization_results').selectAll().where('job_id', '=', peerJob.id).executeTakeFirstOrThrow();
  assert.equal(reused.standard_product_id, f.target.id);
  assert.equal(reused.batch_id, null);
  const audit = reused.decision as Record<string, JsonValue>;
  assert.equal(audit.review, undefined);
  assert.equal(audit.sourceProductId, String(product.id));
  assert.equal(audit.sourceDecisionVersion, String(job.id));
  assert.ok(await db.selectFrom('ai_jobs').select('id').where('parent_identity_job_id', '=', peerJob.id)
    .where('job_type', '=', 'membership_features').executeTakeFirst());
});

test('same-name reuse respects protected members and ignores disabled sources', async () => {
  const name = 'ChatGPT Plus 同名保护';
  const source = await fixture([name]);
  const peers = await fixture([name, name, name]);
  const [locked, isolated, fresh] = peers.products;
  await db.insertInto('standard_product_members').values({ product_id: source.products[0]!.id,
    standard_product_id: source.target.id, assignment_source: 'ai', publication_state: 'published' }).execute();
  await db.updateTable('products').set({ standardization_locked: true }).where('id', '=', locked!.id).execute();
  await db.transaction().execute(tx => recordManualDecisions(tx, [isolated!.id], {
    action: 'quarantine', standardProductId: null, reason: 'Preserve this manual decision',
  }));
  const job = await peers.repo.createJob({ model: 'mock', productIds: [locked!.id, isolated!.id] });
  const results = await db.selectFrom('ai_standardization_results').select('reason_code').where('job_id', '=', job.id).execute();
  assert.deepEqual(results.map(row => row.reason_code), ['manual_decision_preserved', 'manual_decision_preserved']);
  await db.updateTable('shops').set({ enabled: false }).where('id', '=', source.products[0]!.shop_id).execute();
  const next = await peers.repo.createJob({ model: 'mock', productIds: [fresh!.id] });
  assert.equal(next.classified, 0n);
  assert.equal(next.batches.length, 1);
});

test('membership declarations remain on the model path', async () => {
  const f = await fixture(['ChatGPT Plus，卖家提供账号，质保订阅30天', 'ChatGPT Plus，质保7天',
    'ChatGPT Plus，卖家提供账号，质保订阅30天，三人共用同一登录']);
  const ids = f.products.map(p => p.id);
  await db.insertInto('standard_product_members').values(ids.map(product_id => ({
    product_id, standard_product_id: f.target.id, assignment_source: 'ai', publication_state: 'published',
  }))).execute();
  const job = await db.transaction().execute(tx => createMembershipFeatureJob(tx, { model: 'mock', productIds: ids }));
  assert.equal(job.classified, 0n);
  assert.ok((await db.selectFrom('ai_job_batches').select('id').where('job_id', '=', job.id).execute()).length > 0);
  assert.ok((await db.selectFrom('products').select('membership_features').where('id', 'in', ids).execute()).every(p => p.membership_features === null));
});

test('the unpublished rule experiment leaves no migration or routing compatibility contract', async () => {
  const migrations = await migrationProvider.getMigrations();
  for (const name of ['070_assistant_recovery_budget_20261130', '071_legacy_membership_source_20261203']) {
    assert.equal(Object.hasOwn(migrations, name), true, `supported migration missing: ${name}`);
  }
  for (const name of [
    '071_membership_rule_proof_20261201',
    '072_identity_rule_fingerprint_20261201',
    '073_reviewed_title_lookup_20261202',
    '074_retire_membership_rules_20261202',
  ]) assert.equal(Object.hasOwn(migrations, name), false, `withdrawn experiment migration restored: ${name}`);
  const versions = pipelineVersionSnapshot('mock') as Record<string, JsonValue>;
  for (const key of ['identityRules', 'membershipRules', 'membershipRouting']) assert.equal(Object.hasOwn(versions, key), false);
});
