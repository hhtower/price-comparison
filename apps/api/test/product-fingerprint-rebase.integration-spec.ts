import { seedEvidence } from './standardization-review-fixture.js';
import { withMembershipSource } from './membership-fixture.js';
import { tagRows } from './tag-fixtures.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { rebaseProductFingerprints } from '../scripts/rebase-product-fingerprints.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { buildMembershipFeatures, readCurrentMembershipFeatures } from '../src/standardization/membership-classification.js';
import { DISCLOSURE_KEYS, CONSISTENCY_KEYS, TEXT_REVIEW_VERSION, projectShopText } from '../src/shops/shop-text-review.js';

let admin: Pool;
before(() => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL must select a local disposable database');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL).hostname));
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 3000 });
});
after(async () => { await admin?.end(); });

async function withDatabase(run: (db: Kysely<DatabaseSchema>, schema: string) => Promise<void>) {
  const schema = `fp_rebase_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`create schema "${schema}"`);
  const db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`, max: 3,
  }) }) });
  try {
    const { error } = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
    if (error) throw error;
    await run(db, schema);
  } finally { await db.destroy(); await admin.query(`drop schema "${schema}" cascade`); }
}

async function seed(db: Kysely<DatabaseSchema>, options: { stale?: boolean; sourceName?: string } = {}) {
  const name = 'ChatGPT Plus', description = '充值自己的账号,质保订阅30天';
  const sourceName = options.sourceName ?? name;
  const source = { url: 'https://fixture.invalid/shop', protocol: null, platform: 'fixture' };
  const rating = { unitId: 'sku', name, description, hash: 'a'.repeat(64) };
  const sourceData = { evidence: description, ratingText: rating };
  const old = createHash('sha256').update(JSON.stringify([sourceName, description, '月卡'])).digest('hex');
  const next = productContentFingerprint({ name: sourceName, description, spec: '月卡', sourceCategory: 'AI', sourceData });
  const shop = await db.insertInto('shops').values({ ...source, name: 'fixture' }).returningAll().executeTakeFirstOrThrow();
  const p = await db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(), name,
    source_name: sourceName, source_description: description, spec: '月卡', source_category: 'AI', source_data: jsonb(sourceData),
    normalized_key: name, url: source.url, content_version: 5n, content_fingerprint: old, standardization_revision: 9n,
  }).returningAll().executeTakeFirstOrThrow();
  const legacyPayload = { id: '0', name, spec: '月卡', sourceData: { evidence: description }, shopText: projectShopText(p.source_data)!, category: 'AI' };
  const oldKey = createHash('sha256').update(JSON.stringify(legacyPayload)).digest('hex');
  const fact = { name: 'warranty_terms', value: 'covered', evidence: [{ path: 'sourceData.evidence', quote: '质保订阅30天' }] };
  const features = { ...buildMembershipFeatures([fact], { ...p, shop_url: source.url, shop_protocol: null, shop_platform: source.platform }, [], 'top_up'),
    evidenceKey: options.stale ? 'stale-evidence-key' : oldKey, correctionReview: { reviewedFingerprint: old, note: 'keep audit' } };
  const textReview = { version: TEXT_REVIEW_VERSION, contentVersion: '5', fingerprint: old, source, textHash: rating.hash,
    review: { answers: Object.fromEntries(DISCLOSURE_KEYS.map(k => [k, false])), consistency: Object.fromEntries(CONSISTENCY_KEYS.map(k => [k, false])) } };
  await db.updateTable('products').set({ membership_features: jsonb(features as unknown as JsonValue), text_review: jsonb(textReview) }).where('id', '=', p.id).execute();
  const manual = await db.insertInto('product_standardization_decisions').values({ product_id: p.id, action: 'assign',
    content_version: p.content_version, content_fingerprint: old, standardization_revision: p.standardization_revision,
    evidence_known: false, source: 'direct_sql', reason: 'preserve manual protection' }).returning('id').executeTakeFirstOrThrow();
  const standard = await db.insertInto('standard_products').values({ name, canonical_family: 'openai', canonical_product: 'chatgpt',
    canonical_tier: 'plus', verification_state: 'verified', standard_key: randomUUID() }).returning('id').executeTakeFirstOrThrow();
  const origin = await seedEvidence(db, [p.id], 'classified');
  await db.insertInto('product_identity_results').values({ job_id: origin.id, product_id: p.id, input_id: p.id,
    content_version: p.content_version, fingerprint: old, status: 'classified', standard_product_id: standard.id,
    reason: 'reviewed', tags: jsonb([]), evidence: jsonb([]), decision: jsonb({}), current_assignment_preserved: false,
    published_at: new Date(), created_at: new Date() }).execute();
  await db.insertInto('standard_product_members').values({ product_id: p.id, standard_product_id: standard.id,
    assignment_source: 'ai', decision_version: origin.id }).execute();
  await db.insertInto('product_tags').values(tagRows({ product_id: p.id, name: fact.name, value: fact.value })).execute();
  await db.insertInto('product_change_events').values({ product_id: p.id, shop_id: shop.id,
    content_version: p.content_version, fingerprint: old, event_type: 'created',
    payload: jsonb({ sourceName, description, ...legacyPayload }) }).returning('id').executeTakeFirstOrThrow();
  await db.insertInto('fetch_runs').values({ shop_id: shop.id, status: 'succeeded', started_at: new Date(), task_type: 'settlement',
    settlement_payload: jsonb({ source, products: [{ productId: String(p.id), contentVersion: '5', fingerprint: old, price: '10', capturedAt: 'fixture', verifiedAt: null },
      { productId: String(p.id), contentVersion: '4', fingerprint: old, price: '9', capturedAt: 'old', verifiedAt: null }] }) }).execute();
  return { p, old, next, features, manual, textReview };
}

