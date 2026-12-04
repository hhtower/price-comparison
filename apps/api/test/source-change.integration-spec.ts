import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { buildMembershipFeatures } from '../src/standardization/membership-classification.js';
import { StandardizationRepository } from '../src/standardization/standardization.repository.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { PIPELINE_VERSIONS, pipelineVersionSnapshot } from '../src/ai/pipeline-versions.js';
import { readSourceChangeReusedProducts } from '../src/standardization/decision-history.js';
import { createMembershipFeatureJob, createProductTextReviewJob, createTagJob, previewMembershipFeatureJob, previewTagJob } from '../src/ai/tag-extraction-jobs.js';
import { createAiWorker, createOpenAiModelCall } from '../src/ai/ai.worker.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { readAiTaskQueue } from '../src/ai/ai-task-queue.js';
import { seedAttributePublication } from './attribute-publication-fixture.js';
import { captureRatingText } from '../src/platforms/source-evidence.js';

let db: Kysely<DatabaseSchema>, admin: Pool, schema: string;
beforeEach(async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'An isolated TEST_DATABASE_URL is required');
  schema = `source_change_${randomUUID().replaceAll('-', '')}`;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema ${schema}`);
  process.env.PG_SCHEMA = schema;
  process.env.AI_MODEL = 'mock';
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`,
  }) }) });
  await migrateToLatest(db);
});
afterEach(async () => {
  await db?.destroy();
  if (admin && schema) await admin.query(`drop schema ${schema} cascade`);
  await admin?.end();
  delete process.env.PG_SCHEMA;
});

