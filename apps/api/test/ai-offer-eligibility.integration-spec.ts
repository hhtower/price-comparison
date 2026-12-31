import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { previewTagJob, previewMembershipFeatureJob, previewProductTextReviewJob } from '../src/ai/tag-extraction-jobs.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';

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
test('order warnings exclude existing products from backfill', async () => {
  const product = await seed();
  await catalog();
  await db.updateTable('products').set({ source_description: '不要下单' }).where('id', '=', product.id).execute();
  assert.equal((await repository.missingIdentityIds()).includes(String(product.id)), false);
});

test('stock and quote freshness never gate identity eligibility, but shop availability does', async () => {
  const items = await Promise.all([seed(), seed(), seed()]);
  await quote(items[1]!.id, false);
  await quote(items[2]!.id, true, new Date(), true);
  const missing = await repository.missingIdentityIds();
  for (const item of items) assert.ok(missing.includes(String(item.id)));
  await db.updateTable('shops').set({ enabled: false }).where('id', '=', items[0]!.shop_id).execute();
  assert.ok(!(await repository.missingIdentityIds()).includes(String(items[0]!.id)));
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
