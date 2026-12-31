import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { ValidationPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { migrationProvider } from '../scripts/migrate.js';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { AdminController } from '../src/admin/admin.controller.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { seedMatchOnlyReviewFixture, seedEvidence } from './standardization-review-fixture.js';
import { recordManualDecisions } from '../src/standardization/decision-history.js';
import { ListProductsQueryDto } from '../src/admin/dto/admin-query.dto.js';

let db: Kysely<DatabaseSchema>, admin: Pool, schema: string;
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Use a dedicated local TEST_DATABASE_URL');
  schema = `admin_processing_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`, max: 2,
  }) }) });
  const migrated = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
  if (migrated.error) throw migrated.error;
});
after(async () => {
  await db?.destroy();
  if (schema) await admin.query(`drop schema "${schema}" cascade`);
  await admin?.end();
});

type Fixture = Awaited<ReturnType<typeof seedMatchOnlyReviewFixture>>;
async function result(f: Fixture, index: number, reason: string) {
  const p = f.products[index]!;
  const origin = await seedEvidence(db, [p.id], 'unclassified');
  await db.insertInto('product_identity_results').values({
    created_at: new Date(), current_assignment_preserved: false,
    job_id: origin.id, product_id: p.id, input_id: p.id,
    content_version: p.content_version, fingerprint: p.content_fingerprint,
    status: 'unclassified', reason_code: reason, reason: `Reason: ${reason}`,
    tags: jsonb([]), evidence: jsonb([{ path: 'name', quote: p.name }]), decision: jsonb({}),
  }).execute();
}
function version(p: Fixture['products'][number]) {
  return { id: String(p.id), contentVersion: String(p.content_version),
    contentFingerprint: p.content_fingerprint, standardizationRevision: String(p.standardization_revision), displayRevision: '0' };
}

test('manual assignment cannot hide an unavailable target, and excluded offers keep their exclusion reason', async () => {
  const f = await seedMatchOnlyReviewFixture(db, ['ChatGPT Plus', 'Model API credits']);
  await db.transaction().execute(async tx => {
    await recordManualDecisions(tx, [f.products[0]!.id], {
      action: 'assign', standardProductId: f.standards[0]!.id, reason: '已核验套餐身份',
    });
    await tx.insertInto('standard_product_members').values({
      product_id: f.products[0]!.id, standard_product_id: f.standards[0]!.id,
      publication_state: 'published', assignment_source: 'human',
    }).execute();
  });
  await db.updateTable('standard_products').set({ verification_state: 'quarantined' }).where('id', '=', f.standards[0]!.id).execute();
  await result(f, 1, 'api_relay_excluded');
  await db.deleteFrom('offers').where('product_id', '=', f.products[1]!.id).execute();
  const repo = new AdminRepository(db), scope = { shopId: f.products[0]!.shop_id, page: 1 };
  const pending = await repo.listProducts({ ...scope, pending: true });
  assert.equal(pending.items[0]!.processing_summary?.reasonCode, 'assignment_unavailable');
  const excluded = await repo.listProducts({ ...scope, processingStatus: 'exclude' });
  assert.equal(excluded.items[0]!.processing_summary?.reasonCode, 'api_relay_excluded');
});

test('reason and age filters paginate one queue while statistics retain its complete scope', async () => {
  const f = await seedMatchOnlyReviewFixture(db, ['ChatGPT Plus A', 'ChatGPT Plus B', 'ChatGPT Plus C', 'ChatGPT Plus D']);
  await result(f, 0, 'invalid_response');
  await result(f, 1, 'insufficient_source');
  const old = new Date(Date.now() - 48 * 3600_000);
  await db.updateTable('products').set({ content_changed_at: old }).where('id', '=', f.products[0]!.id).execute();
  await db.transaction().execute(tx => recordManualDecisions(tx, [f.products[3]!.id], {
    action: 'quarantine', standardProductId: null, reason: '待补正式套餐截图，核对后选择标准',
  }));
  const repo = new AdminRepository(db);
  const scope = { pending: true, shopId: f.products[0]!.shop_id, page: 1, limit: 1 };
  const filtered = await repo.listProducts({ ...scope, processingReason: 'invalid_response' });
  assert.deepEqual(filtered.items.map(p => p.id), [f.products[0]!.id]);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.processingStats?.total, 3);
  assert.equal(new Date(filtered.processingStats!.oldestContentChangedAt!).toISOString(), old.toISOString());
  assert.deepEqual(Object.fromEntries(filtered.processingStats!.reasons.map(r => [r.reasonCode, r.count])), {
    invalid_response: 1, insufficient_source: 1, not_processed: 1,
  });
  const aged = await repo.listProducts({ ...scope, minAgeHours: 24 });
  assert.deepEqual(aged.items.map(p => p.id), [f.products[0]!.id]);
  const empty = await repo.listProducts({ ...scope, processingReason: 'invalid_response', page: 2 });
  assert.equal(empty.total, 1);
  assert.equal(empty.items.length, 0);
  assert.equal(empty.processingStats?.total, 3);
  const isolated = await repo.listProducts({ processingStatus: 'quarantine', shopId: scope.shopId, page: 1 });
  assert.deepEqual(isolated.items.map(p => p.id), [f.products[3]!.id]);
  assert.equal(isolated.items[0]!.processing_summary?.reasonCode, 'manual_quarantine');
  assert.match(isolated.items[0]!.processing_summary!.reason, /补正式套餐截图/);
});