async function fixture(assignment: 'human' | 'ai' = 'human', textReview = false) {
  const shop = await db.insertInto('shops').values({ name: 'Source change', platform: 'test',
    protocol: 'public-products-v1', url: `https://${randomUUID()}.invalid`, enabled: true }).returningAll().executeTakeFirstOrThrow();
  const repository = new ProductsRepository(db);
  const input = { shopId: shop.id, externalId: randomUUID(), name: 'ChatGPT Plus 账号',
    spec: '订阅: 1个月', normalizedKey: randomUUID(), url: shop.url,
    sourceData: { content: '交付ChatGPT Plus账号密码。', warranty_info: '质保期限: 7天',
      ...(textReview ? { ratingText: captureRatingText('fixture', 'ChatGPT Plus 账号', '交付ChatGPT Plus账号密码。') } : {}) } };
  const id = [...(await repository.upsertBatch([input])).values()][0]!;
  const identity = { family: 'openai', product: 'chatgpt', tier: 'plus' };
  const standard = await db.selectFrom('standard_products').selectAll().where('standard_key', '=', buildCanonicalStandardKey(identity)).executeTakeFirst()
    ?? await db.insertInto('standard_products').values({ name: 'ChatGPT Plus', canonical_family: 'openai',
      canonical_product: 'chatgpt', canonical_tier: 'plus', standard_key: buildCanonicalStandardKey(identity),
      verification_state: 'verified' }).returningAll().executeTakeFirstOrThrow();
  if (assignment === 'human') await repository.assignStandardProduct(id, standard.id);
  else await db.insertInto('standard_product_members').values({ product_id: id, standard_product_id: standard.id,
    publication_state: 'published', assignment_source: 'ai' }).execute();
  const product = (await repository.findById(id))!;
  if (assignment === 'ai') {
    const job = await db.insertInto('ai_jobs').values({ model: 'mock', job_type: 'incremental', total: 1n,
      status: 'succeeded', phase: 'completed', prompt_version: PIPELINE_VERSIONS.prompt,
      rule_version: PIPELINE_VERSIONS.standardizationPolicy, pipeline_versions: jsonb(pipelineVersionSnapshot('mock')) }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('ai_job_inputs').values({ job_id: job.id, input_id: id, fingerprint: product.content_fingerprint,
      content_version: product.content_version, payload: jsonb({}), input_bytes: 100n, estimated_tokens: 30n }).execute();
    await db.insertInto('ai_job_input_members').values({ job_id: job.id, input_id: id, product_id: id,
      fingerprint: product.content_fingerprint, content_version: product.content_version,
      standardization_revision: product.standardization_revision, status: 'classified', payload: jsonb({}) }).execute();
    await db.insertInto('ai_standardization_results').values({ job_id: job.id, input_id: id, product_id: id,
      fingerprint: product.content_fingerprint, content_version: product.content_version, standard_product_id: standard.id,
      status: 'classified', decision: jsonb({}), tags: jsonb([]), evidence: jsonb([]), reason: 'Fixture reviewed',
      reason_code: null, published_at: new Date() }).execute();
  }
  await db.updateTable('products').set({
    membership_features: jsonb(buildMembershipFeatures([], { ...product,
      shop_url: shop.url, shop_protocol: shop.protocol, shop_platform: shop.platform }, [], 'account') as unknown as JsonValue),
    text_review: jsonb({ old: true }),
  }).where('id', '=', id).execute();
  await db.insertInto('product_tags').values({ product_id: id, name: 'warranty', value: jsonb('7d') }).execute();
  await db.insertInto('offers').values({ product_id: id, price: '10', currency: 'CNY', stock_available: true,
    is_stale: false, captured_at: new Date(), idempotency_key: randomUUID() }).execute();
  await db.updateTable('standardization_outbox').set({ status: 'succeeded' }).where('product_id', '=', id).execute();
  return { id, repository, input, product, shop, standard };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const nextSource = { content: '交付ChatGPT Plus账号密码。', warranty_info: '质保期限: 14天' };
async function refresh(f: Fixture, path: 'update' | 'batch' | 'snapshot') {
  const sourceData = { ...f.input.sourceData, ...nextSource };
  if (path === 'update') await f.repository.update(f.id, { sourceData });
  else if (path === 'batch') await f.repository.upsertBatch([{ ...f.input, sourceData }]);
  else await db.transaction().execute(tx => f.repository.upsertFetchedProducts(tx, [{ ...f.input, sourceData }]));
}
async function membership(id: bigint) {
  return db.selectFrom('standard_product_members').selectAll().where('product_id', '=', id).executeTakeFirst();
}
async function audit(id: bigint) {
  return db.selectFrom('product_change_events').selectAll().where('product_id', '=', id)
    .where(sql<boolean>`payload ? 'sourceChangeReuse'`).orderBy('id', 'desc').executeTakeFirst();
}

for (const path of ['update', 'batch', 'snapshot'] as const) test(`${path} retains proven identity, advances versions, audits and invalidates attributes`, async () => {
  const f = await fixture(), priorMembership = await membership(f.id);
  await refresh(f, path);
  const current = (await f.repository.findById(f.id))!;
  assert.deepEqual(await membership(f.id), priorMembership);
  assert.equal(current.content_version, f.product.content_version + 1n);
  assert.equal(current.standardization_revision, f.product.standardization_revision + 1n);
  assert.equal(current.membership_features, null);
  assert.equal(current.text_review, null);
  assert.deepEqual(await f.repository.listTags(f.id), []);
  const record = (await audit(f.id))!;
  assert.equal(record.content_version, current.content_version);
  const proof = (record.payload as { sourceChangeReuse: Record<string, unknown> }).sourceChangeReuse;
  assert.equal(proof.previousFingerprint, f.product.content_fingerprint);
  assert.equal(proof.standardProductId, String(f.standard.id));
  assert.ok(proof.manualDecisionId);
  assert.equal((await db.selectFrom('product_standardization_decisions').select('id').where('product_id', '=', f.id).execute()).length, 1);
});

for (const assignment of ['ai', 'human'] as const) test(`outbox routes a reused ${assignment} identity directly to existing attribute workers`, async () => {
  const f = await fixture(assignment);
  await db.updateTable('standardization_outbox').set({ status: 'succeeded' }).execute();
  await refresh(f, 'update');
  const repository = new StandardizationRepository(db, new AiRepository(db));
  const claims = await repository.claimOutbox('source-change-test');
  const job = await repository.createIncrementalJob({ workerId: 'source-change-test', outbox: claims, priority: 50 });
  assert.ok(job);
  const identityInputs = await db.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', job.id).execute();
  assert.deepEqual(identityInputs, []);
  const children = await db.selectFrom('ai_jobs').select(['id', 'job_type']).where('parent_identity_job_id', '=', job.id).execute();
  assert.ok(children.some(child => child.job_type === 'membership_features'));
});

test('later attribute refresh links back to the audited manual decision without inventing a new review', async () => {
  const f = await fixture();
  await refresh(f, 'update');
  const current = (await f.repository.findById(f.id))!;
  await db.updateTable('products').set({ membership_features: jsonb(buildMembershipFeatures([], { ...current,
    shop_url: f.shop.url, shop_protocol: f.shop.protocol, shop_platform: f.shop.platform }, [], 'account') as unknown as JsonValue) }).where('id', '=', f.id).execute();
  const firstAudit = (await audit(f.id))!;
  await f.repository.update(f.id, { sourceData: { ...nextSource, warranty_info: '质保期限: 21天' } });
  assert.ok(await membership(f.id));
  const secondAudit = (await audit(f.id))!;
  assert.equal((secondAudit.payload as { sourceChangeReuse: { previousReuseEventId: string } }).sourceChangeReuse.previousReuseEventId, String(firstAudit.id));
});

for (const kind of ['membership_features', 'tag_extraction', 'text_review'] as const) test(`audited human reuse survives ${kind} previews, queue counts, streaming and publication`, async () => {
  const f = await fixture('human', kind === 'text_review');
  await refresh(f, 'update');
  const priorMembership = await membership(f.id);
  const priorManual = await db.selectFrom('product_standardization_decisions').selectAll().where('product_id', '=', f.id).execute();
  assert.equal((await previewMembershipFeatureJob(db, { productIds: [f.id], model: 'mock' })).counts.eligible, 1);
  assert.equal((await previewTagJob(db, { productIds: [f.id], model: 'mock' })).counts.eligible, 1);
  assert.equal((await readAiTaskQueue(db, { jobType: kind, status: 'all', scopeShopId: f.shop.id })).summary.pendingProducts, 1);
  const create = kind === 'membership_features' ? createMembershipFeatureJob : kind === 'tag_extraction' ? createTagJob : createProductTextReviewJob;
  const job = await db.transaction().execute(tx => create(tx, { productIds: [f.id], model: 'mock' }));
  const repository = new AiRepository(db);
  const jobs = new JobsRepository(db);
  let settled = Promise.withResolvers<void>(), sends = 0;
  const call = createOpenAiModelCall(repository, { AI_BASE_URL: 'https://mock.invalid/v1', AI_API_KEY: 'mock', AI_MODEL: 'mock' },
    async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.stream, true);
      sends++;
      const content = JSON.stringify(kind === 'tag_extraction' && sends === 1
        ? { subscription_warranty: 14, subscription_warranty_t: 'day', usage_warranty: null, usage_warranty_t: null }
        : { items: [kind === 'membership_features' ? sends === 1
          ? { id: '1', membershipKind: 'account', refs: [0] }
          : { id: '1', classificationDecision: true, code: null, refs: [0] }
          : kind === 'tag_extraction' ? sends === 2 ? { id: String(f.id), tags: [] }
            : { id: String(f.id), accepted: [], complete: true, feedback: '' }
          : { id: String(f.id), textReview: {
            answers: { L1: true, L2: false, L3: false, R1: false, R2: false, R3: false, A1: false, A2: false },
            consistency: { C1: false, C2: false, C3: false, C4: false, C5: false, C6: false },
          } }] });
      return new Response([content.slice(0, 12), content.slice(12)].map((part, index) =>
        `data: ${JSON.stringify({ choices: [{ delta: { content: part }, ...(index ? { finish_reason: 'stop' } : {}) }] })}\n\n`
      ).join('') + 'data: [DONE]\n\n');
    });
  const worker = createAiWorker({
    claimNext: jobs.claimNext.bind(jobs),
    heartbeat: jobs.heartbeat.bind(jobs), complete: jobs.complete.bind(jobs),
    fail: jobs.fail.bind(jobs), requeue: jobs.requeue.bind(jobs), onSettled: () => settled.resolve(),
  }, { repository, modelCall: call, workerId: 'source-reuse', concurrency: 1 });
  try {
    const steps = kind === 'tag_extraction' ? 4 : kind === 'membership_features' ? 3 : 2;
    for (let step = 0; step < steps; step++) {
      settled = Promise.withResolvers<void>();
      assert.equal(await worker.runOnce(), 1);
      await settled.promise;
      if (step < steps - 1) {
        assert.equal((await f.repository.findById(f.id))!.membership_features, null);
        assert.equal((await f.repository.findById(f.id))!.text_review, null);
        assert.deepEqual(await f.repository.listTags(f.id), []);
      }
    }
    const current = (await f.repository.findById(f.id))!;
    if (kind === 'membership_features') assert.ok(current.membership_features);
    else if (kind === 'text_review') assert.ok(current.text_review);
    else assert.ok((await f.repository.listTags(f.id)).some(tag => tag.name === 'subscription_warranty' && tag.value === '质保 14 天'));
    assert.equal(sends, steps - 1);
    assert.deepEqual(await membership(f.id), priorMembership);
    assert.deepEqual(await db.selectFrom('product_standardization_decisions').selectAll().where('product_id', '=', f.id).execute(), priorManual);
    const member = await db.selectFrom('ai_job_input_members').select('output').where('job_id', '=', job.id).executeTakeFirstOrThrow();
    assert.equal((member.output as { outcome: string }).outcome, 'updated');
  } finally { await worker.stop(); }
});

