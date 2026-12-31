import { tagRows } from './tag-fixtures.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { type DatabaseSchema } from '../src/database/types.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { AiService } from '../src/ai/ai.service.js';
import { AiController } from '../src/ai/ai.controller.js';
import { AdminController } from '../src/admin/admin.controller.js';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { seedUsableOffers } from './standardization-review-fixture.js';

let db: Kysely<DatabaseSchema>, admin: Pool, repository: AiRepository, controller: AiController;
const schema = `membership_feature_admin_${randomUUID().replaceAll('-', '')}`;
const previous = { ...process.env };
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL);
  Object.assign(process.env, { PG_SCHEMA: schema, AI_STANDARDIZATION_ENABLED: 'true', AI_TAG_EXTRACTION_ENABLED: 'false',
    AI_BASE_URL: 'http://localhost:1234/v1', AI_API_KEY: 'test', AI_MODEL: 'local-feature-test' });
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`,
  }) }) });
  await migrateToLatest(db);
  repository = new AiRepository(db);
  controller = new AiController(new AiService(repository), repository);
});
after(async () => {
  await repository?.onModuleDestroy();
  await db?.destroy();
  if (admin) { await admin.query(`drop schema if exists "${schema}" cascade`); await admin.end(); }
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
});

async function product() {
  const shop = await db.insertInto('shops').values({ name: 'feature admin', platform: 'test', enabled: true,
    url: `https://${randomUUID()}.invalid` }).returning('id').executeTakeFirstOrThrow();
  const item = await db.insertInto('products').values({
    shop_id: shop.id, external_id: '1', name: 'ChatGPT Plus 账号 保订阅', spec: '',
    normalized_key: randomUUID(), content_fingerprint: randomUUID(), url: '',
  }).returning('id').executeTakeFirstOrThrow();
  await seedUsableOffers(db, [item.id]);
  const standard = await db.insertInto('standard_products').values({ name: 'ChatGPT Plus',
    canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: 'plus', verification_state: 'verified' })
    .returning('id').executeTakeFirstOrThrow();
  await db.insertInto('standard_product_members').values({ product_id: item.id, standard_product_id: standard.id,
    assignment_source: 'ai', publication_state: 'published' }).execute();
  return item;
}

test('feature admin previews published AI products, creates a separate job and tracks its progress with tags disabled', async () => {
  const item = await product();
  const scope = { productIds: [String(item.id)] };
  const preview = await controller.previewFeatures(scope);
  assert.equal(preview.counts.eligible, 1);
  assert.equal(preview.model, 'local-feature-test');
  const created = await controller.createFeatures({ ...scope, requestId: randomUUID(), previewDigest: preview.previewDigest, acknowledgePossibleCharge: true });
  const jobId = BigInt(created.id);
  const snapshot = await repository.adminJobSnapshot(jobId);
  assert.equal(snapshot.job.jobType, 'membership_features');
  assert.equal(snapshot.job.status, 'queued');
  assert.deepEqual(snapshot.job.productIds, [String(item.id)]);
  assert.equal(await repository.getJobProgress(jobId, BigInt(snapshot.job.version)), null);
  await controller.cancel(String(jobId));
});
test('admin identifies unclassified AI quotes only from a published verified standard', async () => {
  const item = await product();
  const adminController = new AdminController(new AdminRepository(db));
  const read = async () => (await adminController.listProducts({})).items.find(row => row.id === String(item.id))!;
  assert.equal((await read()).isAiMembership, true);
  assert.equal((await read()).membershipFeatures, null);
  await db.insertInto('product_tags').values(tagRows({ product_id: item.id, name: 'region', value: 'us' })).execute();
  const tagged = await adminController.listTagProducts({ name: 'region', value: 'us' });
  assert.equal(tagged.items.find(row => row.id === String(item.id))?.isAiMembership, true);
  await db.updateTable('standard_product_members').set({ publication_state: 'provisional' }).where('product_id', '=', item.id).execute();
  assert.equal((await read()).isAiMembership, false);
  await db.updateTable('standard_product_members').set({ publication_state: 'published' }).where('product_id', '=', item.id).execute();
  const assignment = await db.selectFrom('standard_product_members').select('standard_product_id').where('product_id', '=', item.id).executeTakeFirstOrThrow();
  await db.updateTable('standard_products').set({ canonical_tier: 'free' }).where('id', '=', assignment.standard_product_id).execute();
  assert.equal((await read()).isAiMembership, false);
});

test('feature allPending creation uses the shared preparation and pause/resume/cancel paths without model calls', async () => {
  const item = await product();
  const created = await controller.createFeatures({ allPending: true, requestId: randomUUID(), acknowledgePossibleCharge: true });
  const jobId = BigInt(created.id);
  await controller.pause(String(jobId));
  assert.equal((await repository.adminJobSnapshot(jobId)).job.status, 'paused');
  await controller.resume(String(jobId));
  const snapshot = await repository.adminJobSnapshot(jobId);
  assert.equal(snapshot.job.status, 'queued');
  assert.ok(snapshot.job.productIds.includes(String(item.id)));
  assert.equal(snapshot.job.requests, 0);
  await controller.cancel(String(jobId));
  assert.equal((await repository.adminJobSnapshot(jobId)).job.status, 'cancelled');
});
