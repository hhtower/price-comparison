import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { createPostgresPool } from '../src/database/database.providers.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { buildMembershipFeatures, membershipGroupKind } from '../src/standardization/membership-classification.js';
import { MEMBERSHIP_KINDS, TEAM_MEMBERSHIP_KINDS } from '@price-comparison/catalog/membership-policy';
import { CatalogRepository } from '../src/catalog/catalog.repository.js';
import { publishNextCatalogChange } from '../src/catalog/catalog-projection.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { CatalogService } from '../src/catalog/catalog.service.js';
import { createCache } from '../src/cache/cache.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';

const schema = `team_membership_${randomUUID().replaceAll('-', '')}`;
let admin: Pool, db: Kysely<DatabaseSchema>;
const cache = createCache();
const enabled = Boolean(process.env.TEST_DATABASE_URL);
before(async () => {
  if (!enabled) return;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: createPostgresPool({
    DATABASE_URL: process.env.TEST_DATABASE_URL, PG_SCHEMA: schema,
  }) }) });
  const { error } = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema })
    .migrateTo('075_crawler_redirect_origins_20261204');
  if (error) throw error;
});
after(async () => {
  await cache.disconnect();
  await db?.destroy();
  if (admin) {
    await admin.query(`drop schema if exists "${schema}" cascade`);
    await admin.end();
  }
});

test('SQL display grouping puts missing or rejected Team features in rotating without changing other identities', { skip: !enabled }, async () => {
  for (const tier of ['team', 'team_5x', 'plus']) for (const kind of [...MEMBERSHIP_KINDS, null]) {
    const expected = tier === 'plus' ? (kind?.startsWith('team_') ? null : kind)
      : kind?.startsWith('team_') ? kind : 'team_rotating';
    const result = await sql<{ kind: string | null }>`select ${membershipGroupKind(sql.lit(kind))} as kind
      from (values ('openai', 'chatgpt', ${tier})) sp(canonical_family, canonical_product, canonical_tier)`.execute(db);
    assert.equal(result.rows[0]!.kind, expected, `${tier}/${kind}`);
  }
});

test('Team migration withdraws only old Team features and keeps tags, identities and new projections', { skip: !enabled }, async () => {
  const shop = await db.insertInto('shops').values({ name: 'team features', platform: 'test', url: 'https://team.invalid' })
    .returningAll().executeTakeFirstOrThrow();
  const rows = [];
  for (const [tier, kind] of [
    ['team', 'account'], ['team_5x', 'short_term'], ['plus', 'account'], ['team', 'team_owner'],
  ] as const) {
    const standard = await db.insertInto('standard_products').values({ name: `ChatGPT ${tier}`, platform: 'openai',
      canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: tier, verification_state: 'verified' })
      .returning('id').executeTakeFirstOrThrow();
    const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(), name: `ChatGPT ${tier}`,
      spec: '', normalized_key: randomUUID(), url: shop.url, standardization_locked: true })
      .returningAll().executeTakeFirstOrThrow();
    const feature = buildMembershipFeatures([], { ...product, shop_url: shop.url, shop_protocol: shop.protocol,
      shop_platform: shop.platform }, [], kind);
    await db.updateTable('products').set({ membership_features: jsonb(feature as unknown as JsonValue) }).where('id', '=', product.id).execute();
    await db.insertInto('standard_product_members').values({ standard_product_id: standard.id, product_id: product.id,
      publication_state: 'published', assignment_source: 'manual' }).execute();
    await db.insertInto('product_tags').values({ product_id: product.id, name: 'usage_warranty', value: jsonb('首登') }).execute();
    rows.push({ product, feature, standard, tier, kind });
  }
  const beforeTags = await db.selectFrom('product_tags').selectAll().orderBy('id').execute();
  const beforeMembers = await db.selectFrom('standard_product_members').selectAll().orderBy('product_id').execute();
  const beforeProducts = await db.selectFrom('products').selectAll().orderBy('id').execute();
  const { error } = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
  if (error) throw error;
  assert.deepEqual(await db.selectFrom('product_tags').selectAll().orderBy('id').execute(), beforeTags);
  assert.deepEqual(await db.selectFrom('standard_product_members').selectAll().orderBy('product_id').execute(), beforeMembers);
  for (const row of rows) {
    const current = await db.selectFrom('products').selectAll().where('id', '=', row.product.id).executeTakeFirstOrThrow();
    const expected = row.tier !== 'plus' && !row.kind.startsWith('team_') ? null : row.feature;
    assert.deepEqual(current.membership_features, expected);
    const beforeProduct = beforeProducts.find(product => product.id === current.id)!;
    assert.deepEqual({ ...current, membership_features: null, updated_at: null },
      { ...beforeProduct, membership_features: null, updated_at: null });
  }
  const target = rows[0]!.product;
  for (const kind of TEAM_MEMBERSHIP_KINDS) {
    const features = buildMembershipFeatures([], { ...target, shop_url: shop.url, shop_protocol: shop.protocol,
      shop_platform: shop.platform }, [], kind);
    await db.updateTable('products').set({ membership_features: jsonb(features as unknown as JsonValue) })
      .where('id', '=', target.id).execute();
    assert.equal((await db.selectFrom('catalog_membership_kinds').select('kind')
      .where('product_id', '=', target.id).executeTakeFirst())?.kind, kind);
  }
});