for (const change of ['ordinary-human', 'locked', 'new-manual', 'parent', 'source', 'revision', 'quarantined'] as const) {
  test(`${change} cannot use human reuse permission when reserving attributes`, async () => {
    const f = await fixture();
    if (change === 'ordinary-human') {
      assert.equal((await previewMembershipFeatureJob(db, { productIds: [f.id], model: 'mock' })).counts.eligible, 0);
      assert.equal((await previewTagJob(db, { productIds: [f.id], model: 'mock' })).counts.eligible, 0);
      return;
    }
    await refresh(f, 'update');
    const repo = new AiRepository(db);
    const job = await db.transaction().execute(tx => createMembershipFeatureJob(tx, { productIds: [f.id], model: 'mock' }));
    const batch = await db.selectFrom('ai_job_batches').selectAll().where('job_id', '=', job.id).executeTakeFirstOrThrow();
    await repo.prepareBatch(batch.id);
    const claim = { workerId: 'reuse-boundary', attempt: 1n, token: 'reuse-claim' };
    await db.updateTable('ai_job_batches').set({ status: 'running', claimed_by: claim.workerId, attempts: claim.attempt,
      claim_token: claim.token, lease_until: new Date(Date.now() + 60_000) }).where('id', '=', batch.id).execute();
    if (change === 'locked') await db.updateTable('products').set({ standardization_locked: true }).where('id', '=', f.id).execute();
    if (change === 'new-manual') await f.repository.assignStandardProduct(f.id, f.standard.id);
    if (change === 'parent') await db.updateTable('standard_products').set({ catalog_definition: 'Changed' }).where('id', '=', f.standard.id).execute();
    if (change === 'source') await db.updateTable('shops').set({ url: 'https://changed.invalid' }).where('id', '=', f.shop.id).execute();
    if (change === 'revision') await db.updateTable('products').set({ standardization_revision: sql`standardization_revision + 1` }).where('id', '=', f.id).execute();
    if (change === 'quarantined') await db.updateTable('standard_product_members').set({ publication_state: 'quarantined' }).where('product_id', '=', f.id).execute();
    assert.equal(await repo.reserveBatchRequest(batch.id, claim), 'skipped');
    assert.equal((await db.selectFrom('ai_job_batches').select('request_budget_used').where('id', '=', batch.id).executeTakeFirstOrThrow()).request_budget_used, 0);
    await db.updateTable('standard_products').set({ catalog_definition: f.standard.catalog_definition }).where('id', '=', f.standard.id).execute();
  });
}

