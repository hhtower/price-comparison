import { withMembershipSource } from './membership-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { createPostgresPool } from '../src/database/database.providers.js';
import { jsonb, type JsonValue, type DatabaseSchema } from '../src/database/types.js';
import { CatalogRepository } from '../src/catalog/catalog.repository.js';
import { CatalogService, normalizeCatalogQuery } from '../src/catalog/catalog.service.js';
import { CatalogController } from '../src/catalog/catalog.controller.js';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { publishNextCatalogChange } from '../src/catalog/catalog-projection.js';
import { recordCandidateCatalogChanges } from '../src/catalog/catalog-version.repository.js';
import { createCache } from '../src/cache/cache.js';
import { buildMembershipFeatures, currentMembershipKind } from '../src/standardization/membership-classification.js';
import { up as installMembershipKinds, down as removeMembershipKinds } from '../src/database/migrations/037_catalog_membership_kinds_20261113.js';
import { up as upgradeTopUpKinds } from '../src/database/migrations/052_top_up_half_price_feature_20261123.js';
import { up as requireMembershipSource } from '../src/database/migrations/054_membership_source_binding_20261124.js';
import { up as removeDecisionMetadata } from '../src/database/migrations/055_membership_decision_metadata_20261124.js';
import { up as mergeGoogleMail } from '../src/database/migrations/081_google_mail_20261215.js';
import { up as initializeProducts, down as restoreProductTriggers } from '../src/database/migrations/093_product_insert_20261221.js';
import { up as filterUpdates, down as restoreUpdates } from '../src/database/migrations/094_membership_updates_20261221.js';
import { up as filterRevisions, down as restoreRevisions } from '../src/database/migrations/095_display_revisions_20261221.js';
import { MEMBERSHIP_KINDS, membershipGroupKinds, MEMBERSHIP_BRANCH_POLICIES, membershipGroupingVersion, type MembershipGroup, type MembershipKind } from '@price-comparison/catalog/membership-policy';
import { VersioningType } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

