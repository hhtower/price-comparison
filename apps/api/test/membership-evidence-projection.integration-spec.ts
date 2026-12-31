import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { AdminController } from '../src/admin/admin.controller.js';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { queueAttributes } from '../src/ai/tag-extraction-jobs.js';
import { connectTaskRedis, RedisTaskQueue } from '../src/ai/redis-task-queue.js';
import { restoreAttributes } from '../src/ai/redis-attributes.js';
import { seedEvidence } from './standardization-review-fixture.js';
import { encodeMembershipFeatureInput } from '../src/ai/membership-feature-request.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { buildMembershipFeatures, currentMembershipKind, readCurrentMembershipFeatures } from '../src/standardization/membership-classification.js';
import { seedUsableOffers } from './standardization-review-fixture.js';
import { withMembershipSource } from './membership-fixture.js';

let db: Kysely<DatabaseSchema>, admin: Pool, standardId: bigint;
const schema = `membership_projection_${randomUUID().replaceAll('-', '')}`;

before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Dedicated TEST_DATABASE_URL required');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL).hostname));
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`,
  }) }) });
  const migration = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
  if (migration.error) throw migration.error;
  const identity = { family: 'openai', product: 'chatgpt', tier: 'plus' };
  const standard = await db.insertInto('standard_products').values({
    name: 'ChatGPT Plus', canonical_family: identity.family, canonical_product: identity.product, canonical_tier: identity.tier,
    standard_key: buildCanonicalStandardKey(identity), verification_state: 'verified',
  }).returning('id').executeTakeFirstOrThrow();
  standardId = standard.id;
});

after(async () => {
  await db?.destroy();
  if (admin) {
    await admin.query(`drop schema "${schema}" cascade`);
    await admin.end();
  }
});

async function seedProduct(field: 'description' | 'source_name', sourceData: JsonValue = {}) {
  const evidence = '卖家提供账号，质保订阅３０天。\n';
  const name = 'ChatGPT Plus';
  const sourceName = field === 'source_name' ? `${name} ${evidence}` : name;
  const description = field === 'description' ? evidence : '';
  const shop = await db.insertInto('shops').values({
    name: 'Projection fixture', platform: 'test', url: `https://projection.invalid/${randomUUID()}`,
  }).returning('id').executeTakeFirstOrThrow();
  const product = await db.insertInto('products').values({
    shop_id: shop.id, external_id: randomUUID(), name, source_name: sourceName, source_description: description, spec: '',
    source_data: jsonb(sourceData),
    normalized_key: randomUUID(), url: 'https://projection.invalid/product', content_version: 1n,
    content_fingerprint: productContentFingerprint({ name: sourceName, description, sourceData }),
  }).returningAll().executeTakeFirstOrThrow();
  await seedUsableOffers(db, [product.id]);
  await db.insertInto('standard_product_members').values({
    product_id: product.id, standard_product_id: standardId, assignment_source: 'ai', publication_state: 'published',
  }).execute();
  return product;
}

async function plannedMembers(productIds: bigint[]) {
  const redis = await connectTaskRedis();
  const prefix = 'test:' + crypto.randomUUID() + ':';
  try {
    const queue = new RedisTaskQueue(redis, prefix);
    const ids = await queueAttributes(db, queue, { model: 'mock', productIds }, 'membership_features');
    const tasks = await Promise.all(ids.map(async id => {
      const task = restoreAttributes(JSON.parse((await redis.hget(prefix + 'task:' + id, 'payload'))!));
      assert.deepEqual(task.results, []);
      return task;
    }));
    return tasks.flatMap(task => task.members);
  } finally {
    const keys = await redis.keys(prefix + '*');
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
  }
}

async function fixture(field: 'description' | 'source_name') {
  const product = await seedProduct(field);
  const job = await seedEvidence(db, [product.id], 'classified', 'membership_features');
  const features = buildMembershipFeatures([], await withMembershipSource(db, product), [], 'account');
  await db.updateTable('products').set({ membership_features: jsonb(features as unknown as JsonValue) })
    .where('id', '=', product.id).execute();
  const current = await db.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
  return { product: current, job, features };
}

async function assertProjection(id: bigint) {
  const live = await db.selectFrom('products as p').innerJoin('shops as s', 's.id', 'p.shop_id')
    .select(currentMembershipKind('p', 's').as('kind')).where('p.id', '=', id).executeTakeFirstOrThrow();
  assert.equal(live.kind, 'account');
  const materialized = await db.selectFrom('catalog_membership_kinds').select('kind')
    .where('product_id', '=', id).executeTakeFirstOrThrow();
  assert.equal(materialized.kind, live.kind);
}