test('an audit invalidated after sending cannot authorize attribute publication', async () => {
  const f = await fixture();
  await refresh(f, 'update');
  const job = await db.transaction().execute(tx => createTagJob(tx, { productIds: [f.id], model: 'mock' }));
  const batch = await db.selectFrom('ai_job_batches').selectAll().where('job_id', '=', job.id).executeTakeFirstOrThrow();
  const repo = new AiRepository(db);
  await repo.prepareBatch(batch.id);
  const claim = { workerId: 'reuse-publication', attempt: 1n, token: 'publication-claim' };
  await db.updateTable('ai_job_batches').set({ status: 'running', claimed_by: claim.workerId, attempts: claim.attempt,
    claim_token: claim.token, lease_until: new Date(Date.now() + 60_000) }).where('id', '=', batch.id).execute();
  assert.equal(await repo.reserveBatchRequest(batch.id, claim), 'reserved');
  await seedAttributePublication(db, batch.id, [{ productId: f.id, tags: [], rejectedTags: [], reviewed: true, complete: true,
    reviewDecisions: [], warrantyLabels: { subscription_warranty: 14, subscription_warranty_t: 'day', usage_warranty: null, usage_warranty_t: null } }]);
  await db.updateTable('shops').set({ url: 'https://new-source.invalid' }).where('id', '=', f.shop.id).execute();
  await repo.publishTagExtractionBatch(batch.id, claim);
  assert.deepEqual(await f.repository.listTags(f.id), []);
  const member = await db.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', job.id).executeTakeFirstOrThrow();
  assert.equal((member.output as { outcome: string }).outcome, 'skipped');
});