async function snapshot(db: Kysely<DatabaseSchema>) {
  return { products: await db.selectFrom('products').selectAll().orderBy('id').execute(),
    members: await db.selectFrom('product_ai_context').selectAll().execute(),
    results: await db.selectFrom('product_identity_results').selectAll().execute(),
    manual: await db.selectFrom('product_standardization_decisions').selectAll().execute(),
    memberships: await db.selectFrom('standard_product_members').selectAll().execute(),
    tags: await db.selectFrom('product_tags').selectAll().execute(),
    events: await db.selectFrom('product_change_events').selectAll().execute(),
    fetch: await db.selectFrom('fetch_runs').selectAll().execute(),
    cache: await db.selectFrom('catalog_cache_versions').selectAll().execute() };
}

test('dry-run and apply preserve completed standard/tag/feature results, manual protection and versions; rerun is inert', async () => {
  await withDatabase(async db => {
    const fixture = await seed(db), before = await snapshot(db);
    const preview = await rebaseProductFingerprints(db);
    assert.equal(preview.products, 1); assert.deepEqual(preview.blocked, []);
    assert.deepEqual(await snapshot(db), before);
    const report = await rebaseProductFingerprints(db, { apply: true });
    assert.equal(report.applied, true);
    const after = await snapshot(db), p = after.products[0]!;
    assert.equal(p.content_fingerprint, fixture.next);
    assert.equal(p.content_version, 5n); assert.equal(p.standardization_revision, 9n);
    assert.equal(p.text_review_key, before.products[0]!.text_review_key);
    const expected = { ...fixture.features, fingerprint: fixture.next } as unknown as Record<string, JsonValue>;
    delete expected.evidenceKey;
    assert.deepEqual(p.membership_features, expected); assert.ok(readCurrentMembershipFeatures(p.membership_features, await withMembershipSource(db, p)));
    assert.deepEqual(after.tags, before.tags); assert.deepEqual(after.memberships, before.memberships);
    assert.deepEqual(after.results, before.results);
    assert.deepEqual(after.members, before.members);
    assert.ok(report.stale.some(item => item.reason === 'original_task_evidence_not_retained'));
    for (const row of after.events) assert.equal(row.fingerprint, fixture.next);
    assert.equal(after.manual[0]!.content_fingerprint, fixture.next);
    const items = (after.fetch[0]!.settlement_payload as { products: { fingerprint: string }[] }).products;
    assert.equal(items[0]!.fingerprint, fixture.next); assert.equal(items[1]!.fingerprint, fixture.old);
    assert.equal((await rebaseProductFingerprints(db, { apply: true })).products, 0);
    assert.deepEqual(await snapshot(db), after);
  });
});

test('old evidenceKey-only stale membership and stale text review stay invalid and unchanged', async () => {
  await withDatabase(async db => {
    const f = await seed(db, { stale: true });
    const staleText = { ...f.textReview, contentVersion: '4' };
    await db.updateTable('products').set({ text_review: jsonb(staleText) }).where('id', '=', f.p.id).execute();
    await rebaseProductFingerprints(db, { apply: true });
    const p = await db.selectFrom('products').selectAll().executeTakeFirstOrThrow();
    assert.deepEqual(p.membership_features, f.features); assert.equal(readCurrentMembershipFeatures(p.membership_features, await withMembershipSource(db, p)), null);
    assert.deepEqual(p.text_review, staleText); assert.equal(p.text_review_key, null);
  });
});