test('Team scenarios isolate catalog prices, facets, history and manual editing for both tiers', { skip: !enabled }, async () => {
  const repository = new CatalogRepository(db);
  const service = new CatalogService(repository, cache);
  for (const tier of ['team', 'team_5x']) {
    const standard = await db.insertInto('standard_products').values({ name: `ChatGPT ${tier}`, platform: 'openai',
      canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: tier, verification_state: 'verified',
      standard_key: buildCanonicalStandardKey({ family: 'openai', product: 'chatgpt', tier }) })
      .returning('id').executeTakeFirstOrThrow();
    const shop = await db.insertInto('shops').values({ name: tier, platform: 'test', url: `https://${tier}-scenarios.invalid` })
      .returningAll().executeTakeFirstOrThrow();
    const samples = [];
    for (const [index, kind] of [...TEAM_MEMBERSHIP_KINDS, 'short_term' as const].entries()) {
      const name = `${tier === 'team' ? 'ChatGPT Team' : 'ChatGPT Premium'} ${kind === 'short_term' ? '长效 非轮转' : kind}`;
      const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: kind, name, source_name: name,
        content_fingerprint: productContentFingerprint({ name, spec: '' }),
        normalized_key: randomUUID(), url: `${shop.url}/${kind}` }).returningAll().executeTakeFirstOrThrow();
      await db.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id,
        publication_state: 'published', assignment_source: 'ai' }).execute();
      await db.updateTable('products').set({ membership_features: jsonb(buildMembershipFeatures([], {
        ...product, shop_url: shop.url, shop_protocol: shop.protocol, shop_platform: shop.platform,
      }, [], kind) as unknown as JsonValue) }).where('id', '=', product.id).execute();
      const price = kind === 'short_term' ? '100' : String((index + 1) * 10);
      await db.insertInto('offers').values({ product_id: product.id, idempotency_key: randomUUID(), price,
        stock_available: true, is_stale: false }).execute();
      await db.insertInto('product_tags').values({ product_id: product.id, name: 'duration', value: jsonb(index + 1) }).execute();
      await sql`insert into offer_price_history (product_id, standard_product_id, content_version, name, spec,
        price, currency, quantity, payment_method, verified_at)
        values (${product.id}, ${standard.id}, ${product.content_version}, ${product.name}, '', ${price}::numeric, 'CNY', 1, 'test', now())`.execute(db);
      samples.push({ product, kind, price, days: index + 1 });
    }
    while (await publishNextCatalogChange(db)) {}
    await sql`insert into catalog_projection_changes (standard_product_id) values (${standard.id})`.execute(db);
    for (const prepared of [false, true]) {
      if (prepared) while (await publishNextCatalogChange(db)) {}
      const scope = { standardProductId: String(standard.id), tags: [], limit: 20 };
      const all = await repository.search(scope);
      assert.deepEqual(all.items[0]?.membershipGroups?.map(group => group.kind), [...TEAM_MEMBERSHIP_KINDS]);
      const newcomer = await repository.search({ ...scope, newcomer: true });
      assert.deepEqual(newcomer.items[0]?.membershipGroups?.map(group => group.kind), ['team_owner', 'team_seat']);
      assert.equal((await repository.search({ ...scope, membershipKinds: ['short_term'] })).items.length, 0);
      for (const sample of samples.filter(sample => sample.kind !== 'short_term')) {
        const query = { ...scope, membershipKinds: [sample.kind] };
        const page = await repository.search(query);
        assert.equal(page.items[0]?.productCount, sample.kind === 'team_rotating' ? 2 : 1);
        assert.equal(Number(page.items[0]?.minPrice), Number(sample.price));
        assert.equal(page.items[0]?.offers[0]?.productId, String(sample.product.id));
        assert.equal((await repository.facets(query)).tagFacets.find(tag => tag.name === 'duration')?.value, sample.days);
        const history = await repository.priceHistory(String(standard.id), undefined, 'CNY', { membershipKinds: [sample.kind] });
        assert.equal(history.points[0]?.productId, String(sample.product.id));
      }
    }
    const admin = new ProductsRepository(db);
    const search = { standardProductId: String(standard.id), q: '非轮转' };
    const searched = await service.getCatalog(search);
    assert.deepEqual(searched.items[0]?.membershipGroups?.map(group => group.kind), ['team_non_rotating']);
    assert.equal((await service.getFacets(search)).tagFacets.find(tag => tag.name === 'duration')?.value, 4);
    for (const sample of samples) {
      const context = await admin.membershipEditContext(sample.product.id);
      assert.deepEqual(context.allowedKinds, [...TEAM_MEMBERSHIP_KINDS]);
      assert.equal(context.membershipKind, sample.kind === 'short_term' ? null : sample.kind);
    }
    const old = samples.at(-1)!.product;
    const beforeTags = await db.selectFrom('product_tags').selectAll().where('product_id', '=', old.id).execute();
    const beforeHistory = await db.selectFrom('offer_price_history').selectAll().where('product_id', '=', old.id).execute();
    const correction = { mode: 'preview' as const, reason: '按当前非轮转原文重新审核特性', membershipKind: 'team_non_rotating' as const,
      membershipEvidence: [{ path: 'name', quote: old.name }] };
    const preview = await admin.assignStandardProduct(old.id, standard.id, undefined, false, correction);
    assert.equal(preview?.mode, 'preview');
    if (preview?.mode !== 'preview') throw new Error('Missing correction preview');
    const result = await admin.assignStandardProduct(old.id, standard.id, undefined, false,
      { ...correction, mode: 'apply', fingerprint: preview.fingerprint });
    assert.equal(result?.mode, 'apply');
    assert.equal((await admin.membershipEditContext(old.id)).membershipKind, 'team_non_rotating');
    assert.deepEqual(await db.selectFrom('product_tags').selectAll().where('product_id', '=', old.id).execute(), beforeTags);
    assert.deepEqual(await db.selectFrom('offer_price_history').selectAll().where('product_id', '=', old.id).execute(), beforeHistory);
  }
});