test('an audit stops authorizing workers after the parent key or product revision changes', async () => {
  const f = await fixture();
  await refresh(f, 'update');
  assert.deepEqual(await db.transaction().execute(tx => readSourceChangeReusedProducts(tx, [f.id])), [f.id]);
  await db.updateTable('standard_products').set({ standard_key: `${f.standard.standard_key}:changed` }).where('id', '=', f.standard.id).execute();
  assert.deepEqual(await db.transaction().execute(tx => readSourceChangeReusedProducts(tx, [f.id])), []);
  await db.updateTable('standard_products').set({ standard_key: f.standard.standard_key }).where('id', '=', f.standard.id).execute();
  await db.updateTable('products').set({ standardization_revision: sql`standardization_revision + 1` }).where('id', '=', f.id).execute();
  assert.deepEqual(await db.transaction().execute(tx => readSourceChangeReusedProducts(tx, [f.id])), []);
});

test('a parent under concurrent maintenance is not reused or waited on in reverse lock order', async () => {
  const f = await fixture();
  let release!: () => void, locked!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { locked = resolve; });
  const maintenance = db.transaction().execute(async tx => {
    await tx.selectFrom('standard_products').select('id').where('id', '=', f.standard.id).forUpdate().execute();
    locked();
    await gate;
  });
  await ready;
  try {
    await refresh(f, 'update');
    assert.equal(await membership(f.id), undefined);
    assert.equal(await audit(f.id), undefined);
  } finally {
    release();
    await maintenance;
  }
});

