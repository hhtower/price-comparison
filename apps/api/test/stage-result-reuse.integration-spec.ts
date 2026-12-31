import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql, Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { PIPELINE_VERSIONS } from '../src/ai/pipeline-versions.js';
import { hasCurrentRelayExclusion, hasCurrentStandardizationResult } from '../src/ai/product-standardization-state.js';
import { seedEvidence } from './standardization-review-fixture.js';
import { currentUnclassifiedQuery } from '../src/ai/ai-retry-pool.js';
import { API_RELAY_EXCLUSION_CODE } from '../src/standardization/catalog-exclusion.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';

let db: Kysely<DatabaseSchema>, admin: Pool, schema: string;
const previousSchema = process.env.PG_SCHEMA;
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL must point to an isolated test database');
  schema = `stage_result_reuse_${randomUUID().replaceAll('-', '')}`;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  process.env.PG_SCHEMA = schema;
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path="${schema}",public`,
  }) }) });
  await migrateToLatest(db);
});
after(async () => {
  await db?.destroy();
  if (admin && schema) await admin.query(`drop schema "${schema}" cascade`);
  await admin?.end();
  if (previousSchema === undefined) delete process.env.PG_SCHEMA;
  else process.env.PG_SCHEMA = previousSchema;
});

async function fixture() {
  const shop = await db.insertInto('shops').values({
    name: 'Stage reuse', platform: 'test', url: `https://${randomUUID()}.invalid`, enabled: true,
  }).returningAll().executeTakeFirstOrThrow();
  const product = await db.insertInto('products').values({
    shop_id: shop.id, external_id: randomUUID(), name: 'ChatGPT Plus', spec: '30 days',
    source_category: '', source_data: jsonb({}), normalized_key: randomUUID(), url: '',
    content_version: 1n, content_fingerprint: productContentFingerprint({ name: 'ChatGPT Plus', spec: '30 days' }),
  }).returningAll().executeTakeFirstOrThrow();
  await db.insertInto('offers').values({
    product_id: product.id, price: '10', currency: 'USD', stock_available: true, is_stale: false,
    captured_at: new Date(), idempotency_key: randomUUID(),
  }).execute();
  const job = await seedEvidence(db, [product.id], 'unclassified', 'manual_full');
  await db.insertInto('product_identity_results').values({
    created_at: new Date(), current_assignment_preserved: false,
    job_id: job.id, input_id: product.id, product_id: product.id, batch_id: null,
    content_version: product.content_version, fingerprint: product.content_fingerprint,
    status: 'unclassified', reason_code: 'unmatched', reason: 'mock result', decision: jsonb({}),
    tags: jsonb([]), evidence: jsonb([]), standard_product_id: null,
  }).execute();
  return { job, product, shop };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function changeVersions(f: Fixture, changes: Record<string, JsonValue>) {
  const snapshot = { ...PIPELINE_VERSIONS, ...changes };
  await sql`update ai_job_report_profiles set pipeline_versions=${jsonb(snapshot)} where identity_hash=${f.job.hash}`.execute(db);
  return snapshot;
}
async function currentResult(f: Fixture) {
  return (await db.selectFrom('products as p').select(hasCurrentStandardizationResult().as('current'))
    .where('p.id', '=', f.product.id).executeTakeFirstOrThrow()).current;
}
test('standardization results and retry pool ignore attribute and scheduling versions', async () => {
  const f = await fixture();
  await changeVersions(f, {
    tagPrompt: 'older', tagProtocol: 'older', tagReviewPrompt: 'older', tagWarrantyPrompt: 'older',
    tagValidation: 'older', membershipPolicy: 'older', membershipFeaturePrompt: 'older',
    membershipFeatureReviewPrompt: 'older', productTextReviewPrompt: 'older',
    reviewWorkflow: 'older', attributeOrder: 'older', offerEligibility: 'older',
  });
  assert.equal(await currentResult(f), true);
  assert.equal((await currentUnclassifiedQuery(db).select('r.job_id').where('p.id', '=', f.product.id).execute())[0]?.job_id, f.job.id);
  await db.updateTable('product_identity_results').set({ reason_code: API_RELAY_EXCLUSION_CODE }).where('job_id', '=', f.job.id).execute();
  const exclusion = await db.selectFrom('products as p').select(hasCurrentRelayExclusion().as('excluded'))
    .where('p.id', '=', f.product.id).executeTakeFirstOrThrow();
  assert.equal(exclusion.excluded, true);
});

for (const key of ['prompt', 'schema', 'projection', 'retrieval', 'mapping', 'standardizationPolicy', 'validation', 'standardizationReviewPrompt'] as const) {
  test(`standardization result invalidates its own ${key}`, async () => {
    const f = await fixture();
    await changeVersions(f, { [key]: 'older' });
    assert.equal(await currentResult(f), false);
    assert.deepEqual(await currentUnclassifiedQuery(db).select('r.job_id').where('p.id', '=', f.product.id).execute(), []);
  });
}

for (const field of ['content_version', 'content_fingerprint', 'standardization_revision'] as const) {
  test(`standardization reuse still requires matching ${field}`, async () => {
    const f = await fixture();
    await db.updateTable('products').set({ [field]: field === 'content_fingerprint' ? 'changed' : 99n }).where('id', '=', f.product.id).execute();
    assert.equal(await currentResult(f), false);
  });
}
