import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { MEMBERSHIP_KINDS, type MembershipKind } from '@price-comparison/catalog/membership-policy';
import { migrationProvider } from '../scripts/migrate.js';
import { createPostgresPool } from '../src/database/database.providers.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { buildMembershipFeatures, currentMembershipKind, membershipGroupingFingerprint, readCurrentMembershipFeatures } from '../src/standardization/membership-classification.js';
import { CatalogRepository } from '../src/catalog/catalog.repository.js';
import { publishNextCatalogChange } from '../src/catalog/catalog-projection.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const schema = `team_protection_${randomUUID().replaceAll('-', '')}`;
let admin: Pool, db: Kysely<DatabaseSchema>;
before(async () => {
  if (!enabled) return;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: createPostgresPool({
    DATABASE_URL: process.env.TEST_DATABASE_URL, PG_SCHEMA: schema,
  }) }) });
  const { error } = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema })
    .migrateTo('076_team_membership_features_20261207');
  if (error) throw error;
});
after(async () => {
  await db?.destroy();
  if (admin) {
    await admin.query(`drop schema if exists "${schema}" cascade`);
    await admin.end();
  }
});

test('SQL and application reads reject only owner/seat snapshots with missing or stale protection policy', { skip: !enabled }, async () => {
  const product = { content_version: 2n, content_fingerprint: 'source', standardization_revision: 3n,
    shop_url: 'https://protection.invalid', shop_protocol: null, shop_platform: 'test' };
  for (const kind of MEMBERSHIP_KINDS) {
    const snapshot = buildMembershipFeatures([], product, [], kind);
    for (const version of [undefined, null, '', 'old', 1, 'team-subscription-protection-20261207-v1']) {
      const value = { ...snapshot, teamSubscriptionPolicyVersion: version };
      const expected = ['team_owner', 'team_seat'].includes(kind) && version !== 'team-subscription-protection-20261207-v1' ? null : kind;
      assert.equal(readCurrentMembershipFeatures(value, product)?.decision.kind ?? null, expected);
      const result = await sql<{ kind: string | null }>`select ${currentMembershipKind()} as kind
        from (values (${jsonb(value as unknown as JsonValue)}::jsonb, 2::bigint, 'source', 3::bigint))
          p(membership_features, content_version, content_fingerprint, standardization_revision)
        cross join (values (${product.shop_url}::text, null::text, 'test')) sh(url, protocol, platform)`.execute(db);
      assert.equal(result.rows[0]!.kind, expected, `${kind}/${version}`);
    }
  }
});

test('077 upgrades an installed 076, withdrawing only stale owner/seat snapshots and refreshing future projections', { skip: !enabled }, async () => {
  const shop = await db.insertInto('shops').values({ name: 'protection', platform: 'test', url: 'https://protection.invalid' })
    .returningAll().executeTakeFirstOrThrow();
  const rows = [];
  const cases: Array<{ kind: MembershipKind; tier: string }> = [
    ...MEMBERSHIP_KINDS.map(kind => ({ kind, tier: kind.startsWith('team_') ? 'team' : 'plus' })),
    ...(['team_owner', 'team_seat'] as const).flatMap(kind => ['team_5x', 'plus'].map(tier => ({ kind, tier }))),
  ];
  for (const { kind, tier } of cases) {
    for (const version of [undefined, 'old', 'team-subscription-protection-20261207-v1']) {
      const standard = await db.insertInto('standard_products').values({ name: `${kind}/${version}`, platform: 'openai',
        canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: tier,
        verification_state: 'verified' }).returning('id').executeTakeFirstOrThrow();
      const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(),
        name: kind, spec: '', normalized_key: randomUUID(), url: shop.url, standardization_locked: true })
        .returningAll().executeTakeFirstOrThrow();
      const source = { ...product, shop_url: shop.url, shop_protocol: shop.protocol, shop_platform: shop.platform };
      const feature = JSON.parse(JSON.stringify({ ...buildMembershipFeatures([], source, [], kind),
        ...(['team_owner', 'team_seat'].includes(kind) ? { teamSubscriptionPolicyVersion: version } : {}),
      })) as JsonValue;
      await db.updateTable('products').set({ membership_features: jsonb(feature) }).where('id', '=', product.id).execute();
      await db.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id,
        publication_state: 'published', assignment_source: 'manual' }).execute();
      await db.insertInto('product_tags').values({ product_id: product.id, name: 'usage_warranty', value: jsonb('首登') }).execute();
      rows.push({ product, source, standard, kind, tier, version, feature });
    }
  }
  const products = await db.selectFrom('products').selectAll().orderBy('id').execute();
  const tags = await db.selectFrom('product_tags').selectAll().orderBy('id').execute();
  const members = await db.selectFrom('standard_product_members').selectAll().orderBy('product_id').execute();
  assert.equal((await db.selectFrom('catalog_membership_kinds').selectAll().execute()).length, rows.length);
  await sql`delete from catalog_projection_changes`.execute(db);
  const migrator = new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema });
  const { error } = await migrator.migrateToLatest();
  if (error) throw error;
  for (const row of rows) {
    const stale = ['team_owner', 'team_seat'].includes(row.kind) && row.version !== 'team-subscription-protection-20261207-v1';
    const withdrawn = stale && row.tier !== 'plus';
    const current = await db.selectFrom('products').selectAll().where('id', '=', row.product.id).executeTakeFirstOrThrow();
    assert.deepEqual(current.membership_features, withdrawn ? null : row.feature, `${row.tier}/${row.kind}/${row.version}`);
    assert.deepEqual({ ...current, membership_features: null, updated_at: null },
      { ...products.find(product => product.id === current.id), excluded_content_version: null, membership_features: null, updated_at: null });
    assert.equal((await db.selectFrom('catalog_membership_kinds').select('kind')
      .where('product_id', '=', row.product.id).executeTakeFirst())?.kind ?? null, stale ? null : row.kind);
    if (withdrawn) assert.ok((await sql`select standard_product_id from catalog_projection_changes
      where standard_product_id = ${row.standard.id}`.execute(db)).rows.length);
  }
  assert.deepEqual(await db.selectFrom('product_tags').selectAll().orderBy('id').execute(), tags);
  assert.deepEqual(await db.selectFrom('standard_product_members').selectAll().orderBy('product_id').execute(), members);
  for (const kind of ['team_owner', 'team_seat'] as const) {
    const row: (typeof rows)[number] = rows.find(candidate => candidate.kind === kind)!;
    for (const version of [undefined, 'old', 'team-subscription-protection-20261207-v1']) {
      const feature = { ...buildMembershipFeatures([], row.source, [], kind), teamSubscriptionPolicyVersion: version };
      await db.updateTable('products').set({ membership_features: jsonb(feature as unknown as JsonValue) })
        .where('id', '=', row.product.id).execute();
      assert.equal((await db.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', row.product.id).executeTakeFirst())?.kind ?? null,
      version === 'team-subscription-protection-20261207-v1' ? kind : null);
    }
  }
  const repeat = await migrator.migrateToLatest();
  assert.equal(repeat.error, undefined);
  assert.deepEqual(repeat.results, []);
});