describe('membership catalog features share standard identities', { skip: !process.env.TEST_DATABASE_URL }, () => {
  const schema = `membership_catalog_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let db: Kysely<DatabaseSchema>;
  let repository: CatalogRepository;
  let service: CatalogService;
  const cache = createCache();
  const ids: Record<string, string> = {};
  const products: Record<string, string> = {};

  afterEach(async () => {
    const differences = await sql`with expected as (
      select p.id as product_id, ${currentMembershipKind()} as kind
      from products p join shops sh on sh.id = p.shop_id
    )
    select product_id from expected full join catalog_membership_kinds actual using (product_id)
    where expected.kind is distinct from actual.kind`.execute(db);
    assert.deepEqual(differences.rows, [], 'membership projection must match current validated features');
  });

  async function saveFeature(id: string, kind: MembershipKind) {
    const product = await db.selectFrom('products').innerJoin('shops', 'shops.id', 'products.shop_id')
      .selectAll('products').select(['shops.url as shop_url', 'shops.protocol as shop_protocol', 'shops.platform as shop_platform'])
      .where('products.id', '=', BigInt(id)).executeTakeFirstOrThrow();
    await db.updateTable('products').set({ membership_features: jsonb(buildMembershipFeatures([], product, [], kind) as unknown as JsonValue) })
      .where('id', '=', BigInt(id)).execute();
  }

  async function saveFeatureTask(id: string, status: string, jobType: import('../src/database/types.js').AiJobType = 'membership_features') {
    const job = await db.insertInto('ai_jobs').values({ status: 'running', total: 1n, model: 'test', job_type: jobType })
      .returning('id').executeTakeFirstOrThrow();
    await sql`insert into ai_job_inputs (job_id, input_id, fingerprint, payload)
      select ${job.id}, id, content_fingerprint, '{}'::jsonb from products where id = ${id}::bigint`.execute(db);
    await sql`insert into ai_job_input_members (job_id, input_id, product_id, content_version, fingerprint,
      standardization_revision, payload, status)
      select ${job.id}, p.id, p.id, p.content_version, p.content_fingerprint, p.standardization_revision,
        jsonb_build_object('shopSource', jsonb_build_object('url', sh.url, 'protocol', sh.protocol, 'platform', sh.platform)), ${status}
      from products p join shops sh on sh.id = p.shop_id where p.id = ${id}::bigint`.execute(db);
    return job.id;
  }

  before(async () => {
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: createPostgresPool({
      DATABASE_URL: process.env.TEST_DATABASE_URL, PG_SCHEMA: schema,
    }) }) });
    const { error } = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
    if (error) throw error;
    repository = new CatalogRepository(db);
    service = new CatalogService(repository, cache);
    const shop = (await sql<{ id: string }>`insert into shops (name, platform, url)
      values ('Membership shop', 'test', 'https://membership.invalid') returning id::text`.execute(db)).rows[0]!.id;
    for (const [key, family, product, tier, kind, price, delivery, days] of [
      ['base', 'openai', 'chatgpt', 'plus', null, null, null, null],
      ['account', 'openai', 'chatgpt', 'plus', 'account', '28', 'redemption', '28'],
      ['top_up', 'openai', 'chatgpt', 'plus', 'top_up', '50', 'top_up', '60'],
      ['rental', 'openai', 'chatgpt', 'plus', 'rental', '6', 'account', '99'],
      ['short_term', 'openai', 'chatgpt', 'plus', 'short_term', '1', 'account', '99'],
      ['pending', 'anthropic', 'claude', 'pro', null, '2', 'account', '99'],
      ['youtube', 'youtube', 'youtube', 'individual', null, '3', 'redemption', '1'],
      ['free', 'openai', 'chatgpt', 'free', null, '4', 'account', '1'],
    ] as const) {
      const standard = kind ? ids.base! : (await sql<{ id: string }>`insert into standard_products
        (name, platform, canonical_family, canonical_product, canonical_tier, verification_state, hidden)
        values (${`${family} / ${product} / ${tier}`}, ${family}, ${family}, ${product}, ${tier}, 'verified', false)
        returning id::text`.execute(db)).rows[0]!.id;
      ids[key] = standard;
      if (!price) continue;
      const source = (await sql<{ id: string }>`insert into products (shop_id, external_id, name, spec, normalized_key, url)
        values (${shop}::bigint, ${key}, ${key === 'free' ? 'free 成品账号' : key === 'youtube' ? 'youtube 共享 合租' : key}, '', ${key}, ${`https://membership.invalid/${key}`}) returning id::text`.execute(db)).rows[0]!.id;
      products[key] = source;
      if (kind) await saveFeature(source, kind);
      if (key === 'account' || key === 'pending') await saveFeatureTask(source, 'unclassified');
      await sql`insert into standard_product_members (standard_product_id, product_id, publication_state, assignment_source)
        values (${standard}::bigint, ${source}::bigint, 'published', 'ai')`.execute(db);
      await sql`insert into product_tags (product_id, name, value) values
        (${source}::bigint, 'bulk_purchase', ${jsonb(delivery === 'account' ? 'supported' : delivery === 'top_up' ? 'required' : 'bundle')}), (${source}::bigint, 'duration', ${jsonb(Number(days))})`.execute(db);
      if (key === 'rental' || key === 'youtube') {
        await sql`insert into product_tags (product_id, name, value)
          values (${source}::bigint, 'access_channel', ${jsonb(key === 'rental' ? 'web' : 'api')})`.execute(db);
      }
      await sql`insert into offers (product_id, idempotency_key, price, currency, captured_at, stock_available, is_stale)
        values (${source}::bigint, ${key}, ${price}::numeric, 'CNY', now(), true, false)`.execute(db);
    }
    while (await publishNextCatalogChange(db)) {}
  });

  after(async () => {
    await cache.disconnect();
    await db?.destroy();
    if (admin) {
      await admin.query(`drop schema if exists "${schema}" cascade`);
      await admin.end();
    }
  });

  test('new products without membership evidence skip classification and retain inferred clients', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      await restoreProductTriggers(tx);
      await initializeProducts(tx);
      await sql`create or replace function catalog_membership_kinds_changed() returns trigger
        language plpgsql as $$ begin raise exception 'unexpected membership scan'; end $$`.execute(tx);
      await sql`insert into products (shop_id, external_id, name, spec, normalized_key, url)
        select shop_id, code, title, '', code, '' from products
        cross join (values ('fresh-a', 'new'), ('fresh-b', '支持 Codex')) samples(code, title)
        where id=${products.account}::bigint`.execute(tx);
      const facts = await sql`select tags, tag_text from catalog_product_facts join products on product_id=id
        where external_id in ('fresh-a','fresh-b') order by external_id`.execute(tx);
      assert.deepEqual(facts.rows, [{ tags: [], tag_text: '' }, {
        tags: [{ name: 'supported_client', value: 'codex' }], tag_text: 'codex',
      }]);
      throw new Error('rollback insert probe');
    }), /rollback insert probe/);
  });

  test('empty feature revisions skip classification but clearing evidence withdraws the projected kind', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      await restoreUpdates(tx);
      await filterUpdates(tx);
      await tx.updateTable('products').set({ membership_features: null }).where('id', '=', BigInt(products.account!)).execute();
      assert.equal(await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', BigInt(products.account!)).executeTakeFirst(), undefined);
      await sql`create or replace function catalog_membership_kinds_changed() returns trigger
        language plpgsql as $$ begin raise exception 'unexpected membership scan'; end $$`.execute(tx);
      await sql`update products set standardization_revision=standardization_revision+1
        where id=${products.account}::bigint`.execute(tx);
      throw new Error('rollback revision probe');
    }), /rollback revision probe/);
  });

  test('display revision migration withdraws unsupported classifications once and preserves verified rows', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      await restoreRevisions(tx);
      const kinds = () => tx.selectFrom('catalog_membership_kinds').selectAll().orderBy('product_id').execute();
      const version = async () => (await tx.selectFrom('catalog_cache_versions').select('version').executeTakeFirstOrThrow()).version;
      const expected = await kinds();
      const before = await version();
      await sql`insert into catalog_membership_kinds (product_id,kind,policy_version)
        select ${products.pending}::bigint,kind,policy_version from catalog_membership_kinds where product_id=${products.account}::bigint`.execute(tx);
      await filterRevisions(tx);
      await filterRevisions(tx);
      assert.deepEqual(await kinds(), expected);
      assert.equal(await version(), before + 1n);
      throw new Error('rollback revision migration');
    }), /rollback revision migration/);
  });

  test('a matching display revision retains the kind without reclassifying; stale revisions withdraw it', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      const id = BigInt(products.account!);
      await sql`create function reject_kind_write() returns trigger language plpgsql as $$
        begin raise exception 'unexpected classification write'; end $$`.execute(tx);
      await sql`create trigger reject_kind_write before insert or update on catalog_membership_kinds
        for each row execute function reject_kind_write()`.execute(tx);
      await sql`update products set standardization_revision=standardization_revision+1,
        membership_features=jsonb_set(membership_features,'{revision}',to_jsonb((standardization_revision+1)::text))
        where id=${id}`.execute(tx);
      const kind = () => tx.selectFrom('catalog_membership_kinds').select('kind').where('product_id', '=', id).executeTakeFirst();
      assert.deepEqual(await kind(), { kind: 'account' });
      await sql`update products set standardization_revision=standardization_revision+1 where id=${id}`.execute(tx);
      assert.equal(await kind(), undefined);
      throw new Error('rollback matched revision');
    }), /rollback matched revision/);
  });

  test('inserting a classified product and its tags together preserves both projections', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      await sql`with copied as (
        insert into products (shop_id, external_id, name, spec, normalized_key, url, membership_features,
          content_version, content_fingerprint, standardization_revision)
        select shop_id, 'copy-product', name, spec, normalized_key, url, membership_features,
          content_version, content_fingerprint, standardization_revision from products where id=${products.account}::bigint
        returning id
      ) insert into product_tags (product_id, name, value) select id, 'duration', '30'::jsonb from copied`.execute(tx);
      const result = await sql`select facts.tags, kinds.kind from products p
        join catalog_membership_kinds kinds on kinds.product_id=p.id
        join catalog_product_facts facts on facts.product_id=p.id where p.external_id='copy-product'`.execute(tx);
      assert.deepEqual(result.rows, [{ tags: [{ name: 'duration', value: 30 }], kind: 'account' }]);
      throw new Error('rollback classified insert');
    }), /rollback classified insert/);
  });

  test('membership projection backfills existing features and rolls back with their source', async () => {
    const before = await sql`select * from catalog_membership_kinds order by product_id`.execute(db);
    await assert.rejects(db.transaction().execute(async tx => {
      await restoreProductTriggers(tx);
      await removeMembershipKinds(tx);
      await installMembershipKinds(tx);
      assert.deepEqual((await sql`select * from catalog_membership_kinds order by product_id`.execute(tx)).rows, before.rows);
      throw new Error('rollback migration probe');
    }), /rollback migration probe/);
    assert.deepEqual((await sql`select * from catalog_membership_kinds order by product_id`.execute(db)).rows, before.rows);
    await assert.rejects(db.transaction().execute(async tx => {
      await tx.updateTable('products').set({ membership_features: null }).where('id', '=', BigInt(products.account!)).execute();
      assert.deepEqual((await sql`select * from catalog_membership_kinds
        where product_id = ${products.account}::bigint`.execute(tx)).rows, []);
      throw new Error('rollback membership projection');
    }), /rollback membership projection/);
    assert.deepEqual((await sql`select * from catalog_membership_kinds order by product_id`.execute(db)).rows, before.rows);
  });

  test('classified catalog reads do not reopen source products or feature snapshots', async () => {
    const plan = await repository.explain({ standardProductId: ids.base, membershipKinds: ['account'], tags: [], limit: 20 });
    let readsProjection = false;
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (node['Relation Name'] === 'catalog_membership_kinds') readsProjection = true;
      if (node['Relation Name'] === 'products') assert.equal(node['Actual Loops'], 0);
      for (const child of Object.values(node)) walk(child);
    };
    walk(plan);
    assert.ok(readsProjection);
  });

  test('half-price feature upgrades an installed trigger and backfills reviewed snapshots atomically', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      const { rows } = await sql<{ definition: string }>`select pg_get_functiondef(
        'catalog_membership_kinds_changed()'::regprocedure) as definition`.execute(tx);
      const definition = rows[0]!.definition;
      assert.ok(definition.includes(", 'top_up_half_price'"));
      await sql.raw(definition.replace(", 'top_up_half_price'", '')).execute(tx);
      const product = await tx.selectFrom('products').selectAll().where('id', '=', BigInt(products.top_up!)).executeTakeFirstOrThrow();
      await tx.updateTable('products').set({
        membership_features: jsonb(buildMembershipFeatures([], await withMembershipSource(db, product), [], 'top_up_half_price') as unknown as JsonValue),
      }).where('id', '=', product.id).execute();
      assert.equal((await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', product.id).executeTakeFirst()), undefined);
      await upgradeTopUpKinds(tx);
      assert.equal((await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', product.id).executeTakeFirstOrThrow()).kind, 'top_up_half_price');
      await tx.updateTable('products').set({
        membership_features: jsonb(buildMembershipFeatures([], await withMembershipSource(db, product), [], 'top_up') as unknown as JsonValue),
      }).where('id', '=', product.id).execute();
      assert.equal((await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', product.id).executeTakeFirstOrThrow()).kind, 'top_up');
      throw new Error('rollback top-up upgrade probe');
    }), /rollback top-up upgrade probe/);
  });

  test('half-price top-ups have independent groups, filters and history and remain in newcomer scope', async () => {
    try {
      await saveFeature(products.top_up!, 'top_up_half_price');
      await sql`insert into offer_price_history (product_id, standard_product_id, content_version, name, spec,
        price, currency, quantity, payment_method, verified_at)
        select id, ${ids.base}::bigint, content_version, name, spec, 50, 'CNY', 1, 'test', now()
        from products where id = ${products.top_up}::bigint`.execute(db);
      while (await publishNextCatalogChange(db)) {}
      const newcomer = await repository.search({ standardProductId: ids.base, newcomer: true, tags: [], limit: 20 });
      assert.deepEqual(newcomer.items[0]?.membershipGroups?.map(group => group.kind), ['account', 'top_up_half_price']);
      const halfPrice = await service.getCatalog({ standardProductId: ids.base, membershipKinds: ['top_up_half_price'] });
      assert.deepEqual(halfPrice.items[0]?.membershipGroups?.map(group => group.kind), ['top_up_half_price']);
      assert.equal(halfPrice.items[0]?.productCount, 1);
      assert.equal((await service.getCatalog({ standardProductId: ids.base, membershipKinds: ['top_up'] })).items.length, 0);
      assert.deepEqual((await service.getCatalog({ q: 'ChatGPT 代充' })).items[0]?.membershipGroups?.map(group => group.kind),
        ['top_up_half_price']);
      assert.deepEqual((await service.getReferenceOffers({ standardProductId: ids.base, membershipKinds: ['top_up_half_price'] }))
        .map(offer => offer.productId), [products.top_up]);
      const history = await repository.priceHistory(ids.base!, products.top_up, 'CNY', { membershipKinds: ['top_up_half_price'] });
      assert.ok(history.points.length > 0);
      const generalHistory = await repository.priceHistory(ids.base!, products.top_up, 'CNY', { membershipKinds: ['top_up'] });
      assert.equal(generalHistory.points.length, 0);
    } finally {
      await db.deleteFrom('offer_price_history').where('product_id', '=', BigInt(products.top_up!)).execute();
      await saveFeature(products.top_up!, 'top_up');
      while (await publishNextCatalogChange(db)) {}
    }
  });

  test('product policy merges unconfigured branches for counts, filters, references and history', async () => {
    try {
      for (const key of ['account', 'top_up']) {
        await db.updateTable('standard_product_members').set({ standard_product_id: BigInt(ids.pending!) })
          .where('product_id', '=', BigInt(products[key]!)).execute();
      }
      await saveFeature(products.account!, 'top_up');
      await saveFeature(products.top_up!, 'top_up_half_price');
      await sql`insert into offer_price_history (product_id, standard_product_id, content_version, name, spec,
        price, currency, quantity, payment_method, verified_at)
        select id, ${ids.pending}::bigint, content_version, name, spec, 50, 'CNY', 1, 'test', now()
        from products where id = ${products.top_up}::bigint`.execute(db);
      for (const prepared of [false, true]) {
        if (prepared) while (await publishNextCatalogChange(db)) {}
        const result = await repository.search({ standardProductId: ids.pending, membershipKinds: ['top_up'], tags: [], limit: 20 });
        assert.equal(result.items[0]?.productCount, 2);
        assert.deepEqual(result.items[0]?.membershipGroups?.map(group => [group.kind, group.productCount]), [['top_up', 2]]);
        assert.equal((await repository.search({ standardProductId: ids.pending,
          membershipKinds: ['top_up_half_price'], tags: [], limit: 20 })).items.length, 0);
        const details = await repository.search({ standardProductId: ids.pending, membershipKinds: ['top_up'],
          tags: [], limit: 20, detailKind: 'offers', detailPage: 0, detailPageSize: 10 });
        assert.equal(details.items[0]?.detail?.entries.length, 2);
      }
      assert.deepEqual((await repository.referenceOffers({ standardProductId: ids.pending, membershipKinds: ['top_up'],
        tags: [], limit: 20 })).map(offer => offer.membershipKind), ['top_up', 'top_up']);
      assert.equal((await repository.priceHistory(ids.pending!, products.top_up, 'CNY', { membershipKinds: ['top_up'] })).points.length, 1);
      assert.equal((await repository.priceHistory(ids.pending!, products.top_up, 'CNY', { membershipKinds: ['top_up_half_price'] })).points.length, 0);
      assert.equal((await db.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', BigInt(products.top_up!)).executeTakeFirstOrThrow()).kind, 'top_up_half_price');
    } finally {
      await db.deleteFrom('offer_price_history').where('product_id', '=', BigInt(products.top_up!)).execute();
      for (const key of ['account', 'top_up']) {
        await db.updateTable('standard_product_members').set({ standard_product_id: BigInt(ids.base!) })
          .where('product_id', '=', BigInt(products[key]!)).execute();
        await saveFeature(products[key]!, key as MembershipKind);
      }
      while (await publishNextCatalogChange(db)) {}
    }
  });

  test('adding a product branch invalidates prepared groups and schedules rebuilding automatically', async () => {
    const policies = MEMBERSHIP_BRANCH_POLICIES as Array<(typeof MEMBERSHIP_BRANCH_POLICIES)[number]>;
    const original = await db.selectFrom('products').select('membership_features')
      .where('id', '=', BigInt(products.pending!)).executeTakeFirstOrThrow();
    try {
      await saveFeature(products.pending!, 'top_up_half_price');
      while (await publishNextCatalogChange(db)) {}
      const before = membershipGroupingVersion();
      policies.push({ ...policies[0]!, identity: { family: 'anthropic', product: 'claude', tier: 'pro' } });
      assert.notEqual(membershipGroupingVersion(), before);
      const query = { standardProductId: ids.pending, tags: [], limit: 10, membershipKinds: ['top_up_half_price' as const] };
      assert.equal((await repository.search(query)).offerTotal, 1);
      assert.equal((await repository.search({ ...query, detailKind: 'offers' })).offerTotal, 1);
      assert.equal(await publishNextCatalogChange(db), true);
      while (await publishNextCatalogChange(db)) {}
      assert.equal((await repository.search(query)).offerTotal, 1);
    } finally {
      if (policies.at(-1)?.identity.family === 'anthropic') policies.pop();
      await db.updateTable('products').set({ membership_features: original.membership_features === null ? null : jsonb(original.membership_features) })
        .where('id', '=', BigInt(products.pending!)).execute();
      while (await publishNextCatalogChange(db)) {}
    }
  });

  test('source-binding migration removes unbound projections and reinstalls strict validation', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      const product = await tx.selectFrom('products').selectAll()
        .where('id', '=', BigInt(products.account!)).executeTakeFirstOrThrow();
      const snapshot = buildMembershipFeatures([], await withMembershipSource(tx, product), [], 'account');
      const { source: _source, ...unbound } = snapshot;
      await tx.updateTable('products').set({ membership_features: jsonb(unbound as unknown as JsonValue) })
        .where('id', '=', product.id).execute();
      await tx.insertInto('catalog_membership_kinds').values({
        product_id: product.id, kind: 'account', policy_version: snapshot.policyVersion,
      }).execute();
      await requireMembershipSource(tx);
      assert.equal(await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', product.id).executeTakeFirst(), undefined);
      await tx.updateTable('products').set({ membership_features: jsonb(snapshot as unknown as JsonValue) })
        .where('id', '=', product.id).execute();
      assert.equal((await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', product.id).executeTakeFirstOrThrow()).kind, 'account');
      await tx.updateTable('products').set({ membership_features: jsonb(unbound as unknown as JsonValue) })
        .where('id', '=', product.id).execute();
      assert.equal(await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', product.id).executeTakeFirst(), undefined);
      throw new Error('rollback source-binding probe');
    }), /rollback source-binding probe/);
  });

  test('decision metadata cleanup preserves reviewed evidence and restores projections without model jobs', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      const product = await tx.selectFrom('products').selectAll()
        .where('id', '=', BigInt(products.account!)).executeTakeFirstOrThrow();
      const snapshot = buildMembershipFeatures([
        { name: 'duration', value: '30', evidence: [{ path: 'spec', quote: '30 days' }] },
      ], await withMembershipSource(tx, product), ['region'], 'account');
      const beforeJobs = await tx.selectFrom('ai_jobs').select('id').execute();
      const beforeAssignments = await tx.selectFrom('standard_product_members').selectAll()
        .where('product_id', '=', product.id).execute();
      await tx.updateTable('products').set({ membership_features: jsonb({
        ...snapshot, decision: { ...snapshot.decision, durationSource: 'default', requiredWarrantyDays: 28 },
      } as unknown as JsonValue) }).where('id', '=', product.id).execute();
      assert.equal(await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', product.id).executeTakeFirst(), undefined);
      for (let attempt = 0; attempt < 2; attempt++) {
        await removeDecisionMetadata(tx);
        const updated = await tx.selectFrom('products').selectAll()
          .where('id', '=', product.id).executeTakeFirstOrThrow();
        assert.deepEqual(updated, { ...product, membership_features: snapshot });
        assert.equal((await tx.selectFrom('catalog_membership_kinds').select('kind')
          .where('product_id', '=', product.id).executeTakeFirstOrThrow()).kind, 'account');
      }
      assert.deepEqual(await tx.selectFrom('ai_jobs').select('id').execute(), beforeJobs);
      assert.deepEqual(await tx.selectFrom('standard_product_members').selectAll()
        .where('product_id', '=', product.id).execute(), beforeAssignments);
      throw new Error('rollback decision metadata probe');
    }), /rollback decision metadata probe/);
  });

  test('upgrade removes legacy top-ups from the public projection without deleting their reviewed snapshots', async () => {
    await assert.rejects(db.transaction().execute(async tx => {
      const product = await tx.selectFrom('products').selectAll().where('id', '=', BigInt(products.top_up!)).executeTakeFirstOrThrow();
      const legacy = buildMembershipFeatures([], await withMembershipSource(db, product), [], 'top_up');
      delete legacy.topUpPolicyVersion;
      await tx.updateTable('products').set({ membership_features: jsonb(legacy as unknown as JsonValue) }).where('id', '=', product.id).execute();
      await tx.insertInto('catalog_membership_kinds').values({
        product_id: product.id, kind: 'top_up', policy_version: legacy.policyVersion,
      }).execute();
      await upgradeTopUpKinds(tx);
      assert.equal(await tx.selectFrom('catalog_membership_kinds').select('kind').where('product_id', '=', product.id).executeTakeFirst(), undefined);
      assert.deepEqual((await tx.selectFrom('products').select('membership_features').where('id', '=', product.id).executeTakeFirstOrThrow())
        .membership_features, legacy);
      assert.equal((await tx.selectFrom('catalog_membership_kinds').select('kind')
        .where('product_id', '=', BigInt(products.account!)).executeTakeFirstOrThrow()).kind, 'account');
      throw new Error('rollback legacy top-up probe');
    }), /rollback legacy top-up probe/);
  });

  test('membership previews are not rescanned for every category', async () => {
    const plan = await repository.explain({ standardProductId: ids.base, tags: [], limit: 20 });
    let previews = 0;
    let groupBuilds = 0;
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (node['CTE Name'] === 'membership_preview') {
        previews++;
        assert.ok(Number(node['Actual Loops']) <= 1, 'preview payloads must aggregate once rather than once per category');
      }
      if (node['Subplan Name'] === 'CTE membership_groups') {
        groupBuilds++;
        assert.equal(node['Actual Loops'], 1, 'membership groups must be built once for the whole page');
      }
      for (const child of Object.values(node)) walk(child);
    };
    walk(plan);
    assert.ok(previews > 0);
    assert.equal(groupBuilds, 1);
  });

  test('published membership groups avoid scanning offer and task history, and changes fall back until republished', async () => {
    const query = { standardProductId: ids.base, tags: [], limit: 20 };
    const original = await repository.search(query);
    while (await publishNextCatalogChange(db)) {}
    assert.deepEqual(await repository.search(query), original);
    const plan = await repository.explain(query);
    let prepared = false;
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (node['Relation Name'] === 'catalog_read_membership_totals') prepared = Number(node['Actual Loops']) > 0;
      if (node['Relation Name'] === 'ai_job_input_members') assert.equal(node['Actual Loops'], 0);
      for (const child of Object.values(node)) walk(child);
    };
    walk(plan);
    assert.ok(prepared, 'published groups must read prepared merchant totals');
    await sql`update catalog_read_shop_totals set membership_policy_version = null
      where standard_product_id = ${ids.base}::bigint`.execute(db);
    await sql`delete from catalog_read_membership_totals where standard_product_id = ${ids.base}::bigint`.execute(db);
    assert.deepEqual(await repository.search(query), original, 'an old worker must not make an empty summary authoritative');
    while (await publishNextCatalogChange(db)) {}
    assert.deepEqual(await repository.search(query), original);
    try {
      await saveFeature(products.account!, 'top_up');
      const changed = await repository.search(query);
      assert.deepEqual(changed.items[0]?.membershipGroups?.map(group => group.kind), ['top_up', 'rental', 'short_term']);
      while (await publishNextCatalogChange(db)) {}
      assert.deepEqual(await repository.search(query), changed);
    } finally {
      await saveFeature(products.account!, 'account');
      while (await publishNextCatalogChange(db)) {}
    }
  });

  test('prepared unclassified groups follow task status, job type, source revisions and deletion', async () => {
    const shop = (await sql<{ id: string }>`insert into shops (name, platform, url)
      values ('Prepared failures', 'test', 'https://prepared-failures.invalid') returning id::text`.execute(db)).rows[0]!.id;
    const product = (await sql<{ id: string }>`insert into products (shop_id, external_id, name, normalized_key, url)
      values (${shop}::bigint, 'failed', 'Failed features', 'prepared-failed', '') returning id::text`.execute(db)).rows[0]!.id;
    await sql`insert into standard_product_members (standard_product_id, product_id, publication_state, assignment_source)
      values (${ids.pending}::bigint, ${product}::bigint, 'published', 'ai')`.execute(db);
    await sql`insert into offers (product_id, idempotency_key, price, currency, captured_at, stock_available, is_stale)
      values (${product}::bigint, 'prepared-failed', 3, 'CNY', now(), true, false)`.execute(db);
    const job = await saveFeatureTask(product, 'failed');
    while (await publishNextCatalogChange(db)) {}
    const query = { standardProductId: ids.pending, shopId: shop, tags: [], limit: 20 };
    const check = async (visible: boolean) => {
      const page = await repository.search(query);
      assert.equal(page.items[0]?.membershipGroups?.some(group => group.kind === 'unclassified') ?? false, visible);
      const filtered = await repository.search({ ...query, membershipKinds: ['unclassified'] });
      assert.equal(filtered.offerTotal, visible ? 1 : 0);
      while (await publishNextCatalogChange(db)) {}
      assert.deepEqual(await repository.search(query), page);
      assert.deepEqual(await repository.search({ ...query, membershipKinds: ['unclassified'] }), filtered);
    };
    try {
      await check(true);
      await sql`update ai_job_input_members set status = 'queued' where job_id = ${job}`.execute(db);
      await check(false);
      await sql`update ai_job_input_members set status = 'failed' where job_id = ${job}`.execute(db);
      await check(true);
      await sql`update ai_jobs set job_type = 'tag_extraction' where id = ${job}`.execute(db);
      await check(false);
      await sql`update ai_jobs set job_type = 'membership_features' where id = ${job}`.execute(db);
      await check(true);
      await sql`update products set standardization_revision = standardization_revision + 1 where id = ${product}::bigint`.execute(db);
      await check(false);
      await sql`update products set standardization_revision = standardization_revision - 1 where id = ${product}::bigint`.execute(db);
      await check(true);
      await sql`update shops set url = 'https://changed-failures.invalid' where id = ${shop}::bigint`.execute(db);
      await check(false);
      await sql`update shops set url = 'https://prepared-failures.invalid' where id = ${shop}::bigint`.execute(db);
      await check(true);
      await db.deleteFrom('ai_jobs').where('id', '=', job).execute();
      await check(false);
    } finally {
      await db.deleteFrom('ai_jobs').where('id', '=', job).execute();
      await db.deleteFrom('shops').where('id', '=', BigInt(shop)).execute();
      while (await publishNextCatalogChange(db)) {}
    }
  });

  test('SQL candidates, counts, facets and cursors share hard AI-only scope', async () => {
    const page = await repository.search({ newcomer: true, tags: [], limit: 100 });
    assert.deepEqual(new Set(page.items.map(item => item.id)), new Set(['account', 'top_up', 'youtube', 'free'].map(key => ids[key])));
    assert.equal(page.total, 3);
    assert.equal(page.offerTotal, 4);
    const ai = page.items.find(item => item.id === ids.base)!;
    assert.equal('membershipKind' in ai, false);
    assert.equal(ai.offers[0]?.membershipKind, 'account');
    assert.deepEqual(ai.membershipGroups?.map(group => group.kind), ['account', 'top_up']);
    assert.equal(ai.productCount, 2);
    assert.equal(ai.shopCount, 1);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const slice = await repository.search({ newcomer: true, tags: [], limit: 1, cursor });
      seen.push(...slice.items.map(item => item.id));
      assert.equal(slice.total, 3);
      cursor = slice.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, page.items.map(item => item.id));
    const facets = await repository.facets({ newcomer: true, tags: [] });
    assert.ok(!facets.tagFacets.some(tag => tag.name === 'duration' && tag.value === 99));
    assert.equal(facets.tagFacets.find(tag => tag.name === 'bulk_purchase' && tag.value === 'supported')?.priority, 1);
  });

  test('explicit kind overrides newcomer and purchase tags remain independent', async () => {
    const short = await service.getCatalog({ newcomer: true, membershipKinds: ['short_term'] });
    assert.deepEqual(short.items.map(item => item.id), [ids.short_term]);
    const rental = await service.getCatalog({ newcomer: true, membershipKinds: ['rental'] });
    assert.deepEqual(rental.items.map(item => item.id), [ids.rental]);
    assert.equal(rental.items[0]?.offers[0]?.membershipKind, 'rental');
    assert.equal((await service.getCatalog({ membershipKinds: ['account', 'top_up', 'rental', 'short_term'] })).total, 1);
    const account = await service.getCatalog({ newcomer: true, membershipKind: 'account', tag: { name: 'bulk_purchase', value: 'bundle' } });
    assert.deepEqual(account.items.map(item => item.id), [ids.account]);
    assert.equal((await service.getCatalog({ membershipKind: 'account', tags: [{ name: 'duration', value: 60 }] })).total, 0);
    assert.equal((await service.getCatalog({ newcomer: true, standardProductId: ids.base, priceMax: '5' })).total, 0);
    assert.equal((await service.getCatalog({ newcomer: false, standardProductId: ids.base, priceMax: '5' })).total, 1);
  });

  test('natural-language category searches apply membership semantics only to AI products', async () => {
    assert.deepEqual((await service.getCatalog({ q: 'ChatGPT 成品号', newcomer: true })).items.map(item => item.id), [ids.account]);
    assert.deepEqual((await service.getCatalog({ q: 'ChatGPT短期', newcomer: true })).items.map(item => item.id), [ids.short_term]);
    assert.deepEqual((await service.getCatalog({ q: 'ChatGPT 代充' })).items.map(item => item.id), [ids.top_up]);
    assert.deepEqual((await service.getCatalog({ q: '成品账号' })).items.map(item => item.id).sort(),
      [ids.account]);
    assert.equal((await service.getCatalog({ q: '短期', searchMode: 'literal' })).total, 0);
    await assert.rejects(service.getCatalog({ tag: { name: 'delivery', value: 'account' } }), { code: 'INVALID_FILTER' });
  });

  test('rental searches consume labels only for AI and preserve explicit channels and non-AI text filters', async () => {
    for (const term of ['租号', '共享', '合租', '租号（共享）', '租号 ( 合租 )']) {
      assert.deepEqual((await service.getCatalog({ q: `ChatGPT ${term}`, newcomer: true })).items.map(item => item.id),
        [ids.rental], term);
      assert.equal((await service.getCatalog({ q: `ChatGPT ${term}`, searchMode: 'literal' })).total, 0);
      assert.equal((await service.getCatalog({ q: `ChatGPT 不要${term}` })).total, 0);
    }
    for (const term of ['共享', '合租']) {
      assert.deepEqual(new Set((await service.getCatalog({ q: term, newcomer: true })).items.map(item => item.id)),
        new Set([ids.rental]));
      assert.deepEqual((await service.getCatalog({ q: `youtube ${term}`, newcomer: true })).items, []);
      assert.equal((await service.getCatalog({ q: `ChatGPT ${term}`, tag: { name: 'access_channel', value: 'api' } })).total, 0);
    }
    for (const q of ['ChatGPT 共享未说明', 'ChatGPT 不接受合租', 'ChatGPT 租号(共享)未知']) {
      assert.equal((await service.getCatalog({ q, newcomer: true })).total, 0, q);
    }
    const facets = await service.getFacets({ membershipKinds: ['rental'], newcomer: true });
    assert.equal(facets.tagFacets.find(tag => tag.name === 'access_channel' && tag.value === 'web')?.priority, 1);
  });

  test('assistant reference reads enforce the same scope before returning candidates', async () => {
    assert.deepEqual((await service.getReferenceOffers({ standardProductId: ids.base, newcomer: true })).map(offer => offer.membershipKind), ['account', 'top_up']);
    assert.equal((await service.getReferenceOffers({ standardProductId: ids.rental, membershipKinds: ['rental'], newcomer: true }))[0]?.membershipKind, 'rental');
    assert.equal((await service.getReferenceOffers({ standardProductId: ids.pending, newcomer: true })).length, 0);
    assert.equal((await service.getReferenceOffers({ standardProductId: ids.account, newcomer: true }))[0]?.membershipKind, 'account');
    assert.equal((await service.getReferenceOffers({ standardProductId: ids.short_term, membershipKinds: ['short_term'], newcomer: true })).length, 1);
    assert.equal((await service.getReferenceOffers({ standardProductId: ids.youtube, newcomer: true })).length, 1);
  });

  test('one identity owns all feature groups, normal detail and history', async () => {
    const product = await service.getProduct(ids.base!);
    assert.ok(product);
    assert.equal('splitInto' in product, false);
    assert.equal('membershipKind' in product, false);
    const publicProduct = await new CatalogController(service).getProduct(ids.base!);
    assert.equal('splitInto' in publicProduct, false);
    assert.equal((await service.resolvePublicProductIdentity({ platform: 'openai', product: 'chatgpt', tier: 'plus' }))?.id, ids.base);
    assert.equal((await service.resolvePublicProductIdentities({ platform: 'openai', product: 'chatgpt', tier: 'plus' })).length, 1);
    const page = await service.getCatalog({ standardProductId: ids.base, detailKind: 'offers', detailPageSize: 10 });
    assert.equal(page.total, 1);
    const item = page.items[0]!;
    assert.equal(item.standardProductId, ids.base);
    assert.equal(item.detail?.total, 4);
    assert.equal(item.detail?.entries.length, 4);
    assert.deepEqual(item.membershipGroups?.map(group => group.kind), MEMBERSHIP_KINDS.filter(kind => products[kind]));
    for (const group of item.membershipGroups ?? []) {
      assert.equal(group.shopCount, 1);
      assert.equal(group.productCount, 1);
      assert.deepEqual(group.offers.map(offer => offer.productId), [products[group.kind]]);
    }
    const filtered = await repository.search(normalizeCatalogQuery({ standardProductId: ids.base,
      membershipKinds: ['account', 'top_up'], detailKind: 'shops', detailPageSize: 10 }));
    assert.equal(filtered.items[0]?.detail?.total, 1);
    const shop = filtered.items[0]?.detail?.entries[0];
    assert.ok(shop && 'count' in shop);
    assert.equal(shop.count, 2);
    const history = await service.getPriceHistory(ids.base!);
    assert.ok(history && !('splitInto' in history));
  });

  test('candidate change documents contain identity without feature classification', async () => {
    await db.updateTable('standard_products').set({ catalog_definition: 'Approved ChatGPT Plus subscription' })
      .where('id', '=', BigInt(ids.base!)).execute();
    const version = await recordCandidateCatalogChanges(db, [BigInt(ids.account!), BigInt(ids.top_up!)], 'test-membership');
    const result = await sql<{ document: { membershipKind: string } }>`select document from catalog_index_changes
      where version = ${version.version} and operation = 'upsert'`.execute(db);
    assert.equal(result.rows.length, 1);
    assert.equal('membershipKind' in result.rows[0]!.document, false);
  });

  test('feature-only saves regroup existing offers without republishing or changing identity', async () => {
    const id = BigInt(products.account!);
    const original = await db.selectFrom('products').select('membership_features').where('id', '=', id).executeTakeFirstOrThrow();
    try {
      await saveFeature(products.account!, 'top_up');
      const page = await repository.search({ standardProductId: ids.base, tags: [], limit: 10 });
      assert.equal(page.total, 1);
      assert.equal(page.items[0]?.standardProductId, ids.base);
      assert.deepEqual(page.items[0]?.membershipGroups?.map(group => group.kind), ['top_up', 'rental', 'short_term']);
      const group = page.items[0]?.membershipGroups?.[0];
      assert.equal(group?.productCount, 2);
      assert.equal(group?.shopCount, 1);
      assert.equal(group?.offers[0]?.productId, products.account);
      const filtered = await repository.search({ standardProductId: ids.base, membershipKinds: ['account'], tags: [], limit: 10 });
      assert.equal(filtered.total, 0);
      assert.equal(filtered.offerTotal, 0);
      assert.equal((await repository.referenceOffers({ standardProductId: ids.base, membershipKinds: ['account'], tags: [], limit: 10 })).length, 0);
    } finally {
      await db.updateTable('products').set({ membership_features: jsonb(original.membership_features) }).where('id', '=', id).execute();
    }
  });

  test('failed current AI features stay null in an unclassified group without changing stored snapshots', async () => {
    const id = BigInt(products.account!);
    const original = (await db.selectFrom('products').select('membership_features').where('id', '=', id).executeTakeFirstOrThrow()).membership_features as Record<string, JsonValue>;
    try {
      for (const snapshot of [null, {}, [], 'invalid', { ...original, contentVersion: '-1' }, { ...original, fingerprint: 'changed' },
        { ...original, revision: '99999' }, { ...original, policyVersion: 'old' },
        { ...original, decision: { kind: 'other', reason: 'llm_reviewed' } },
        { ...original, decision: { kind: 'account', reason: 'rule_derived' } },
        { ...original, source: null },
        { ...original, source: { url: 'https://changed.invalid', protocol: null, platform: 'test' } }]) {
        await db.updateTable('products').set({ membership_features: snapshot === null ? null : jsonb(snapshot) }).where('id', '=', id).execute();
        const page = await repository.search({ standardProductId: ids.base, tags: [], limit: 10, detailKind: 'offers', detailPageSize: 10 });
        assert.equal(page.items[0]?.productCount, 4);
        const detail = page.items[0]?.detail;
        assert.ok(detail?.kind === 'offers');
        assert.equal(detail.entries.find(offer => offer.productId === products.account)?.membershipKind, null);
        assert.ok(!page.items[0]?.membershipGroups?.some(group => group.kind === 'account'));
        const shortTerm = page.items[0]?.membershipGroups?.find(group => group.kind === 'short_term');
        assert.equal(shortTerm?.productCount, 1);
        assert.equal(shortTerm?.shopCount, 1);
        assert.equal(shortTerm?.minPrice, null);
        assert.equal(Number(shortTerm?.maxPrice), 1);
        const unclassified = page.items[0]?.membershipGroups?.find(group => group.kind === 'unclassified');
        assert.equal(unclassified?.productCount, 1);
        assert.deepEqual(unclassified?.offers.map(offer => [offer.productId, offer.membershipKind]), [[products.account, null]]);
        const pendingScope = normalizeCatalogQuery({ standardProductId: ids.base, membershipKind: 'unclassified', newcomer: true,
          detailKind: 'offers', detailPageSize: 10 });
        const pendingPage = await repository.search(pendingScope);
        assert.equal(pendingPage.offerTotal, 1);
        assert.equal(pendingPage.items[0]?.detail?.total, 1);
        assert.deepEqual(pendingPage.items[0]?.offers.map(offer => offer.productId), [products.account]);
        assert.deepEqual((await repository.referenceOffers(pendingScope)).map(offer => offer.productId), [products.account]);
        const facets = await repository.facets(pendingScope);
        assert.equal(facets.tagFacets.find(tag => tag.name === 'bulk_purchase' && tag.value === 'bundle')?.priority, 1);
        assert.ok(!facets.tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'required'));
        const filtered = await repository.search({ standardProductId: ids.base, membershipKinds: ['short_term'], tags: [], limit: 1,
          detailKind: 'offers', detailPageSize: 10 });
        assert.equal(filtered.offerTotal, 1);
        assert.equal(filtered.items[0]?.detail?.total, 1);
        assert.equal(filtered.items[0]?.minPrice, null);
        const stored = await db.selectFrom('products').select('membership_features').where('id', '=', id).executeTakeFirstOrThrow();
        assert.deepEqual(stored.membership_features, snapshot);
        const safe = await repository.search({ standardProductId: ids.base, newcomer: true, tags: [], limit: 10 });
        assert.equal(safe.items[0]?.productCount, 1);
        assert.deepEqual(safe.items[0]?.membershipGroups?.map(group => group.kind), ['top_up']);
        const reference = await repository.referenceOffers({ standardProductId: ids.base, newcomer: true, tags: [], limit: 10 });
        assert.deepEqual(reference.map(offer => offer.productId), [products.top_up]);
      }
    } finally {
      await db.updateTable('products').set({ membership_features: jsonb(original) }).where('id', '=', id).execute();
    }
    const pending = await repository.search({ standardProductId: ids.pending, tags: [], limit: 10 });
    assert.deepEqual(pending.items[0]?.membershipGroups?.map(group => group.kind), ['unclassified']);
    assert.equal(pending.items[0]?.offers[0]?.membershipKind, null);
    assert.equal(pending.items[0]?.productCount, 1);
    await saveFeature(products.youtube!, 'account');
    const nonAi = await repository.search({ standardProductId: ids.youtube, tags: [], limit: 10 });
    assert.equal(nonAi.items[0]?.membershipGroups, undefined);
    assert.equal(nonAi.items[0]?.offers[0]?.membershipKind, null);
    assert.equal((await service.getCatalog({ standardProductId: ids.youtube, membershipKind: 'unclassified' })).total, 0);
    const combined = await service.getCatalog({ membershipKinds: ['account', 'unclassified'] });
    assert.deepEqual(new Set(combined.items.map(item => item.id)), new Set([ids.base, ids.pending]));
  });

  test('unclassified excludes pending work and follows the latest current membership task', async () => {
    const id = BigInt(products.rental!);
    const original = await db.selectFrom('products').select('membership_features').where('id', '=', id).executeTakeFirstOrThrow();
    const jobs: bigint[] = [];
    const scope = normalizeCatalogQuery({ standardProductId: ids.base, membershipKind: 'unclassified',
      detailKind: 'offers', detailPageSize: 10 });
    try {
      await db.updateTable('products').set({ membership_features: null }).where('id', '=', id).execute();
      assert.equal((await repository.search(scope)).offerTotal, 0, 'unattempted features are not failed');
      const unattempted = await repository.search({ standardProductId: ids.base, tags: [], limit: 10 });
      assert.equal(unattempted.items[0]?.membershipGroups?.some(group => group.kind === 'unclassified') ?? false, false);
      for (const [status, visible] of [['queued', false], ['processing', false], ['unclassified', true],
        ['failed', true], ['queued', false], ['cancelled', false], ['classified', false]] as const) {
        jobs.push(await saveFeatureTask(products.rental!, status));
        const page = await repository.search(scope);
        assert.equal(page.offerTotal, visible ? 1 : 0, status);
        assert.equal(page.items[0]?.detail?.total ?? 0, visible ? 1 : 0, status);
        assert.deepEqual((await repository.referenceOffers(scope)).map(offer => offer.productId),
          visible ? [products.rental] : [], status);
        const facets = await repository.facets(scope);
        assert.equal(facets.tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'supported'), visible, status);
        const all = await repository.search({ standardProductId: ids.base, tags: [], limit: 10 });
        assert.equal(all.items[0]?.membershipGroups?.some(group => group.kind === 'unclassified') ?? false, visible, status);
      }
      const failed = await saveFeatureTask(products.rental!, 'failed');
      jobs.push(failed);
      const member = await db.selectFrom('ai_job_input_members')
        .select(['content_version', 'fingerprint', 'standardization_revision', 'payload']).where('job_id', '=', failed).executeTakeFirstOrThrow();
      for (const change of [{ content_version: -1n }, { fingerprint: 'outdated' }, { standardization_revision: -1n },
        { payload: jsonb({ shopSource: { url: 'https://outdated.invalid', protocol: null, platform: 'test' } }) }]) {
        await db.updateTable('ai_job_input_members').set({ ...member, payload: jsonb(member.payload), ...change }).where('job_id', '=', failed).execute();
        assert.equal((await repository.search(scope)).offerTotal, 0, Object.keys(change)[0]);
      }
      jobs.push(await saveFeatureTask(products.rental!, 'queued'));
      jobs.push(await saveFeatureTask(products.rental!, 'failed', 'tag_extraction'));
      assert.equal((await repository.search(scope)).offerTotal, 0, 'tag extraction failures cannot override membership work');
      await saveFeature(products.rental!, 'rental');
      assert.equal((await repository.search(scope)).offerTotal, 0, 'valid classifications never enter unclassified');
      assert.equal((await repository.search({ ...scope, membershipKinds: ['rental'] })).offerTotal, 1);
    } finally {
      if (jobs.length) await db.deleteFrom('ai_jobs').where('id', 'in', jobs).execute();
      await db.updateTable('products').set({ membership_features: jsonb(original.membership_features) }).where('id', '=', id).execute();
    }
    assert.equal((await repository.search({ standardProductId: ids.free, membershipKinds: ['unclassified'], tags: [], limit: 10 })).offerTotal, 0);
  });

  test('rental aliases preserve explicit channel filters and same-field OR semantics', async () => {
    const shared = (await sql<{ id: string }>`insert into products (shop_id, external_id, name, spec, normalized_key, url)
      select shop_id, 'shared-rental', 'Shared rental', '', 'shared-rental', 'https://membership.invalid/shared-rental'
      from products where id = ${products.rental}::bigint returning id::text`.execute(db)).rows[0]!.id;
    await saveFeature(shared, 'rental');
    await sql`insert into standard_product_members (standard_product_id, product_id, publication_state, assignment_source)
      values (${ids.rental}::bigint, ${shared}::bigint, 'published', 'ai')`.execute(db);
    await sql`insert into product_tags (product_id, name, value) values (${shared}::bigint, 'access_channel', ${jsonb('api')})`.execute(db);
    await sql`insert into offers (product_id, idempotency_key, price, currency, captured_at, stock_available, is_stale)
      values (${shared}::bigint, 'shared-rental', 1, 'CNY', now(), true, false)`.execute(db);
    while (await publishNextCatalogChange(db)) {}
    const controller = new CatalogController(service);
    for (const q of ['ChatGPT Plus 租号（共享）', 'ChatGPT Plus 租号(共享)', 'ChatGPT Plus 合租']) {
      const input = { q, newcomer: true, tags: [{ name: 'access_channel', value: 'web' }] };
      const query = normalizeCatalogQuery(input);
      const direct = await repository.search(query);
      const api = await controller.getCatalog({ q, newcomer: 'true', tag: JSON.stringify({ name: 'access_channel', value: 'web' }) });
      for (const page of [direct, api]) {
        assert.equal(page.offerTotal, 1, q);
        assert.deepEqual(page.items.flatMap(item => item.offers.map(offer => offer.productId)), [products.rental], q);
      }
    }
    const sharedOnly = await repository.search(normalizeCatalogQuery({ q: 'ChatGPT Plus 共享' }));
    assert.equal(sharedOnly.offerTotal, 2, 'shared alias alone must still allow both rental access types');
    const nonAi = await controller.getCatalog({ q: 'youtube', tag: [JSON.stringify({ name: 'access_channel', value: 'web' }), JSON.stringify({ name: 'access_channel', value: 'api' })] });
    assert.deepEqual(nonAi.items.flatMap(item => item.offers.map(offer => offer.productId)), [products.youtube]);
    for (const q of ['ChatGPT Plus 没有共享', 'ChatGPT Plus 共享状态未知']) {
      assert.equal((await controller.getCatalog({ q })).total, 0, q);
    }
  });

  test('each feature gets four distinct merchant previews with full counts and standard pagination', async () => {
    for (let index = 0; index < 5; index++) {
      const shop = (await sql<{ id: string }>`insert into shops (name, platform, url)
        values (${`Group shop ${index}`}, 'test', ${`https://group${index}.invalid`}) returning id::text`.execute(db)).rows[0]!.id;
      for (const [key, kind, price] of [
        ['account', 'account', 10 + index], ['account-extra', 'account', 200 + index], ['top_up', 'top_up', 100 + index],
      ] as const) {
        const product = (await sql<{ id: string }>`insert into products (shop_id, external_id, name, spec, normalized_key, url)
          values (${shop}::bigint, ${key}, ${key}, '', ${`${index}/${key}`}, ${`https://group${index}.invalid/${key}`}) returning id::text`.execute(db)).rows[0]!.id;
        await saveFeature(product, kind);
        await sql`insert into standard_product_members (standard_product_id, product_id, publication_state, assignment_source)
          values (${ids.base}::bigint, ${product}::bigint, 'published', 'ai')`.execute(db);
        await sql`insert into offers (product_id, idempotency_key, price, currency, captured_at, stock_available, is_stale,
          settlement_price, settlement_verified_at, settlement_payment_method, settlement_quantity, settlement_total_amount)
          values (${product}::bigint, ${`${index}/${key}`}, ${price}, 'CNY', now(), true, false,
            ${price}, now(), 'card', 1, ${price})`.execute(db);
      }
    }
    while (await publishNextCatalogChange(db)) {}
    const page = await repository.search({ standardProductId: ids.base, tags: [], limit: 1 });
    assert.equal(page.total, 1);
    assert.equal(page.items.length, 1);
    assert.equal(page.nextCursor, undefined);
    const item = page.items[0]!;
    assert.equal(item.standardProductId, ids.base);
    assert.equal(item.shopCount, 6);
    assert.equal(item.productCount, 20);
    assert.equal(item.offers.length, 4);
    const account = item.membershipGroups?.find(group => group.kind === 'account')!;
    const topUp = item.membershipGroups?.find(group => group.kind === 'top_up')!;
    assert.equal(account.shopCount, 6);
    assert.equal(account.productCount, 11);
    assert.equal(Number(account.minPrice), 10);
    assert.equal(Number(account.maxPrice), 204);
    assert.ok(account.latestCapturedAt);
    assert.equal(topUp.shopCount, 6);
    assert.equal(topUp.productCount, 6);
    assert.equal(Number(topUp.minPrice), 100);
    assert.equal(Number(topUp.maxPrice), 104);
    for (const group of [account, topUp]) {
      assert.equal(group.offers.length, 4);
      assert.equal(new Set(group.offers.map(offer => offer.shopId)).size, 4);
      assert.ok(group.offers.every(offer => offer.membershipKind === group.kind && 'shopScore' in offer));
    }
    assert.deepEqual(account.offers.map(offer => offer.price), ['10.00', '11.00', '12.00', '13.00']);
    assert.deepEqual(topUp.offers.map(offer => offer.price), ['50.00', '100.00', '101.00', '102.00']);
    const capped = await repository.search({ standardProductId: ids.base, membershipKinds: ['account'], priceMax: '30', tags: [], limit: 1 });
    const cappedAccount = capped.items[0]?.membershipGroups?.[0];
    assert.equal(capped.offerTotal, 6);
    assert.equal(cappedAccount?.productCount, 6);
    assert.equal(Number(cappedAccount?.minPrice), 10);
    assert.equal(Number(cappedAccount?.maxPrice), 28);
    const filtered = await repository.search({ standardProductId: ids.base, membershipKinds: ['top_up'], tags: [], limit: 1,
      detailKind: 'offers', detailPage: 1, detailPageSize: 4 });
    assert.equal(filtered.offerTotal, 6);
    assert.equal(filtered.items[0]?.detail?.total, 6);
    assert.equal(filtered.items[0]?.detail?.entries.length, 2);
    assert.deepEqual(filtered.items[0]?.membershipGroups?.map(group => group.kind), ['top_up']);
    await sql`update offers set sold_count = price::bigint where idempotency_key like '%/account%'
      or idempotency_key like '%/top_up'`.execute(db);
    while (await publishNextCatalogChange(db)) {}
    for (const offerSort of ['priceDesc', 'sales'] as const) {
      const sorted = (await repository.search({ standardProductId: ids.base, tags: [], limit: 1, offerSort })).items[0]!;
      assert.equal(sorted.id, item.id);
      assert.deepEqual(sorted.offers.map(offer => offer.price), ['204.00', '203.00', '202.00', '201.00']);
      assert.equal(sorted.minPrice, item.minPrice);
      const sortedAccount = sorted.membershipGroups!.find(group => group.kind === 'account')!;
      const sortedTopUp = sorted.membershipGroups!.find(group => group.kind === 'top_up')!;
      assert.deepEqual(sortedAccount.offers.map(offer => offer.price), ['204.00', '203.00', '202.00', '201.00']);
      assert.deepEqual(sortedTopUp.offers.map(offer => offer.price), ['104.00', '103.00', '102.00', '101.00']);
      assert.equal(sortedAccount.minOffer?.price, '10.00');
      assert.equal(sortedTopUp.minOffer?.price, '100.00');
      const cappedSorted = (await repository.search({ standardProductId: ids.base, membershipKinds: ['account'],
        priceMax: '30', tags: [], limit: 1, offerSort })).items[0]!;
      assert.ok(cappedSorted.offers.every(offer => Number(offer.price) <= 30));
      assert.equal(cappedSorted.minPrice, '10.00');
    }
  });

  test('HTTP feature scopes isolate offer and shop pages, prices, facets and cached reads for mixed merchants', async () => {
    const standard = await db.insertInto('standard_products').values({ name: 'Scoped ChatGPT Plus', platform: 'openai',
      canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: 'plus', verification_state: 'verified',
    }).returning('id').executeTakeFirstOrThrow();
    const samples: Array<{ id: string; shopId: string; kind: MembershipGroup; price: number; name: string; duration: number }> = [];
    for (let merchant = 0; merchant < 5; merchant++) {
      const shop = await db.insertInto('shops').values({ name: `Scoped merchant ${merchant}`, platform: 'test',
        url: `https://scoped${merchant}.invalid` }).returning('id').executeTakeFirstOrThrow();
      for (const [key, kind, price, duration] of [
        ['account', 'account', 100, 30], ['account-extra', 'account', 300, 30],
        ['top_up', 'top_up', 200, 60], ['top_up_half_price', 'top_up_half_price', 80, 60], ['rental', 'rental', 10, 90],
        ['short_term', 'short_term', 50, 120], ['unknown', null, 1, 120],
      ] as const) {
        const capability = ['支持离线', '不支持离线', '暂不支持离线', '未支持离线', '不支持同步 支持离线'][merchant];
        const name = `Original merchant quote ${merchant}/${key}${merchant === 0 ? ' 长效' : ''} ${capability}`;
        const source = await db.insertInto('products').values({ shop_id: shop.id, external_id: key, name,
          normalized_key: `${merchant}/${key}`, url: `https://scoped${merchant}.invalid/${key}`,
        }).returning('id').executeTakeFirstOrThrow();
        await db.insertInto('product_tags').values({ product_id: source.id, name: 'duration', value: jsonb(duration) }).execute();
        await db.insertInto('standard_product_members').values({ standard_product_id: standard.id,
          product_id: source.id, publication_state: 'published' }).execute();
        if (kind) await saveFeature(String(source.id), kind);
        else await saveFeatureTask(String(source.id), 'unclassified');
        await db.insertInto('offers').values({ product_id: source.id, idempotency_key: `scoped/${merchant}/${key}`,
          price: String(price + merchant), currency: 'CNY', captured_at: new Date(), stock_available: true, is_stale: false,
          settlement_price: String(price + merchant), settlement_verified_at: new Date(), settlement_payment_method: 'card',
          settlement_quantity: 1, settlement_total_amount: String(price + merchant),
        }).execute();
        samples.push({ id: String(source.id), shopId: String(shop.id), kind: kind ?? 'unclassified', price: price + merchant, name, duration });
      }
    }
    while (await publishNextCatalogChange(db)) {}
    const module = await Test.createTestingModule({ controllers: [CatalogController],
      providers: [{ provide: CatalogService, useValue: service }] }).compile();
    const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.enableVersioning({ type: VersioningType.URI });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const read = async (path: string, scope: Record<string, string | string[]>, status = 200) => {
      const params = new URLSearchParams({ standardProductId: String(standard.id) });
      for (const [key, value] of Object.entries(scope)) for (const entry of Array.isArray(value) ? value : [value]) params.append(key, entry);
      const response = await app.getHttpAdapter().getInstance().inject({ method: 'GET', url: `/v1/catalog${path}?${params}` });
      assert.equal(response.statusCode, status, response.body);
      return response.json();
    };
    const checkOffer = (offer: { productId: string; membershipKind: string | null; name: string; tags: Array<{ name: string; value: string }> }, expected: typeof samples) => {
      const source = expected.find(sample => sample.id === offer.productId);
      assert.ok(source, `out-of-scope quote ${offer.productId}`);
      assert.equal(offer.membershipKind, source.kind === 'unclassified' ? null : source.kind);
      assert.equal(offer.name, source.name, 'catalog must not append a membership label to the merchant name');
      assert.deepEqual(offer.tags.filter(tag => tag.value !== 'unknown').map(tag => ({ name: tag.name, value: tag.value })),
        [{ name: 'duration', value: source.duration }], 'features must not be appended to merchant tags');
    };
    try {
      const all = await read('', {});
      assert.equal(all.total, 1);
      assert.equal(all.offerTotal, 35);
      const groups = membershipGroupKinds({ family: 'openai', product: 'chatgpt', tier: 'plus' });
      assert.deepEqual(all.items[0].membershipGroups.map((group: { kind: string }) => group.kind), groups);
      for (const [detailKind, membershipKind] of [['offers', 'short_term'], ['shops', 'top_up']] as const) {
        const scope = { q: '长效', searchMode: 'literal', detailKind, membershipKind, detailPageSize: '12', limit: '1' };
        const page = await read('', scope);
        assert.equal(page.offerTotal, 1);
        assert.equal(page.items[0].detail.total, 1);
        const [entry] = page.items[0].detail.entries;
        checkOffer(detailKind === 'shops' ? entry.offer : entry, samples.filter(sample => sample.kind === membershipKind && sample.name.includes('长效')));
        assert.deepEqual((await read('', { ...scope, q: 'ChatGPT Scoped 长效' })).items, page.items);
        assert.equal((await read('', { ...scope, q: '长效%' })).total, 0);
        const positive = await read('', { ...scope, q: '支持离线' });
        assert.equal(positive.offerTotal, 2);
        assert.equal(positive.items[0].detail.total, 2);
        assert.equal((await read('', { ...scope, q: '不支持离线' })).offerTotal, 2);
      }
      for (const kind of [...groups, ...groups.toReversed()]) {
        const expected = samples.filter(sample => sample.kind === kind);
        const scope = { membershipKind: kind, newcomer: 'true' };
        const summary = await read('', scope);
        assert.equal(summary.total, 1);
        assert.equal(summary.offerTotal, expected.length);
        const item = summary.items[0];
        assert.equal(item.shopCount, 5);
        assert.equal(item.productCount, expected.length);
        assert.equal(Number(item.minPrice), Math.min(...expected.map(sample => sample.price)));
        assert.equal(item.offers.length, 4);
        assert.deepEqual(item.membershipGroups.map((group: { kind: string }) => group.kind), [kind]);
        const group = item.membershipGroups[0];
        assert.equal(Number(group.minPrice), Math.min(...expected.map(sample => sample.price)));
        assert.equal(Number(group.maxPrice), Math.max(...expected.map(sample => sample.price)));
        assert.equal(group.shopCount, 5);
        assert.equal(group.productCount, expected.length);
        for (const offer of [...item.offers, ...group.offers]) checkOffer(offer, expected);
        for (const detailKind of ['offers', 'shops']) {
          const seen: string[] = [];
          const total = detailKind === 'offers' ? expected.length : 5;
          for (let page = 0; page <= Math.ceil(total / 4); page++) {
            const result = await read('', { ...scope, detailKind, detailPage: String(page), detailPageSize: '4' });
            assert.equal(result.offerTotal, expected.length);
            assert.equal(result.items[0].detail.total, total);
            const entries = result.items[0].detail.entries;
            assert.equal(entries.length, Math.max(0, Math.min(4, total - page * 4)));
            for (const entry of entries) {
              const offer = detailKind === 'shops' ? entry.offer : entry;
              checkOffer(offer, expected);
              seen.push(detailKind === 'shops' ? entry.key : offer.productId);
              if (detailKind === 'shops') {
                const merchantQuotes = expected.filter(sample => sample.shopId === entry.key);
                assert.equal(entry.count, merchantQuotes.length);
                assert.equal(Number(offer.price), Math.min(...merchantQuotes.map(sample => sample.price)));
              }
            }
          }
          assert.equal(new Set(seen).size, total);
        }
        const facets = await read('/facets', scope);
        assert.deepEqual(facets.tagFacets.filter((tag: { name: string }) => tag.name === 'duration')
          .map((tag: { value: string; priority: number }) => [tag.value, tag.priority]), [[expected[0]!.duration, expected.length]]);
        const history = await read(`/products/${standard.id}/price-history`, scope);
        assert.equal(history.points.length, 1);
        assert.equal(Number(history.points[0].price), Math.min(...expected.map(sample => sample.price)));
        assert.ok(expected.some(sample => sample.id === history.points[0].productId));
        const other = samples.find(sample => sample.kind !== kind)!;
        assert.deepEqual((await read(`/products/${standard.id}/price-history`, { ...scope, productId: other.id })).points, []);
        const narrow = await read('', { ...scope, shopId: expected[0]!.shopId, priceMax: String(expected[0]!.price), detailKind: 'shops' });
        const narrowExpected = expected.filter(sample => sample.shopId === expected[0]!.shopId && sample.price <= expected[0]!.price);
        assert.equal(narrow.offerTotal, narrowExpected.length);
        assert.equal(narrow.items[0].detail.entries[0].count, narrowExpected.length);
        checkOffer(narrow.items[0].detail.entries[0].offer, narrowExpected);
      }
      const combined = await read('', { membershipKinds: ['account', 'top_up'], detailKind: 'shops', detailPageSize: '10' });
      assert.equal(combined.offerTotal, 15, 'plural HTTP membershipKinds must reach SQL instead of returning all 35 offers');
      assert.equal(combined.items[0].detail.total, 5);
      assert.ok(combined.items[0].detail.entries.every((entry: { count: number }) => entry.count === 3));
      assert.deepEqual(await read('', { membershipKind: ['account', 'top_up'], detailKind: 'shops', detailPageSize: '10' }), combined);
      const facets = await read('/facets', { membershipKinds: ['account', 'top_up'] });
      assert.deepEqual(facets.tagFacets.filter((tag: { name: string }) => tag.name === 'duration')
        .map((tag: { value: string }) => tag.value).sort(), [30, 60]);
      for (const path of ['', '/facets', `/products/${standard.id}/price-history`]) {
        for (const scope of Array.of<Record<string, string | string[]>>({ membershipKind: 'account', membershipKinds: ['rental', 'short_term'] }, { membershipKinds: 'account' })) {
          assert.equal((await read(path, scope, 400)).error.code, 'INVALID_MEMBERSHIP_KIND');
        }
      }
    } finally { await app.close(); }
  });

  test('Google邮箱 merges receipt access, groups every quote once and keeps prior prices', async () => {
    const [target, source] = (await sql<{ id: string }>`insert into standard_products
      (name, platform, canonical_family, canonical_product, canonical_tier, verification_state, sort_order)
      values ('Google 邮箱', 'google', 'google', 'email', 'standard', 'verified', 358),
        ('Google 邮箱收件服务', 'google', 'google', 'gmail_code_service', 'standard', 'verified', 999)
      returning id::text`.execute(db)).rows;
    const samples = [
      ['企业邮箱 只收不发 带2FA', 'gmail_enterprise'], ['人机号 需自己接码', 'gmail_challenge'],
      ['人机邮箱 需申诉', 'gmail_appeal'], ['个人 Gmail 停用申诉号', 'gmail_appeal'],
      ['个人邮箱 25分钟验证码', 'gmail_code'], ['个人邮箱 人机率小于5%', 'gmail_personal'],
      ['谷歌邮箱 2FA验证码 无需申诉', 'gmail_personal'], ['个人邮箱', 'gmail_code'],
    ] as const;
    const misplaced = ['Gmail 成品 Plus', '长效10x team gmail 账密2fa'];
    for (const [index, title] of [...samples.map(([title]) => title), ...misplaced].entries()) {
      const standard = index === samples.length - 1 ? source!.id : target!.id;
      const key = `mail-${index}`;
      const product = (await sql<{ id: string }>`insert into products (shop_id, external_id, name, normalized_key, url)
        select shop_id, ${key}, ${title}, ${key}, ${`https://membership.invalid/${key}`} from products
        where id = ${products.account}::bigint returning id::text`.execute(db)).rows[0]!.id;
      await sql`insert into standard_product_members (standard_product_id, product_id, publication_state, assignment_source)
        values (${standard}, ${product}, 'published', 'ai')`.execute(db);
      await sql`insert into offers (product_id, idempotency_key, price, currency, captured_at, stock_available, is_stale)
        values (${product}, ${key}, ${index + 1}, 'CNY', now(), true, false)`.execute(db);
      if (standard === source!.id) await sql`insert into offer_price_history (product_id, standard_product_id,
        content_version, name, spec, price, currency, quantity, payment_method, verified_at)
        select id, ${standard}, content_version, name, spec, 8, 'CNY', 1, 'test', now() from products where id = ${product}`.execute(db);
    }
    await mergeGoogleMail(db);
    assert.equal((await db.selectFrom('standard_product_members').where('standard_product_id', '=', BigInt(target!.id))
      .where('publication_state', '=', 'provisional').select('product_id').execute()).length, misplaced.length);
    assert.equal((await repository.publicProduct(source!.id))?.mergedIntoId, target!.id);
    const query = { standardProductId: target!.id, newcomer: true };
    for (const projected of [false, true]) {
      if (projected) while (await publishNextCatalogChange(db)) {}
      const item = (await repository.search(normalizeCatalogQuery(query))).items[0]!;
      assert.equal(item.name, 'Google邮箱');
      assert.equal(item.isAiMembership, false);
      assert.equal(item.productCount, samples.length);
      assert.deepEqual(item.membershipGroups?.map(group => [group.kind, group.productCount]), [
        ['gmail_enterprise', 1], ['gmail_challenge', 1], ['gmail_appeal', 2], ['gmail_code', 2], ['gmail_personal', 2],
      ]);
    }
    const offers = await repository.referenceOffers(normalizeCatalogQuery(query));
    assert.deepEqual(offers.map(offer => offer.membershipKind), samples.map(([, kind]) => kind));
    assert.equal((await service.getCatalog({ q: 'Google 邮箱收件服务' })).offerTotal, 2);
    assert.equal((await service.getCatalog({ q: 'google邮箱 需申诉' })).offerTotal, 2);
    assert.equal((await service.getCatalog({ ...query, q: '人机' })).offerTotal, 1);
    assert.equal((await service.getPriceHistory(target!.id, undefined, 'CNY', { membershipKind: 'gmail_code' }))?.points.length, 1);
    assert.equal((await service.getPriceHistory(target!.id, undefined, 'CNY', { membershipKind: 'gmail_personal' }))?.points.length, 0);
    const identity = { family: 'google', product: 'email', tier: 'standard' };
    const targetId = BigInt(target!.id);
    await db.updateTable('standard_products').set({ standard_key: buildCanonicalStandardKey(identity) }).where('id', '=', targetId).execute();
    const editor = new ProductsRepository(db);
    const management = new AdminRepository(db);
    const productId = BigInt(offers.at(-1)!.productId);
    const context = await editor.membershipEditContext(productId);
    assert.equal(context.membershipKind, 'gmail_code');
    assert.deepEqual(context.allowedKinds, ['gmail_enterprise', 'gmail_challenge', 'gmail_appeal', 'gmail_code', 'gmail_personal']);
    const request = { mode: 'preview' as const, membershipKind: 'gmail_personal' as const, reason: '原文明确交付个人邮箱',
      membershipEvidence: [{ path: 'name', quote: '个人邮箱' }] };
    await assert.rejects(editor.assignStandardProduct(productId, targetId, undefined, false, { ...request, membershipKind: 'account' }));
    const preview = await editor.assignStandardProduct(productId, targetId, undefined, false, request);
    assert.ok(preview?.mode === 'preview');
    const apply = { ...request, mode: 'apply' as const, fingerprint: preview.fingerprint };
    await editor.assignStandardProduct(productId, targetId, undefined, false, apply);
    await assert.rejects(editor.assignStandardProduct(productId, targetId, undefined, false, apply));
    assert.equal((await editor.membershipEditContext(productId)).membershipKind, 'gmail_personal');
    const row = (await management.listProducts({ standardProductId: targetId })).items.find(item => item.id === productId)!;
    assert.equal(row.google_mail_kind, 'gmail_personal');
    assert.equal(row.is_ai_membership, false);
    assert.equal(row.membership_features, null);
    while (await publishNextCatalogChange(db)) {}
    assert.equal((await service.getCatalog({ ...query, q: '仅收码' })).offerTotal, 1);
    assert.equal((await service.getPriceHistory(target!.id, undefined, 'CNY', { membershipKind: 'gmail_personal' }))?.points.length, 1);
    await db.updateTable('products').set({ name: '企业邮箱', content_version: sql`content_version + 1` }).where('id', '=', productId).execute();
    assert.equal((await editor.membershipEditContext(productId)).membershipKind, 'gmail_enterprise');
  });
});