test('manual isolation records the current evidence and refuses changed or locked products', async () => {
  const f = await seedMatchOnlyReviewFixture(db, ['ChatGPT Plus A', 'ChatGPT Plus B', 'ChatGPT Plus C']);
  const controller = new AdminController(new AdminRepository(db));
  await db.insertInto('standard_product_members').values({
    product_id: f.products[0]!.id, standard_product_id: f.standards[0]!.id,
    publication_state: 'published', assignment_source: 'ai',
  }).execute();
  await db.updateTable('products').set({ standardization_locked: true }).where('id', '=', f.products[1]!.id).execute();
  await db.updateTable('products').set({ standardization_revision: sql`standardization_revision + 1` }).where('id', '=', f.products[2]!.id).execute();
  const reviewed = await controller.reviewProducts({
    action: 'quarantine', reason: '需核实实际套餐；取得原始账单后重新归类', products: f.products.map(version),
  });
  assert.deepEqual(reviewed.success, [String(f.products[0]!.id)]);
  assert.equal(reviewed.conflicts.length, 2);
  const decision = await db.selectFrom('product_standardization_decisions').selectAll()
    .where('product_id', '=', f.products[0]!.id).orderBy('id', 'desc').executeTakeFirstOrThrow();
  assert.equal(decision.action, 'quarantine');
  assert.equal(decision.evidence_known, true);
  assert.equal(decision.content_fingerprint, f.products[0]!.content_fingerprint);
  assert.equal((await db.selectFrom('standard_product_members').selectAll().where('product_id', '=', f.products[0]!.id).execute()).length, 0);
  assert.equal((await db.selectFrom('offers').selectAll().where('product_id', 'in', f.products.map(p => p.id)).execute()).length, 3);
  assert.deepEqual(await db.selectFrom('product_ai_context').select('job_id').where('product_id', '=', f.products[0]!.id).execute(), []);
  const latest = await db.selectFrom('products').selectAll().where('id', '=', f.products[0]!.id).executeTakeFirstOrThrow();
  assert.deepEqual((await controller.reviewProducts({ action: 'exclude', reason: '不在当前目录范围', products: [version(latest)] })).success, [String(latest.id)]);
  assert.equal((await new AdminRepository(db).listProducts({ processingStatus: 'exclude', shopId: latest.shop_id, page: 1 })).total, 1);
  await new AdminRepository(db).bindProducts([latest.id], f.standards[0]!.id, true);
  assert.equal((await new AdminRepository(db).listProducts({ processingStatus: 'exclude', shopId: latest.shop_id, page: 1 })).total, 0);
});

test('reviewing an existing quarantined membership publishes that same target again', async () => {
  const f = await seedMatchOnlyReviewFixture(db, ['ChatGPT Plus']);
  await db.insertInto('standard_product_members').values({
    product_id: f.products[0]!.id, standard_product_id: f.standards[0]!.id,
    publication_state: 'quarantined', assignment_source: 'human',
  }).execute();
  const result = await new AdminRepository(db).bindProducts([f.products[0]!.id], f.standards[0]!.id, false);
  assert.deepEqual(result.success, [String(f.products[0]!.id)]);
  assert.equal((await db.selectFrom('standard_product_members').select('publication_state')
    .where('product_id', '=', f.products[0]!.id).executeTakeFirstOrThrow()).publication_state, 'published');
});

test('processing filters and review requests reject invalid or unversioned input', async () => {
  const queryPipe = new ValidationPipe({ expectedType: ListProductsQueryDto, transform: true, whitelist: true, forbidNonWhitelisted: true });
  assert.equal((await queryPipe.transform({ pending: 'true', minAgeHours: '24' }, { type: 'query' })).minAgeHours, 24);
  for (const invalid of [{ processingStatus: 'all' }, { processingReason: 'invented' },
    { minAgeHours: '-1' }, { minAgeHours: 'NaN' }, { minAgeHours: '8761' }]) {
    await assert.rejects(queryPipe.transform(invalid, { type: 'query' }));
  }
  const metadata = Reflect.getMetadata(ROUTE_ARGS_METADATA, AdminController, 'reviewProducts') as Record<string, { pipes: ValidationPipe[] }>;
  const pipe = Object.values(metadata)[0]!.pipes[0]!;
  const product = { id: '1', contentVersion: '1', contentFingerprint: 'fingerprint', standardizationRevision: '0', displayRevision: '0' };
  const valid = { action: 'quarantine', reason: '核对正式套餐后再归类', products: [product] };
  assert.equal((await pipe.transform(valid, { type: 'body' })).reason, valid.reason);
  for (const invalid of [
    { ...valid, reason: '  ' }, { ...valid, action: 'assign' }, { ...valid, products: [] },
    { ...valid, products: [{ id: '1' }] }, { ...valid, products: [{ ...product, contentVersion: '-1' }] },
    { ...valid, products: [{ ...product, standardizationRevision: 1 }] },
    { ...valid, products: [{ ...product, displayRevision: '-1' }] },
    { ...valid, products: [{ ...product, displayRevision: undefined }] },
    { ...valid, products: [{ ...product, unlock: true }] },
  ]) await assert.rejects(pipe.transform(invalid, { type: 'body' }));
  const controller = new AdminController(new AdminRepository(db));
  await assert.rejects(controller.reviewProducts({ ...valid, action: 'quarantine', products: [product, product] }));
  await assert.rejects(controller.reviewProducts({ ...valid, action: 'quarantine',
    products: [{ ...product, displayRevision: '9223372036854775808' }] }));
  await assert.rejects(controller.reviewProducts({ ...valid, action: 'quarantine',
    products: [{ ...product, contentVersion: '9223372036854775808' }] }));
});