test('Team unknown display groups agree across live reads, cached totals, filters and history without making feature snapshots', { skip: !enabled }, async () => {
  const repository = new CatalogRepository(db);
  for (const tier of ['team', 'team_5x', 'plus']) {
    const team = tier !== 'plus';
    const standard = await db.insertInto('standard_products').values({ name: `Unknown ${tier}`,
      canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: tier, verification_state: 'verified' })
      .returning('id').executeTakeFirstOrThrow();
    const shop = await db.insertInto('shops').values({ name: tier, platform: 'test', url: `https://${tier}-unknown.invalid` })
      .returningAll().executeTakeFirstOrThrow();
    const products = [];
    const kinds = team ? [null, 'account', 'team_owner', 'team_non_rotating', 'team_seat', 'unclassified'] as const
      : [null, 'account'] as const;
    for (const [index, kind] of kinds.entries()) {
      const name = `${tier} ${kind}`;
      const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: String(index), name, spec: '',
        content_fingerprint: productContentFingerprint({ name, spec: '' }), normalized_key: randomUUID(), url: shop.url })
        .returningAll().executeTakeFirstOrThrow();
      const source = { ...product, shop_url: shop.url, shop_protocol: shop.protocol, shop_platform: shop.platform };
      const feature = kind === null ? null : kind === 'unclassified' ? { decision: { kind: 'unclassified', reason: 'llm_reviewed' } }
        : { ...buildMembershipFeatures([], source, [], kind),
          ...(kind === 'team_owner' ? { teamSubscriptionPolicyVersion: undefined } : {}) };
      await db.updateTable('products').set({ membership_features: feature ? jsonb(feature as unknown as JsonValue) : null })
        .where('id', '=', product.id).execute();
      await db.insertInto('standard_product_members').values({ standard_product_id: standard.id, product_id: product.id,
        publication_state: 'published', assignment_source: 'ai' }).execute();
      const price = (index + 1) * 10;
      await db.insertInto('offers').values({ product_id: product.id, idempotency_key: randomUUID(), price: String(price),
        settlement_price: String(price), settlement_total_amount: String(price), settlement_quantity: 1,
        settlement_verified_at: new Date(), settlement_payment_method: 'test',
        stock_available: true, is_stale: false }).execute();
      await db.insertInto('product_tags').values({ product_id: product.id, name: 'duration', value: jsonb(index + 1) }).execute();
      await sql`insert into offer_price_history (product_id, standard_product_id, content_version, name, spec,
        price, currency, quantity, payment_method, verified_at)
        values (${product.id}, ${standard.id}, ${product.content_version}, ${name}, '', ${price}, 'CNY', 1, 'test', now())`.execute(db);
      products.push({ ...source, membership_features: feature });
    }
    const before = await db.selectFrom('products').select(['id', 'membership_features'])
      .where('id', 'in', products.map(product => product.id)).orderBy('id').execute();
    while (await publishNextCatalogChange(db)) {}
    await sql`insert into catalog_projection_changes (standard_product_id) values (${standard.id})`.execute(db);
    for (const prepared of [false, true]) {
      if (prepared) while (await publishNextCatalogChange(db)) {}
      const scope = { standardProductId: String(standard.id), tags: [], limit: 20 };
      const page = await repository.search(scope);
      assert.deepEqual(page.items[0]?.membershipGroups?.map(group => [group.kind, group.productCount]),
        team ? [['team_seat', 1], ['team_rotating', 4], ['team_non_rotating', 1]] : [['account', 1]]);
      const rotating = await repository.search({ ...scope, membershipKinds: ['team_rotating'] });
      assert.equal(rotating.items.length, team ? 1 : 0);
      if (team) {
        assert.equal(rotating.items[0]?.productCount, 4);
        assert.equal(Number(rotating.items[0]?.minPrice), 10);
        assert.equal(rotating.items[0]?.offers[0]?.productId, String(products[0]!.id));
        const facets = await repository.facets({ ...scope, membershipKinds: ['team_rotating'] });
        assert.ok(facets.tagFacets.some(tag => tag.name === 'duration' && tag.value === 1));
        const history = await repository.priceHistory(String(standard.id), undefined, 'CNY', { membershipKinds: ['team_rotating'] });
        assert.equal(history.points[0]?.productId, String(products[0]!.id));
      }
      const newcomer = await repository.search({ ...scope, newcomer: true });
      assert.deepEqual(newcomer.items[0]?.membershipGroups?.map(group => group.kind), team ? ['team_seat'] : ['account']);
    }
    const totals = (await sql`select membership_kind, product_count from catalog_read_membership_totals
      where standard_product_id = ${standard.id} order by membership_kind`.execute(db)).rows;
    assert.deepEqual(totals, team ? [
      { membership_kind: 'team_non_rotating', product_count: 1 }, { membership_kind: 'team_rotating', product_count: 4 },
      { membership_kind: 'team_seat', product_count: 1 },
    ] : [{ membership_kind: 'account', product_count: 1 }]);
    const unchanged = await db.selectFrom('products').select(['id', 'membership_features'])
      .where('id', 'in', products.map(product => product.id)).orderBy('id').execute();
    assert.deepEqual(unchanged, before);
    assert.equal(readCurrentMembershipFeatures(unchanged[0]!.membership_features, products[0]!), null);
  }
});

