import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { createPostgresPool } from '../src/database/database.providers.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { buildMembershipFeatures, membershipGroupKind, readCurrentMembershipFeatures } from '../src/standardization/membership-classification.js';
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
  for (const [family, product, tier, team] of [
    ['openai', 'chatgpt', 'team', true], ['openai', 'chatgpt', 'team_5x', true],
    ['openai', 'chatgpt', 'plus', false], ['anthropic', 'claude', 'team_5x', true],
    ['anthropic', 'claude', 'team', true], ['anthropic', 'claude', 'max_5x', false],
  ] as const) for (const kind of [...MEMBERSHIP_KINDS, null]) {
    const expected = team ? kind?.startsWith('team_') ? kind : 'team_rotating'
      : kind?.startsWith('team_') ? null : kind === 'top_up_half_price' && family !== 'openai' ? 'top_up' : kind;
    const result = await sql<{ kind: string | null }>`select ${membershipGroupKind(sql.lit(kind))} as kind
      from (values (${family}, ${product}, ${tier})) sp(canonical_family, canonical_product, canonical_tier)`.execute(db);
    assert.equal(result.rows[0]!.kind, expected, `${family}/${tier}/${kind}`);
  }
});

test('Team migration withdraws only old Team features and keeps tags, identities and new projections', { skip: !enabled }, async () => {
  const shop = await db.insertInto('shops').values({ name: 'team features', platform: 'test', url: 'https://team.invalid' })
    .returningAll().executeTakeFirstOrThrow();
  const rows = [];
  for (const [family, productName, tier, kind] of [
    ['openai', 'chatgpt', 'team', 'account'], ['openai', 'chatgpt', 'team_5x', 'short_term'],
    ['openai', 'chatgpt', 'plus', 'account'], ['openai', 'chatgpt', 'team', 'team_owner'],
    ['anthropic', 'claude', 'team_5x', 'account'], ['anthropic', 'claude', 'team_5x', 'top_up'],
    ['anthropic', 'claude', 'team_5x', 'rental'], ['anthropic', 'claude', 'team_5x', 'short_term'],
    ['anthropic', 'claude', 'team_5x', 'team_seat'], ['anthropic', 'claude', 'team_5x', 'team_non_rotating'],
    ['anthropic', 'claude', 'team_5x', 'team_owner'],
    ['anthropic', 'claude', 'team', 'account'], ['anthropic', 'claude', 'team', 'top_up'],
    ['anthropic', 'claude', 'team', 'rental'], ['anthropic', 'claude', 'team', 'short_term'],
    ['anthropic', 'claude', 'team', 'team_owner'], ['anthropic', 'claude', 'team', 'team_seat'],
    ['anthropic', 'claude', 'team', 'team_rotating'], ['anthropic', 'claude', 'team', 'team_non_rotating'],
    ['anthropic', 'claude', 'max_5x', 'top_up'],
  ] as const) {
    const standard = await db.insertInto('standard_products').values({ name: `${productName} ${tier}`, platform: family,
      canonical_family: family, canonical_product: productName, canonical_tier: tier, verification_state: 'verified' })
      .returning('id').executeTakeFirstOrThrow();
    const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(), name: `ChatGPT ${tier}`,
      spec: '', normalized_key: randomUUID(), url: shop.url, standardization_locked: true })
      .returningAll().executeTakeFirstOrThrow();
    const feature = buildMembershipFeatures([], { ...product, shop_url: shop.url, shop_protocol: shop.protocol,
      shop_platform: shop.platform }, [], kind);
    if (family === 'anthropic' && kind === 'team_owner') delete feature.teamSubscriptionPolicyVersion;
    await db.updateTable('products').set({ membership_features: jsonb(feature as unknown as JsonValue) }).where('id', '=', product.id).execute();
    await db.insertInto('standard_product_members').values({ standard_product_id: standard.id, product_id: product.id,
      publication_state: 'published', assignment_source: 'manual' }).execute();
    await db.insertInto('product_tags').values({ product_id: product.id, name: 'usage_warranty', value: jsonb('首登') }).execute();
    await sql`insert into offer_price_history (product_id, standard_product_id, content_version, name, spec,
      price, currency, quantity, payment_method, verified_at)
      values (${product.id}, ${standard.id}, ${product.content_version}, ${product.name}, '', 10, 'CNY', 1, 'test', now())`.execute(db);
    rows.push({ product, feature, standard, family, tier, kind });
  }
  const beforeTags = await db.selectFrom('product_tags').selectAll().orderBy('id').execute();
  const beforeMembers = await db.selectFrom('standard_product_members').selectAll().orderBy('product_id').execute();
  const beforeProducts = await db.selectFrom('products').selectAll().orderBy('id').execute();
  const beforeHistory = await db.selectFrom('offer_price_history').selectAll().orderBy('id').execute();
  const migrator = new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema });
  assert.ifError((await migrator.migrateTo('078_analytics_channels_20261207')).error);
  for (const row of rows.filter(row => row.family === 'anthropic')) {
    assert.deepEqual((await db.selectFrom('products').select('membership_features')
      .where('id', '=', row.product.id).executeTakeFirstOrThrow()).membership_features, row.feature);
  }
  assert.ifError((await migrator.migrateTo('082_order_warnings_20261216')).error);
  for (const row of rows.filter(row => row.family === 'anthropic' && row.tier === 'team')) {
    assert.deepEqual((await db.selectFrom('products').select('membership_features')
      .where('id', '=', row.product.id).executeTakeFirstOrThrow()).membership_features, row.feature);
  }
  const cacheVersion = await db.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow();
  const { error } = await migrator.migrateToLatest();
  if (error) throw error;
  assert.deepEqual(await db.selectFrom('product_tags').selectAll().orderBy('id').execute(), beforeTags);
  assert.deepEqual(await db.selectFrom('standard_product_members').selectAll().orderBy('product_id').execute(), beforeMembers);
  assert.deepEqual(await db.selectFrom('offer_price_history').selectAll().orderBy('id').execute(),
    beforeHistory.map(row => ({ ...row, purchase_tags: null, total_amount: null })));
  assert((await db.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow()).version > cacheVersion.version);
  const pending = await sql<{ standard_product_id: bigint }>`select standard_product_id from catalog_projection_changes`.execute(db);
  for (const row of rows) {
    const current = await db.selectFrom('products').selectAll().where('id', '=', row.product.id).executeTakeFirstOrThrow();
    const team = row.tier === 'team' || row.tier === 'team_5x';
    const expected = team && (!row.kind.startsWith('team_') || (row.kind === 'team_owner' && !row.feature.teamSubscriptionPolicyVersion))
      ? null : row.feature;
    assert.deepEqual(current.membership_features, expected);
    assert.equal((await db.selectFrom('catalog_membership_kinds').select('kind')
      .where('product_id', '=', current.id).executeTakeFirst())?.kind ?? null, expected?.decision.kind ?? null);
    const beforeProduct = beforeProducts.find(product => product.id === current.id)!;
    assert.deepEqual({ ...current, membership_features: null, updated_at: null },
      { ...beforeProduct, excluded_content_version: null, membership_features: null, updated_at: null });
    if (row.family === 'anthropic' && team) assert(pending.rows.some(change => change.standard_product_id === row.standard.id));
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

test('shared Team scenarios isolate catalog prices, facets, history and manual editing across brands', { skip: !enabled }, async () => {
  const repository = new CatalogRepository(db);
  const service = new CatalogService(repository, cache);
  for (const [family, productName, tier, displayName] of [
    ['openai', 'chatgpt', 'team', 'ChatGPT Team'], ['openai', 'chatgpt', 'team_5x', 'ChatGPT Premium'],
    ['anthropic', 'claude', 'team', 'Claude Team Standard 标准席位'],
    ['anthropic', 'claude', 'team_5x', 'Claude Team Premium'],
  ] as const) {
    const standard = await db.insertInto('standard_products').values({ name: displayName, platform: family,
      canonical_family: family, canonical_product: productName, canonical_tier: tier, verification_state: 'verified',
      standard_key: buildCanonicalStandardKey({ family, product: productName, tier }) })
      .returning('id').executeTakeFirstOrThrow();
    const shop = await db.insertInto('shops').values({ name: displayName, platform: 'test', url: `https://${family}-${tier}-scenarios.invalid` })
      .returningAll().executeTakeFirstOrThrow();
    const samples = [];
    for (const [index, kind] of [...TEAM_MEMBERSHIP_KINDS, 'short_term' as const].entries()) {
      const name = `${displayName} ${kind === 'short_term' ? '长效 非轮转' : kind}`;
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
        settlement_price: price, settlement_total_amount: price, settlement_quantity: 1,
        settlement_verified_at: new Date(), settlement_payment_method: 'test',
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
    const search = { standardProductId: String(standard.id), platform: family, q: '非轮转' };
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

test('manual Team corrections refresh protection versions when moving between rotation and protected roles', { skip: !enabled }, async () => {
  const repository = new ProductsRepository(db);
  const shop = await db.insertInto('shops').values({ name: 'Team role correction', platform: 'test', url: 'https://team-role-correction.invalid' })
    .returningAll().executeTakeFirstOrThrow();
  for (const identity of [
    { family: 'openai', product: 'chatgpt', tier: 'team' },
    { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    { family: 'anthropic', product: 'claude', tier: 'team' },
    { family: 'anthropic', product: 'claude', tier: 'team_5x' },
  ]) {
    const standard = await db.selectFrom('standard_products').select('id')
      .where('standard_key', '=', buildCanonicalStandardKey(identity)).executeTakeFirstOrThrow();
    for (const oldKind of ['team_rotating', 'team_non_rotating'] as const) {
      for (const protectedKind of ['team_owner', 'team_seat'] as const) {
        const title = identity.family === 'anthropic' ? (identity.tier === 'team' ? 'Claude Team Standard' : 'Claude Team Premium')
          : identity.tier === 'team' ? 'ChatGPT Team' : 'ChatGPT Premium';
        const name = `${title} ${protectedKind === 'team_owner' ? '母号' : '成员席位'} 订阅质保30天`;
        const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(), name, source_name: name,
          normalized_key: randomUUID(), content_fingerprint: productContentFingerprint({ name, spec: '' }), url: shop.url })
          .returningAll().executeTakeFirstOrThrow();
        await db.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id,
          publication_state: 'published', assignment_source: 'ai' }).execute();
        const source = { ...product, shop_url: shop.url, shop_protocol: shop.protocol, shop_platform: shop.platform };
        const snapshot = buildMembershipFeatures([{ name: 'duration', value: '30', evidence: [{ path: 'name', quote: '30天' }] }],
          source, ['access'], oldKind);
        await db.updateTable('products').set({ membership_features: jsonb(snapshot as unknown as JsonValue) }).where('id', '=', product.id).execute();
        for (const membershipKind of [protectedKind, oldKind]) {
          const correction = { mode: 'preview' as const, reason: '按原文纠正购买特性', membershipKind,
            membershipEvidence: [{ path: 'name', quote: name }] };
          const preview = await repository.assignStandardProduct(product.id, standard.id, undefined, false, correction);
          assert.equal(preview?.mode, 'preview');
          if (preview?.mode !== 'preview') throw new Error('Missing correction preview');
          await repository.assignStandardProduct(product.id, standard.id, undefined, false,
            { ...correction, mode: 'apply', fingerprint: preview.fingerprint });
          const saved = await db.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
          const current = readCurrentMembershipFeatures(saved.membership_features, { ...source, ...saved }, identity);
          assert.equal(current?.decision.kind, membershipKind, `${identity.family}/${identity.tier}/${oldKind}->${membershipKind}`);
          assert.equal(Boolean(current?.teamSubscriptionPolicyVersion), membershipKind === protectedKind);
          assert.deepEqual(current?.tags, snapshot.tags);
          assert.deepEqual(current?.rejectedNames, snapshot.rejectedNames);
          assert.deepEqual(current?.evidence.filter(item => item.name !== 'membership_kind'), snapshot.evidence);
          assert.equal((await repository.membershipEditContext(product.id)).membershipKind, membershipKind);
          assert.equal((await db.selectFrom('catalog_membership_kinds').select('kind').where('product_id', '=', product.id)
            .executeTakeFirstOrThrow()).kind, membershipKind);
        }
      }
    }
  }
});