test('failure after updates rolls back references, cache and disabled triggers', async () => {
  await withDatabase(async db => {
    await seed(db); const before = await snapshot(db);
    await sql`create function reject_rebase() returns trigger language plpgsql as $$ begin raise exception 'injected rollback'; end $$`.execute(db);
    await sql`create trigger reject_rebase after update of content_fingerprint on products for each row execute function reject_rebase()`.execute(db);
    await assert.rejects(rebaseProductFingerprints(db, { apply: true }), /injected rollback/);
    assert.deepEqual(await snapshot(db), before);
    const triggers = await sql<{ tgenabled: string }>`select tgenabled from pg_trigger where tgrelid in ('products'::regclass, 'product_standardization_decisions'::regclass)
      and tgname in ('invalidate_membership_features', 'prevent_standardization_history_rewrite')`.execute(db);
    assert.deepEqual(triggers.rows.map(r => r.tgenabled), ['O', 'O']);
  });
});

test('NOWAIT rejects concurrent writers and does not hold partial locks', async () => {
  await withDatabase(async (db, schema) => {
    await seed(db);
    const connection = await admin.connect();
    try {
      await connection.query('begin');
      await connection.query(`lock table "${schema}".product_ai_evidence in row exclusive mode`);
      await assert.rejects(rebaseProductFingerprints(db, { apply: true }), { code: '55P03' });
      await connection.query(`lock table "${schema}".products in access exclusive mode nowait`);
    } finally { await connection.query('rollback'); connection.release(); }
    assert.equal((await rebaseProductFingerprints(db, { apply: true })).applied, true);
  });
});

test('uncited warranty changes rebase current products while preserving old task results as stale', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await sql`update products set source_data=source_data || '{"warranty_info":"no warranty"}'::jsonb where id=${f.p.id}`.execute(db);
    const preview = await rebaseProductFingerprints(db);
    assert.ok(preview.stale.some(b => b.reason === 'original_task_evidence_not_retained'));
    assert.deepEqual(preview.blocked, []);
    await rebaseProductFingerprints(db, { apply: true });
    const product = await db.selectFrom('products').selectAll().executeTakeFirstOrThrow();
    const member = await db.selectFrom('product_ai_context').selectAll().executeTakeFirstOrThrow();
    assert.notEqual(product.content_fingerprint, f.old);
    assert.equal(member.fingerprint, f.old);
  });
});

test('category, usage and merchant attributes outside the four-field hash do not block completed tasks', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await sql`update products set source_category='Changed category', source_data=source_data ||
      '{"usage_guide":"new usage","merchant_tags":["new tag"],"attributes":{"note":"new attribute"}}'::jsonb where id=${f.p.id}`.execute(db);
    const preview = await rebaseProductFingerprints(db);
    assert.deepEqual(preview.blocked, []);
    await rebaseProductFingerprints(db, { apply: true });
    const rows = await db.selectFrom('product_ai_context').selectAll().execute();
    assert.equal(rows[0]!.fingerprint, f.old);
    const p = await db.selectFrom('products').selectAll().executeTakeFirstOrThrow();
    // It was already stale under the old evidenceKey check; removal must not resurrect it.
    assert.equal(readCurrentMembershipFeatures(p.membership_features, await withMembershipSource(db, p)), null);
  });
});

for (const proof of [true, false]) test(`display title to original title requires a matching historical event (proof=${proof})`, async () => {
  await withDatabase(async db => {
    const f = await seed(db, { sourceName: '[原始标题] ChatGPT Plus' });
    if (!proof) await sql`update product_change_events set payload=payload-'sourceName'`.execute(db);
    if (proof) {
      const preview = await rebaseProductFingerprints(db);
      assert.deepEqual(preview.blocked, []);
      await rebaseProductFingerprints(db, { apply: true });
      const p = await db.selectFrom('products').selectAll().executeTakeFirstOrThrow();
      assert.equal(p.content_fingerprint, f.next); assert.ok(readCurrentMembershipFeatures(p.membership_features, await withMembershipSource(db, p)));
    } else {
      await snapshot(db);
      const report = await rebaseProductFingerprints(db, { apply: true });
      assert.equal(report.applied, true);
      const product = await db.selectFrom('products').selectAll().executeTakeFirstOrThrow();
      const member = await db.selectFrom('product_ai_context').selectAll().where('status', '=', 'classified').executeTakeFirstOrThrow();
      assert.equal(product.content_fingerprint, f.next);
      assert.equal(member.fingerprint, f.old);
    }
  });
});
