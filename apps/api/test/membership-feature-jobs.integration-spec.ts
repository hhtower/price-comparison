import { withMembershipSource } from './membership-fixture.js';
import assert from 'node:assert/strict';
import { seedUsableOffers } from './standardization-review-fixture.js';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { buildMembershipFeatures } from '../src/standardization/membership-classification.js';
import { previewMembershipFeatureJob, previewTagJob, queueAttributes } from '../src/ai/tag-extraction-jobs.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { connectTaskRedis, RedisTaskQueue } from '../src/ai/redis-task-queue.js';
import { restoreAttributes } from '../src/ai/redis-attributes.js';
import type { TestContext } from 'node:test';
import { MEMBERSHIP_FEATURE_MAX_ITEMS } from '../src/ai/membership-feature-request.js';

let db: Kysely<DatabaseSchema>, admin: Pool, schema: string;
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL required');
  schema = `membership_feature_jobs_${randomUUID().replaceAll('-', '')}`;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`,
  }) }) });
  const { error } = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
  if (error) throw error;
});
beforeEach(async () => {
  await db.updateTable('shops').set({ enabled: false }).execute();
});
after(async () => {
  await db?.destroy();
  if (schema) await admin.query(`drop schema "${schema}" cascade`);
  await admin?.end();
});

async function fixture(count = 1, distinct = false, published = true) {
  const shop = await db.insertInto('shops').values({
    name: 'raw source', platform: 'test', url: `https://test.invalid/${randomUUID()}`,
  }).returningAll().executeTakeFirstOrThrow();
  const products = [];
  for (let offset = 0; offset < count; offset += 500) {
    products.push(...await db.insertInto('products').values(
      Array.from({ length: Math.min(count - offset, 500) }, (_, index) => ({
        shop_id: shop.id, external_id: String(offset + index),
        name: distinct ? (offset + index === count - 1 ? 'Steam game gift code' : `ChatGPT Plus account ${offset + index}`) : 'ChatGPT Plus account',
        normalized_key: randomUUID(), url: 'https://test.invalid/product',
        content_version: 1n, content_fingerprint: distinct ? `source-${offset + index}` : 'same-source',
      })),
    ).returningAll().execute());
  }
  const ids = products.map(p => p.id);
  await seedUsableOffers(db, ids);
  const standardId = published ? await assign(ids) : null;
  return { shop, products, ids, standardId };
}
async function assign(ids: bigint[], publication: 'published' | 'provisional' = 'published', source = 'ai') {
  const standard = await db.insertInto('standard_products').values({
    name: 'legacy ChatGPT Plus', canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: 'plus',
    verification_state: 'verified',
  }).returning('id').executeTakeFirstOrThrow();
  await db.insertInto('standard_product_members').values(ids.map(id => ({
    product_id: id, standard_product_id: standard.id, publication_state: publication, assignment_source: source,
  }))).execute();
  return standard.id;
}

test('identical source text under Team and Plus freezes separate feature inputs', async () => {
  const f = await fixture(2);
  const team = await db.insertInto('standard_products').values({
    name: 'Team', canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: 'team',
    verification_state: 'verified',
  }).returning('id').executeTakeFirstOrThrow();
  await db.updateTable('standard_product_members').set({ standard_product_id: team.id }).where('product_id', '=', f.ids[1]!).execute();
  const preview = await previewMembershipFeatureJob(db, { productIds: f.ids, model: 'mock' });
  assert.equal(preview.counts.uniqueInputs, 2);
});

async function tasks(context: TestContext) {
  const redis = await connectTaskRedis();
  const prefix = 'test:' + randomUUID() + ':';
  context.after(async () => {
    try {
      const keys = await redis.keys(prefix + '*');
      if (keys.length) await redis.del(...keys);
    } finally { redis.disconnect(); }
  });
  const queue = new RedisTaskQueue(redis, prefix);
  const enqueue = (productIds: bigint[], kind: 'membership_features' | 'tag_extraction' = 'membership_features') =>
    queueAttributes(db, queue, { productIds, model: 'mock' }, kind);
  const load = async (id: bigint) => restoreAttributes(JSON.parse((await redis.hget(prefix + 'task:' + id, 'payload'))!));
  return { queue, enqueue, load };
}
test('generic half-price feature snapshots remain current outside the Plus display branch', async context => {
  const f = await fixture();
  await db.updateTable('standard_products').set({ canonical_family: 'xai', canonical_product: 'grok', canonical_tier: 'plus' })
    .where('id', '=', f.standardId!).execute();
  const snapshot = buildMembershipFeatures([], await withMembershipSource(db, f.products[0]!), [], 'top_up_half_price');
  await db.updateTable('products').set({ membership_features: jsonb(snapshot as unknown as JsonValue) }).where('id', '=', f.ids[0]!).execute();
  const { enqueue } = await tasks(context);
  assert.deepEqual(await enqueue(f.ids), []);
});