for (const field of ['description', 'source_name'] as const) {
  test(`model inputs retain ${field} evidence without credentials or a rule decision`, async () => {
    const product = await seedProduct(field, {
      password: 'do-not-freeze-password', access_token: 'do-not-freeze-token',
      nested: { cookie: 'do-not-freeze-cookie', jobId: 'operational', notes: '不踢人' },
      entries: [{ api_key: 'do-not-freeze-key', text: '封号不保' }],
    });
    const [member] = await plannedMembers([product.id]);
    assert.ok(member);
    const payload = member.payload as Record<string, JsonValue>;
    assert.equal(payload.id, String(product.id));
    assert.equal(payload.name, product.source_name!.normalize('NFKC').trim());
    assert.equal(payload.spec, product.spec);
    assert.equal(payload.description, undefined);
    const sourceData = payload.sourceData as Record<string, JsonValue>;
    assert.deepEqual(sourceData.nested, { jobId: 'operational', notes: '不踢人' });
    assert.deepEqual(sourceData.entries, [{ text: '封号不保' }]);
    if (field === 'description') assert.equal(sourceData.evidence, '卖家提供账号,质保订阅30天。');
    assert.ok(!JSON.stringify(payload).includes('do-not-freeze'));
    const transport = encodeMembershipFeatureInput({ ...payload, id: String(product.id), name: String(payload.name) });
    assert.ok(!JSON.stringify(transport).includes('operational'));
    const shop = await db.selectFrom('shops').selectAll().where('id', '=', product.shop_id).executeTakeFirstOrThrow();
    assert.deepEqual(payload.shopSource, { url: shop.url, protocol: shop.protocol, platform: shop.platform });
    assert.equal(member.product_id, product.id);
    assert.equal(member.fingerprint, product.content_fingerprint);
    assert.equal((await db.selectFrom('products').select('membership_features').where('id', '=', product.id).executeTakeFirstOrThrow()).membership_features, null);
  });

  test(`display edit preserves the ${field}-backed reviewed classification, revision and catalog projection`, async () => {
    const f = await fixture(field);
    await assertProjection(f.product.id);
    const audit = await db.selectFrom('product_ai_context').selectAll().where('job_id', '=', f.job.id).execute();
    if (field === 'description') {
      await new ProductsRepository(db).replaceTags(f.product.id, [{ name: 'supported_client', value: 'codex' }]);
    } else {
      const edit = await new AdminRepository(db).bindTags([f.product.id], 'supported_client', 'codex');
      assert.deepEqual(edit.conflicts, []);
      assert.deepEqual(edit.success, [String(f.product.id)]);
    }
    const current = await db.selectFrom('products').selectAll().where('id', '=', f.product.id).executeTakeFirstOrThrow();
    assert.equal(current.standardization_revision, f.product.standardization_revision + 1n);
    assert.equal(current.content_version, f.product.content_version);
    assert.equal(current.content_fingerprint, f.product.content_fingerprint);
    assert.deepEqual(current.membership_features, { ...f.features, revision: String(current.standardization_revision) });
    assert.equal(readCurrentMembershipFeatures(current.membership_features, await withMembershipSource(db, current))?.decision.kind, 'account');
    await assertProjection(current.id);
    assert.deepEqual(await db.selectFrom('product_ai_context').selectAll().where('job_id', '=', f.job.id).execute(), audit);
    assert.deepEqual(await db.selectFrom('product_standardization_decisions').select('id').where('product_id', '=', current.id).execute(), []);
  });

  test(`admin product and tag lists retain ${field}-backed classification in both pagination modes`, async () => {
    const f = await fixture(field);
    await db.insertInto('product_tags').values({ product_id: f.product.id, name: 'supported_client', value: jsonb('codex') }).execute();
    const controller = new AdminController(new AdminRepository(db));
    for (const page of [undefined, 1]) {
      const products = await controller.listProducts({ shopId: String(f.product.shop_id), limit: 100, page });
      const product = products.items.find(item => item.id === String(f.product.id));
      assert.ok(product?.isAiMembership);
      assert.deepEqual(product.membershipFeatures, f.features);
      const tags = await controller.listTagProducts({ name: 'supported_client', value: 'codex', limit: 100, page });
      assert.deepEqual(tags.items.find(item => item.id === String(f.product.id))?.membershipFeatures, f.features);
    }
  });
}

test('literal-key source evidence is retained while all members await model review', async () => {
  const product = await seedProduct('description', { 'warranty.text': '质保订阅30天' });
  const valid = await seedProduct('description');
  const members = await plannedMembers([product.id, valid.id]);
  const member = members.find(row => row.product_id === product.id)!;
  const payload = member.payload as Record<string, JsonValue>;
  assert.equal(payload.description, undefined, 'AI members keep the original extraction projection');
  assert.equal((payload.sourceData as Record<string, JsonValue>).evidence, '卖家提供账号,质保订阅30天。');
  assert.equal((payload.sourceData as Record<string, JsonValue>)['warranty.text'], '质保订阅30天');
  assert.deepEqual(members.map(row => String(row.product_id)).sort(), [String(product.id), String(valid.id)].sort());
  assert.equal((await db.selectFrom('products').select('membership_features').where('id', '=', valid.id).executeTakeFirstOrThrow()).membership_features, null);
  assert.deepEqual(await db.selectFrom('catalog_membership_kinds').select('kind').where('product_id', '=', product.id).execute(), []);
  assert.equal((await db.selectFrom('products').select('membership_features').where('id', '=', product.id).executeTakeFirstOrThrow()).membership_features, null);
});
