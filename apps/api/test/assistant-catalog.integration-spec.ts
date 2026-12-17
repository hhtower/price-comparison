import { withMembershipSource } from './membership-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test, type TestContext } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { createPostgresPool } from '../src/database/database.providers.js';
import { jsonb, type JsonValue, type DatabaseSchema } from '../src/database/types.js';
import { createCache } from '../src/cache/cache.js';
import { CatalogRepository } from '../src/catalog/catalog.repository.js';
import { CatalogService } from '../src/catalog/catalog.service.js';
import { selectCandidates } from '../src/assistant/assistant-candidates.js';
import { buildMembershipFeatures } from '../src/standardization/membership-classification.js';
import { emptyShoppingNeeds } from '@price-comparison/catalog/assistant-contract';
import { readAssistantData } from '../src/assistant/assistant-data.js';

// An explicit test URL is mandatory; never fall back to the configured DATABASE_URL.
describe('assistant public identity and real offers', { skip: !process.env.TEST_DATABASE_URL }, () => {
  const schema = `assistant_catalog_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let database: Kysely<DatabaseSchema>;
  let service: CatalogService;
  const cache = createCache();
  const now = new Date('2026-10-31T12:00:00Z');

  before(async () => {
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: createPostgresPool({
      DATABASE_URL: process.env.TEST_DATABASE_URL, PG_SCHEMA: schema,
    }) }) });
    const { error } = await new Migrator({ db: database, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
    if (error) throw error;
    service = new CatalogService(new CatalogRepository(database, { now: () => now.getTime(), ttlMs: 3_600_000 }), cache);
  });

  beforeEach(context => {
    (context as TestContext).mock.timers.enable({ apis: ['Date'], now: now.getTime() });
  });

  after(async () => {
    await cache.disconnect();
    await database?.destroy();
    if (admin) {
      await admin.query(`drop schema if exists "${schema}" cascade`);
      await admin.end();
    }
  });

  async function fixture(product: string) {
    const identity = { platform: 'fictional', product, tier: 'pro' };
    const shop = await database.insertInto('shops').values({
      platform: 'fictional', name: 'Fictional shop', url: `https://${product}.invalid/${randomUUID()}`, enabled: true,
    }).returning('id').executeTakeFirstOrThrow();
    const standard = await database.insertInto('standard_products').values({
      name: 'Fictional product', platform: 'Display platform', canonical_platform: identity.platform,
      canonical_family: 'fictional', canonical_product: product, canonical_tier: 'pro', verification_state: 'verified',
    }).returning('id').executeTakeFirstOrThrow();
    const source = await database.insertInto('products').values({
      shop_id: shop.id, external_id: product, name: 'Fictional source', spec: '',
      url: `https://${product}.invalid/item`, normalized_key: product,
    }).returning('id').executeTakeFirstOrThrow();
    await database.insertInto('standard_product_members').values({
      standard_product_id: standard.id, product_id: source.id, publication_state: 'published',
    }).execute();
    return { identity, shop, standard, source };
  }

  test('assistant product discovery keeps literal product names and applies the real quote budget', async () => {
    const sample = await fixture('agent-discovery');
    await database.updateTable('standard_products').set({ name: '共享查询套餐' })
      .where('id', '=', sample.standard.id).execute();
    await database.insertInto('offers').values({
      product_id: sample.source.id, price: '10.00', settlement_price: '10.00',
      settlement_quantity: 1, settlement_total_amount: '10.00', currency: 'CNY',
      idempotency_key: `agent-${sample.standard.id}`, captured_at: now, settlement_verified_at: now,
      settlement_payment_method: 'alipay', stock_available: true, is_stale: false,
    }).execute();
    for (const amount of ['9', '20']) {
      const facts = await readAssistantData({ tool: 'products', scope: 'current' }, {
        ...emptyShoppingNeeds(), product: '共享查询套餐', newcomer: false,
        budget: { amount, currency: 'CNY', basis: 'purchase' },
      }, service, new AbortController().signal, now);
      const products = facts.filter(fact => fact.title === '公开商品');
      assert.equal(products.length, amount === '9' ? 0 : 1);
      if (products.length) {
        assert.equal(products[0]!.summary, '共享查询套餐');
        assert.equal(products[0]!.path, `/products/${sample.standard.id}`);
      }
    }
  });

  test('resolves only exact canonical identities and rejects ambiguous public matches', async () => {
    const { identity, standard } = await fixture('exact');
    assert.equal((await service.resolvePublicProductIdentity(identity))?.id, String(standard.id));
    for (const changed of [{ platform: 'Display platform' }, { platform: 'Fictional' },
      { product: 'exa' }, { tier: 'Pro' }, { product: "exact' OR true --" }, { tier: '' }]) {
      assert.equal(await service.resolvePublicProductIdentity({ ...identity, ...changed }), null);
    }
    const duplicate = await fixture('exact');
    assert.equal(await service.resolvePublicProductIdentity(identity), null);
    await database.updateTable('standard_products').set({ hidden: true }).where('id', '=', duplicate.standard.id).execute();
    assert.equal((await service.resolvePublicProductIdentity(identity))?.id, String(standard.id));
  });

  test('all public metadata paths expose the SQL platform group including canonical overrides', async () => {
    for (const [family, product, platform, platformGroup] of [
      ['google', 'email', 'Google', 'email'],
      ['network', 'ip', 'Claude', 'ip'],
      ['software', 'email', 'Google', 'other'],
      ['anthropic', 'claude', 'Claude', 'anthropic'],
      ['youtube', 'youtube', 'YouTube', 'other'],
    ]) {
      const sample = await fixture(`group-${platformGroup}`);
      await database.updateTable('standard_products').set({
        canonical_platform: family, canonical_family: family, canonical_product: product, platform,
        aliases: ['标准商品别名'],
      }).where('id', '=', sample.standard.id).execute();
      if (family === 'anthropic' && product === 'claude') {
        const source = await database.selectFrom('products').selectAll().where('id', '=', sample.source.id).executeTakeFirstOrThrow();
        await database.updateTable('products').set({ membership_features: jsonb(buildMembershipFeatures([], await withMembershipSource(database, source), [], 'account') as unknown as JsonValue) })
          .where('id', '=', sample.source.id).execute();
      }
      const identity = { ...sample.identity, platform: family, product };
      const resolved = await service.resolvePublicProductIdentity(identity);
      assert.equal(resolved?.platformGroup, platformGroup);
      assert.equal((await service.getProduct(String(sample.standard.id)))?.platformGroup, platformGroup);
      assert.equal((await service.getProducts()).items.find(item => item.id === String(sample.standard.id))?.platformGroup, platformGroup);
      for (const metadata of [resolved, await service.getProduct(String(sample.standard.id)),
        (await service.getProducts()).items.find(item => item.id === String(sample.standard.id))]) {
        for (const name of ['Fictional product', `${family} ${product} pro`, '标准商品别名']) {
          assert.ok(metadata?.identityNames?.includes(name), name);
        }
        if (family === 'google' && product === 'email') assert.ok(metadata?.identityNames?.includes('Google 邮箱 Pro'));
      }
      await database.insertInto('offers').values({
        product_id: sample.source.id, price: '10.00', settlement_price: '10.00',
        settlement_quantity: 1, settlement_total_amount: '10.00', currency: 'CNY',
        idempotency_key: `group-${sample.standard.id}`, captured_at: now, settlement_verified_at: now,
        settlement_payment_method: 'alipay', stock_available: true, is_stale: false,
      }).execute();
      const page = await service.getCatalog({
        standardProductId: String(sample.standard.id), platform: platformGroup,
        detailKind: 'offers', detailPageSize: 20, currency: 'CNY',
      });
      const detail = page.items[0]?.detail;
      assert.ok(detail?.kind === 'offers');
      assert.ok(resolved);
      assert.equal(selectCandidates(detail.entries.map(offer => ({
        standardProduct: resolved, offer, capabilityEvidence: [],
      })), {
        purpose: null, platform: platformGroup, budget: null, requiredTags: [], preferences: [],
      }, now).length, 1);
    }
  });

  test('preserves hidden, verification, merge, publication, shop and source visibility boundaries', async () => {
    const { identity, standard, shop, source } = await fixture('visibility');
    for (const patch of [{ hidden: true }, { verification_state: 'provisional' }, { verification_state: 'quarantined' }] as const) {
      await database.updateTable('standard_products').set(patch).where('id', '=', standard.id).execute();
      assert.equal(await service.resolvePublicProductIdentity(identity), null);
      await database.updateTable('standard_products').set({ hidden: false, verification_state: 'verified' }).where('id', '=', standard.id).execute();
    }
    const target = await fixture('merge-target');
    await database.updateTable('standard_products').set({ merged_into_id: target.standard.id }).where('id', '=', standard.id).execute();
    assert.equal(await service.resolvePublicProductIdentity(identity), null);
    await database.updateTable('standard_products').set({ merged_into_id: null }).where('id', '=', standard.id).execute();
    for (const publication_state of ['provisional', 'quarantined'] as const) {
      await database.updateTable('standard_product_members').set({ publication_state }).where('product_id', '=', source.id).execute();
      assert.equal(await service.resolvePublicProductIdentity(identity), null);
    }
    await database.updateTable('standard_product_members').set({ publication_state: 'published' }).where('product_id', '=', source.id).execute();
    for (const patch of [{ enabled: false }, { deleted_at: now }]) {
      await database.updateTable('shops').set(patch).where('id', '=', shop.id).execute();
      assert.equal(await service.resolvePublicProductIdentity(identity), null);
      await database.updateTable('shops').set({ enabled: true, deleted_at: null }).where('id', '=', shop.id).execute();
    }
    await database.updateTable('products').set({ deleted_at: now }).where('id', '=', source.id).execute();
    assert.equal(await service.resolvePublicProductIdentity(identity), null);
    await database.updateTable('products').set({ deleted_at: null }).where('id', '=', source.id).execute();
    assert.ok(await service.resolvePublicProductIdentity(identity));
  });

  test('stale and out-of-stock references remain available but hidden shops do not', async () => {
    const { standard, shop, source } = await fixture('reference');
    await database.insertInto('offers').values({ product_id: source.id, price: '10.00', currency: 'CNY',
      idempotency_key: 'old-reference', captured_at: new Date('2020-01-01T00:00:00Z'),
      stock_available: false, is_stale: true }).execute();
    const query = { standardProductId: String(standard.id), currency: 'CNY' };
    const offers = await service.getReferenceOffers(query);
    assert.equal(offers.length, 1);
    assert.equal(offers[0]?.price, '10.00');
    assert.equal(offers[0]?.inStock, false);
    assert.equal(offers[0]?.stale, true);
    await database.updateTable('shops').set({ enabled: false }).where('id', '=', shop.id).execute();
    assert.deepEqual(await service.getReferenceOffers(query), []);
    await database.updateTable('shops').set({ enabled: true }).where('id', '=', shop.id).execute();
    await database.updateTable('standard_product_members').set({ publication_state: 'quarantined' }).where('product_id', '=', source.id).execute();
    assert.deepEqual(await service.getReferenceOffers(query), []);
  });

  test('real catalog offers never combine one price with another SKU duration', async () => {
    const { identity, standard, shop, source } = await fixture('offers');
    const covered = await database.insertInto('products').values({
      shop_id: shop.id, external_id: 'covered', name: 'Covered fictional source', spec: 'monthly', content_changed_at: now,
      url: 'https://offers.invalid/covered', normalized_key: 'covered',
    }).returning('id').executeTakeFirstOrThrow();
    await database.insertInto('standard_product_members').values({
      standard_product_id: standard.id, product_id: covered.id, publication_state: 'published',
    }).execute();
    await database.insertInto('product_tags').values([
      { product_id: source.id, name: 'sms_verification', value: jsonb('verified') },
      { product_id: covered.id, name: 'sms_verification', value: jsonb('verified') },
      { product_id: covered.id, name: 'duration', value: jsonb(30) },
    ]).execute();
    await database.insertInto('offers').values([
      { product_id: source.id, price: '5.00', settlement_price: '5.00', idempotency_key: 'cheap' },
      { product_id: covered.id, price: '20.00', settlement_price: '20.00', idempotency_key: 'covered' },
    ].map(offer => ({
      ...offer, currency: 'CNY', settlement_quantity: 1, settlement_total_amount: offer.price, captured_at: now,
      settlement_verified_at: now, settlement_payment_method: 'alipay', stock_available: true, is_stale: false,
    }))).execute();
    const standardProduct = await service.resolvePublicProductIdentity(identity);
    assert.ok(standardProduct);
    const detail = { entries: await service.getReferenceOffers({ standardProductId: standardProduct.id, currency: 'CNY' }) };
    assert.equal(detail.entries.length, 2);
    const needs = {
      purpose: null, platform: null, budget: { amount: '10.00', currency: 'CNY', basis: 'purchase' as const },
      requiredTags: [{ name: 'sms_verification', value: 'verified' }, { name: 'duration', value: 30 }], preferences: [],
    };
    const before = structuredClone(needs);
    assert.deepEqual(selectCandidates(detail.entries.map(offer => ({
      standardProduct, offer, capabilityEvidence: [],
    })), needs, now), []);
    assert.deepEqual(needs, before);
    const [recommended] = selectCandidates(detail.entries.map(offer => ({
      standardProduct, offer, capabilityEvidence: [],
    })), { ...needs, budget: { ...needs.budget, amount: '20.00' } }, now);
    assert.equal(recommended?.offer.productId, String(covered.id));
    const page = await service.getCatalog({ standardProductId: standardProduct.id, currency: 'CNY', quantity: 1, tags: needs.requiredTags });
    const history = await service.getPriceHistory(standardProduct.id, undefined, 'CNY', { quantity: 1, tag: needs.requiredTags });
    assert.equal(page.items[0]?.minPrice, '20.00');
    assert.equal(recommended.offer.price, page.items[0].minPrice);
    assert.deepEqual(history?.points.map(point => [point.productId, point.price]), [[recommended.offer.productId, recommended.offer.price]]);
  });

  test('JSONB tags keep numeric days and same-name OR while settlement evidence prevents false single-item bulk quotes', async () => {
    for (const [bulk, quantity, verified, eligible] of [
      ['supported', 1, true, true], ['required', 1, true, false], ['bundle', 1, true, false],
      ['supported', 10, true, false], ['supported', 10, false, false],
    ] as const) {
      const { identity, standard, source } = await fixture(`bulk-${bulk}-${quantity}-${verified}`);
      await database.insertInto('product_tags').values([
        { name: 'duration', value: jsonb(30) }, { name: 'region', value: jsonb('jp') },
        { name: 'access_channel', value: jsonb('api') }, { name: 'supported_client', value: jsonb('sub2api') },
        { name: 'bulk_purchase', value: jsonb(bulk) }, { name: 'warranty_terms', value: jsonb('保订阅30天，封号不保') },
      ].map(tag => ({ product_id: source.id, ...tag }))).execute();
      await database.insertInto('offers').values({
        product_id: source.id, price: '5.00', settlement_price: '5.00', currency: 'CNY',
        settlement_quantity: quantity, settlement_total_amount: String(quantity * 5),
        settlement_verified_at: now, settlement_payment_method: 'alipay',
        captured_at: now, stock_available: true, is_stale: !verified, idempotency_key: `bulk-${source.id}`,
      }).execute();
      const requiredTags = [{ name: 'duration', value: 30 }, { name: 'region', value: 'us' }, { name: 'region', value: 'jp' },
        { name: 'access_channel', value: 'web' }, { name: 'access_channel', value: 'api' },
        { name: 'supported_client', value: 'codex' }, { name: 'supported_client', value: 'sub2api' }];
      const offers = await service.getReferenceOffers({ standardProductId: String(standard.id), currency: 'CNY', tags: requiredTags });
      assert.equal(offers.length, 1);
      assert.deepEqual(await service.getReferenceOffers({ standardProductId: String(standard.id), currency: 'CNY',
        tags: [...requiredTags, { name: 'sms_verification', value: 'verified' }] }), [],
      'a different tag name remains a required constraint');
      assert.equal(offers[0]!.settlementQuantity, quantity, 'stale quantity must not default to one');
      assert.ok(offers[0]!.tags.some(tag => tag.name === 'duration' && tag.value === 30));
      assert.ok(!offers[0]!.tags.some(tag => tag.name === 'warranty_terms'), 'retired warranty tags must not enter reference offers');
      const standardProduct = await service.resolvePublicProductIdentity(identity);
      assert.ok(standardProduct);
      const needs = { purpose: null, platform: null, requiredTags, preferences: [],
        budget: { amount: '5.00', currency: 'CNY', basis: 'month' as const } };
      assert.equal(selectCandidates(offers.map(offer => ({ standardProduct, offer, capabilityEvidence: [] })), needs, now).length,
        eligible ? 1 : 0, `${bulk}/${quantity}/${verified}`);
    }
  });
});