test('distinct feature batches are bounded; warranties are singleton and have independent owners', async context => {
  const { enqueue, load } = await tasks(context);
  const { ids } = await fixture(8, true);
  const batches = await enqueue(ids);
  const planned = await Promise.all(batches.map(load));
  assert.deepEqual(planned.flatMap(task => task.members.map(member => member.product_id)).sort(), [...ids].sort());
  assert.ok(planned.every(task => task.members.length <= MEMBERSHIP_FEATURE_MAX_ITEMS));
  assert.deepEqual(await enqueue(ids), []);
  const tags = await enqueue(ids, 'tag_extraction');
  assert.equal(tags.length, ids.length);
  for (const task of await Promise.all(tags.map(load))) {
    assert.equal(task.stage, 'warranty');
    assert.equal(task.members.length, 1);
  }
});

for (const protection of ['locked', 'deleted', 'disabled', 'provisional', 'human', 'quarantined']) {
  test(protection + ' products cannot schedule features or tags', async context => {
    const { ids, shop, standardId } = await fixture();
    if (protection === 'locked') await db.updateTable('products').set({ standardization_locked: true }).where('id', 'in', ids).execute();
    if (protection === 'deleted') await db.updateTable('products').set({ deleted_at: new Date() }).where('id', 'in', ids).execute();
    if (protection === 'disabled') await db.updateTable('shops').set({ enabled: false }).where('id', '=', shop.id).execute();
    if (protection === 'provisional') await db.updateTable('standard_product_members').set({ publication_state: 'provisional' }).where('product_id', 'in', ids).execute();
    if (protection === 'human') await db.updateTable('standard_product_members').set({ assignment_source: 'human' }).where('product_id', 'in', ids).execute();
    if (protection === 'quarantined') await db.updateTable('standard_products').set({ verification_state: 'quarantined' }).where('id', '=', standardId!).execute();
    const { enqueue } = await tasks(context);
    assert.deepEqual(await enqueue(ids), []);
    assert.deepEqual(await enqueue(ids, 'tag_extraction'), []);
  });
}

test('preview drift rejects a manual request before enqueueing any members', async context => {
  const { ids } = await fixture(2);
  const { queue } = await tasks(context);
  const input = { productIds: ids, model: 'mock', requestId: randomUUID() };
  const { previewDigest } = await previewMembershipFeatureJob(db, input);
  await db.updateTable('products').set({ content_version: 2n }).where('id', '=', ids[0]!).execute();
  await assert.rejects(queueAttributes(db, queue, { ...input, previewDigest }, 'membership_features'), { code: 'AI_TAG_PREVIEW_STALE' });
  assert.equal(await queue.outstanding(), 0);
});

test('shared model inputs publish only to unchanged members and retain no task payloads', async context => {
  const { ids } = await fixture(3);
  const { enqueue, load } = await tasks(context);
  const [id] = await enqueue(ids);
  const task = await load(id!);
  assert.equal(task.members.length, 3);
  assert.equal(new Set(task.members.map(row => row.input_id)).size, 1);
  const repository = new AiRepository(db);
  const signal = new AbortController().signal;
  const publish = () => repository.publishAttributes(task, signal, id!);
  await assert.rejects(publish(), /does not match batch inputs/);
  assert.deepEqual(await db.selectFrom('product_ai_context').selectAll().execute(), []);
  await db.updateTable('products').set({ standardization_locked: true }).where('id', '=', ids[2]!).execute();
  task.results = [{ productId: ids[0]!, tags: [], rejectedTags: [], membershipKind: 'account', membershipRefs: [0],
    reviewed: true, classificationReviewed: true, membershipReview: { classificationDecision: true, code: null, refs: [0] } }];
  await Promise.all([publish(), publish()]);
  const first = await repository.listTagJobResults({ jobId: id!, limit: 1 });
  assert.equal(first.items[0]?.productId, String(ids[0]));
  const second = await repository.listTagJobResults({ jobId: id!, limit: 1, cursor: first.nextCursor! });
  assert.equal(second.items[0]?.productId, String(ids[1]));
  assert.equal(second.nextCursor, null);
  const audit = await repository.tagProductAudit(id!, ids[0]!);
  assert.deepEqual(audit.output, { outcome: 'updated', reasonCode: null });
  assert.ok(!('batches' in audit));
  await assert.rejects(repository.tagProductAudit(id!, ids[2]!), { code: 'AI_TAG_RESULT_NOT_FOUND' });
  const rows = await db.selectFrom('products').select('membership_features').where('id', 'in', ids).orderBy('id').execute();
  assert.deepEqual(rows.map(row => !!row.membership_features), [true, true, false]);
});
for (const [family, product, tier] of [
  ['openai', 'chatgpt', 'free'], ['google', 'email', 'standard'], ['network', 'ip', 'standard'],
]) {
  test(`verified non-membership ${family}/${product}/${tier} is excluded without making preview counts missing`, async () => {
    const f = await fixture(2, false, false);
    const standard = await assign([f.ids[0]]);
    await assign([f.ids[1]]);
    await db.updateTable('standard_products').set({
      canonical_family: family, canonical_product: product, canonical_tier: tier,
    }).where('id', '=', standard).execute();
    const preview = await previewMembershipFeatureJob(db, { productIds: f.ids, model: 'mock' });
    assert.equal(preview.counts.selected, 2);
    assert.equal(preview.counts.missing, 0);
    assert.equal(preview.counts.protected, 1);
    assert.equal(preview.counts.eligible, 1);
    assert.equal((await previewTagJob(db, { productIds: [f.ids[0]], model: 'mock' })).counts.eligible, 1);
  });
}
