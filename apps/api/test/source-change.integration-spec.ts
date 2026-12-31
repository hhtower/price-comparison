import { seedEvidence } from './standardization-review-fixture.js';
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
import { readSourceChangeReusedProducts } from '../src/standardization/decision-history.js';
import { previewTagJob, previewMembershipFeatureJob } from '../src/ai/tag-extraction-jobs.js';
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
    protocol: 'catalog-json-v1', url: `https://${randomUUID()}.invalid`, enabled: true }).returningAll().executeTakeFirstOrThrow();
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
    const job = await seedEvidence(db, [id], 'classified');
    await db.insertInto('product_identity_results').values({
      created_at: new Date(), current_assignment_preserved: false,
      job_id: job.id, input_id: id, product_id: id,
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

for (const assignment of ['human','ai'] as const) test(`reused ${assignment} identities support attribute previews`, async () => {
  const f = await fixture(assignment);
  await refresh(f, 'update');
  assert.equal((await previewMembershipFeatureJob(db, { productIds: [f.id], model: 'mock' })).counts.eligible, 1);
  assert.equal((await previewTagJob(db, { productIds: [f.id], model: 'mock' })).counts.eligible, 1);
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
  await db.updateTable('product_identity_results').set({ fingerprint: 'stale' }).where('product_id', '=', f.id).execute();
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