test('scoped projection refresh preserves other standards queued events and stale aggregates', { skip: !enabled }, async () => {
  const standards = [];
  const shop = await db.insertInto('shops').values({ name: 'Scoped projection', platform: 'test', url: 'https://scoped.invalid' })
    .returningAll().executeTakeFirstOrThrow();
  for (const tier of ['plus', 'team']) {
    const standard = await db.insertInto('standard_products').values({ name: `Scoped ${tier}`,
      canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: tier, verification_state: 'verified' })
      .returning('id').executeTakeFirstOrThrow();
    const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: tier, name: tier,
      spec: '', normalized_key: randomUUID(), url: shop.url }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('standard_product_members').values({ standard_product_id: standard.id, product_id: product.id,
      publication_state: 'published', assignment_source: 'ai' }).execute();
    await db.insertInto('offers').values({ product_id: product.id, idempotency_key: randomUUID(),
      price: '10', stock_available: true, is_stale: false }).execute();
    standards.push(standard.id);
  }
  while (await publishNextCatalogChange(db)) {}
  const [other, target] = standards as [bigint, bigint];
  await sql`update catalog_read_shop_totals set membership_policy_version = 'old'
    where standard_product_id in (${other}, ${target})`.execute(db);
  await sql`insert into catalog_projection_changes (standard_product_id) values (${other}), (${target})`.execute(db);
  const otherEvents = (await sql`select * from catalog_projection_changes
    where standard_product_id = ${other} order by id`.execute(db)).rows;
  const otherTotals = (await sql`select * from catalog_read_shop_totals where standard_product_id = ${other}`.execute(db)).rows;
  assert.ok(otherEvents.length && otherTotals.length);
  assert.equal(await publishNextCatalogChange(db, Date.now(), target), true);
  assert.equal((await sql<{ version: string }>`select membership_policy_version as version
    from catalog_read_shop_totals where standard_product_id = ${target}`.execute(db)).rows[0]?.version, membershipGroupingFingerprint());
  assert.equal((await sql`select id from catalog_projection_changes where standard_product_id = ${target}`.execute(db)).rows.length, 0);
  // 无待处理事件时，旧版本补建也必须留在指定标准内。
  await sql`update catalog_read_shop_totals set membership_policy_version = 'old'
    where standard_product_id = ${target}`.execute(db);
  assert.equal(await publishNextCatalogChange(db, Date.now(), target), true);
  assert.equal(await publishNextCatalogChange(db, Date.now(), target), false);
  assert.deepEqual((await sql`select * from catalog_projection_changes
    where standard_product_id = ${other} order by id`.execute(db)).rows, otherEvents);
  assert.deepEqual((await sql`select * from catalog_read_shop_totals
    where standard_product_id = ${other}`.execute(db)).rows, otherTotals);
});