test('a current AI result is required and a changed numeric formal tier cannot reuse the old decision', async () => {
  const f = await fixture('ai');
  await db.updateTable('ai_standardization_results').set({ fingerprint: 'stale' }).where('product_id', '=', f.id).execute();
  await refresh(f, 'update');
  assert.equal(await membership(f.id), undefined);
  const g = await fixture();
  await db.updateTable('standard_products').set({ catalog_definition: 'Official 20-account subscription package' }).where('id', '=', g.standard.id).execute();
  await refresh(g, 'update');
  assert.equal(await membership(g.id), undefined);
  await db.updateTable('standard_products').set({ catalog_definition: null }).where('id', '=', g.standard.id).execute();
});

for (const protection of ['locked', 'quarantined', 'parent_invalid', 'parent_definition', 'source_unknown', 'source_changed', 'old_review', 'uncited_conflict'] as const) {
  test(`${protection} prevents automatic identity reuse`, async () => {
    const f = await fixture();
    if (protection === 'locked') await db.updateTable('products').set({ standardization_locked: true }).where('id', '=', f.id).execute();
    if (protection === 'quarantined') await db.updateTable('standard_product_members').set({ publication_state: 'quarantined' }).where('product_id', '=', f.id).execute();
    if (protection === 'parent_invalid') await db.updateTable('standard_products').set({ verification_state: 'provisional' }).where('id', '=', f.standard.id).execute();
    if (protection === 'parent_definition') await db.updateTable('standard_products').set({ catalog_definition: '套餐以质保期限为正式条件' }).where('id', '=', f.standard.id).execute();
    if (protection === 'source_unknown') await db.updateTable('shops').set({ protocol: null }).where('id', '=', f.shop.id).execute();
    if (protection === 'source_changed') await db.updateTable('shops').set({ url: 'https://changed.invalid' }).where('id', '=', f.shop.id).execute();
    if (protection === 'old_review') await db.updateTable('products').set({ standardization_revision: f.product.standardization_revision + 1n }).where('id', '=', f.id).execute();
    if (protection === 'uncited_conflict') await f.repository.update(f.id, { sourceData: { ...nextSource, content: '实际只交付Free账号。' } });
    else await refresh(f, 'update');
    assert.equal(await membership(f.id), undefined);
    assert.equal(await audit(f.id), undefined);
    await db.updateTable('standard_products').set({ verification_state: 'verified', catalog_definition: null }).where('id', '=', f.standard.id).execute();
  });
}

test('transport refresh is a no-op for evidence, membership and attributes', async () => {
  const f = await fixture();
  await f.repository.upsertBatch([{ ...f.input, sourceData: { ...f.input.sourceData, price: 9, fetchedAt: 'later' } }]);
  const current = (await f.repository.findById(f.id))!;
  assert.equal(current.content_version, f.product.content_version);
  assert.ok(current.membership_features);
  assert.ok(await membership(f.id));
  assert.equal(await audit(f.id), undefined);
});

test('a competing identity update cannot inherit the earlier attribute proof', async () => {
  const f = await fixture();
  await Promise.all([refresh(f, 'update'), f.repository.update(f.id, { name: 'Claude Pro 账号' })]);
  assert.equal(await membership(f.id), undefined);
  assert.equal((await f.repository.findById(f.id))!.content_version, f.product.content_version + 2n);
});

test('audit failure rolls source, assignment and attribute invalidation back together', async () => {
  const f = await fixture();
  await sql`create function reject_source_reuse() returns trigger language plpgsql as $$
    begin if new.payload ? 'sourceChangeReuse' then raise exception 'reject reuse audit'; end if; return new; end $$`.execute(db);
  await sql`create trigger reject_source_reuse before insert on product_change_events for each row execute function reject_source_reuse()`.execute(db);
  try {
    await assert.rejects(refresh(f, 'update'), /reject reuse audit/u);
    assert.equal((await f.repository.findById(f.id))!.content_version, f.product.content_version);
    assert.ok(await membership(f.id));
    assert.equal((await f.repository.listTags(f.id)).length, 1);
  } finally {
    await sql`drop trigger reject_source_reuse on product_change_events`.execute(db);
    await sql`drop function reject_source_reuse()`.execute(db);
  }
});
