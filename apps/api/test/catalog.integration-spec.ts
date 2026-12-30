import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test, type TestContext } from 'node:test';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { createPostgresPool } from '../src/database/database.providers.js';
import type { DatabaseSchema } from '../src/database/types.js';
import { jsonb } from '../src/database/types.js';
import { migrateToLatest } from '../scripts/migrate.js';
import { CatalogRepository, encodeCatalogCursor, decodeCatalogCursor, type CatalogItem } from '../src/catalog/catalog.repository.js';
import { CatalogService, normalizeCatalogQuery } from '../src/catalog/catalog.service.js';
import { bumpCatalogVersion, CatalogVersionRepository } from '../src/catalog/catalog-version.repository.js';
import { createCache } from '../src/cache/cache.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { ProductReportsRepository } from '../src/product-reports/product-reports.repository.js';
import { ProductReportsService } from '../src/product-reports/product-reports.service.js';
import { assertCatalogPlan } from './fixtures/catalog-plan.js';
import { isFilterableProductTag } from '@price-comparison/catalog/product-tag-policy';
import { tagValueKey, type PurchaseTag, PURCHASE_ATTRIBUTE_DEFINITIONS } from '@price-comparison/catalog/purchase-attributes';
import { defaultQuotePolicy } from '../src/catalog/quote-policy.js';
import { mergeShopObservation, summarizeProductSales } from '../src/shops/shop-rating.js';
import { up as upgradeShopSalesRating, down as downgradeShopSalesRating } from '../src/database/migrations/073_shop_product_sales_rating_20261203.js';
import { publishCatalogBatch, publishNextCatalogChange } from '../src/catalog/catalog-projection.js';
import * as catalogScope from '../src/database/migrations/104_catalog_change_scope_20261227.js';
import * as shopEvents from '../src/database/migrations/108_catalog_shop_events_20261228.js';
import { up as addAntigravityAccount } from '../src/database/migrations/084_antigravity_account_20261216.js';
import { up as addClaudeInvitation } from '../src/database/migrations/111_claude_pro_trial_invitation_20261229.js';
import { up as projectClients, down as restoreClients } from '../src/database/migrations/087_client_evidence_20261217.js';
import { up as projectFeatures, down as restoreFeatures } from '../src/database/migrations/088_feature_evidence_20261217.js';
import { up as projectMinimum, down as restoreMinimum } from '../src/database/migrations/089_merchant_minimum_20261217.js';
import { up as projectPriceMinimum, down as restorePriceMinimum } from '../src/database/migrations/091_price_merchant_minimum_20261219.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { TEXT_REVIEW_VERSION } from '../src/shops/shop-text-review.js';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { up as addSoldCount, down as removeSoldCount } from '../src/database/migrations/072_offer_sold_count_20261203.js';
import { up as addSalesRanking, down as removeSalesRanking } from '../src/database/migrations/074_catalog_sales_ranking_20261203.js';
import * as confirmation from '../src/database/migrations/106_offer_confirmation_20261228.js';
import * as clocks from '../src/database/migrations/112_offer_clock_projection_20261229.js';
import * as deltas from '../src/database/migrations/113_offer_deltas_20261230.js';

const quotePolicy = { now: () => Date.now(), ttlMs: 3 * 3_600_000 };

function detailOffers(item: CatalogItem) {
  const detail = item?.detail;
  assert.ok(detail?.kind === 'offers');
  return detail.entries;
}

describe('catalog SQL read model', () => {
  let container: StartedPostgreSqlContainer | undefined;
  let adminPool: Pool;
  let database: Kysely<DatabaseSchema>;
  let schemaName: string;
  let repository: CatalogRepository;
  const statements: string[] = [];
  const publishChanges = async () => { while (await publishNextCatalogChange(database)) {} };
  const readPublished = async (input: Parameters<CatalogRepository['search']>[0]) => {
    await publishChanges();
    return repository.search(input);
  };
  let versions: CatalogVersionRepository;
  let shopOne: bigint;
  let standardOne: bigint;
  let standardTwo: bigint;
  let productOne: bigint;
  let productTwo: bigint;
  let productThree: bigint;

  before(async () => {
    if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    else {
      container = await new PostgreSqlContainer('postgres:16-alpine').start();
      process.env.DATABASE_URL = container.getConnectionUri();
    }
    schemaName = `task4_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
    adminPool = new Pool({ connectionString: process.env.DATABASE_URL });
    await adminPool.query(`create schema "${schemaName}"`);
    process.env.PG_SCHEMA = schemaName;
    const pool = createPostgresPool();
    database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }), log: event => { if (event.level === 'query') statements.push(event.query.sql); } });
    await migrateToLatest(database);
    repository = new CatalogRepository(database, quotePolicy);
    versions = new CatalogVersionRepository(database);
  });

  beforeEach(async context => {
    (context as TestContext).mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-10T03:00:00Z') });
    await database.deleteFrom('offers').execute();
    await database.deleteFrom('product_tags').execute();
    await database.deleteFrom('standard_product_members').execute();
    await database.deleteFrom('products').execute();
    await database.deleteFrom('standard_products').execute();
    await database.deleteFrom('shops').execute();
    await database.updateTable('catalog_cache_versions').set({ version: 1n }).where('id', '=', 1).execute();

    const shop = await database.insertInto('shops').values({
      platform: 'alpha', protocol: 'catalog-json-v1', url: 'https://catalog-shop.invalid', name: 'Catalog shop', enabled: true,
      last_fetch_at: null, last_error: null, deleted_at: null,
    }).returning('id').executeTakeFirstOrThrow();
    shopOne = shop.id;
    const standards = await database.insertInto('standard_products').values([
      { name: 'Widget One', platform: 'Alpha', sort_order: 1n, verification_state: 'verified' },
      { name: 'Widget Two', platform: 'Alpha', sort_order: 2n, verification_state: 'verified' },
    ]).returning('id').execute();
    standardOne = standards[0]!.id;
    standardTwo = standards[1]!.id;
    const products = await database.insertInto('products').values([
      { shop_id: shop.id, external_id: 'one', name: 'Widget One source', spec: 'large', source_category: '', source_data: jsonb({}), normalized_key: 'widget-one', url: 'https://catalog.invalid/one', image_url: null, updated_at: new Date(), deleted_at: null, standardization_locked: false },
      { shop_id: shop.id, external_id: 'two', name: 'Widget Two source', spec: 'small', source_category: '', source_data: jsonb({}), normalized_key: 'widget-two', url: 'https://catalog.invalid/two', image_url: null, updated_at: new Date(), deleted_at: null, standardization_locked: false },
      { shop_id: shop.id, external_id: 'three', name: 'Hidden source', spec: 'x', source_category: '', source_data: jsonb({}), normalized_key: 'hidden', url: 'https://catalog.invalid/three', image_url: null, updated_at: new Date(), deleted_at: null, standardization_locked: false },
    ]).returning('id').execute();
    productOne = products[0]!.id;
    productTwo = products[1]!.id;
    productThree = products[2]!.id;
    await database.insertInto('standard_product_members').values([
      { standard_product_id: standardOne, product_id: productOne, created_at: new Date() },
      { standard_product_id: standardTwo, product_id: productTwo, created_at: new Date() },
      { standard_product_id: standardOne, product_id: productThree, created_at: new Date() },
    ]).execute();
    await database.insertInto('product_tags').values([
      { product_id: productOne, name: 'supported_client', value: jsonb('red') },
      { product_id: productOne, name: 'usage_warranty', value: jsonb('首登') },
      { product_id: productTwo, name: 'supported_client', value: jsonb('red') },
    ]).execute();
    await database.insertInto('offers').values([
      { idempotency_key: 'one-old', product_id: productOne, price: '20.00', currency: 'CNY', captured_at: new Date('2026-09-10T00:00:00Z'), is_stale: false, stock_available: true },
      { idempotency_key: 'one-new', product_id: productOne, price: '10.00', currency: 'CNY', captured_at: new Date('2026-09-10T01:00:00Z'), is_stale: false, stock_available: true },
      { idempotency_key: 'two-stale', product_id: productTwo, price: '5.00', currency: 'CNY', captured_at: new Date('2026-09-10T01:00:00Z'), is_stale: true, stock_available: true },
      { idempotency_key: 'two-visible', product_id: productTwo, price: '6.00', currency: 'CNY', captured_at: new Date('2026-09-10T02:00:00Z'), is_stale: false, stock_available: true },
      { idempotency_key: 'three-old', product_id: productThree, price: '4.00', currency: 'CNY', captured_at: new Date('2026-09-10T01:00:00Z'), is_stale: false, stock_available: true },
      { idempotency_key: 'three-out', product_id: productThree, price: '3.00', currency: 'CNY', captured_at: new Date('2026-09-10T01:00:00Z'), is_stale: false, stock_available: false },
    ].map(offer => ({ ...offer, settlement_price: offer.price, settlement_quantity: 1, settlement_total_amount: offer.price, settlement_verified_at: offer.captured_at, settlement_payment_method: 'alipay' }))).execute();
    await publishChanges();
  });

  after(async () => {
    await database?.destroy();
    if (adminPool && schemaName) {
      await adminPool.query(`drop schema if exists "${schemaName}" cascade`);
      await adminPool.end();
    }
    await container?.stop();
    delete process.env.PG_SCHEMA;
  });

  test('all quotes group equal names across shops before pagination and expand within the filtered standard', async () => {
    const shop = await database.insertInto('shops').values({ name: 'Another shop', platform: 'alpha', protocol: 'catalog-json-v1',
      url: 'https://another-shop.invalid', enabled: true }).returning('id').executeTakeFirstOrThrow();
    await database.updateTable('products').set({ name: 'ＷＩＤＧＥＴ   one source', shop_id: shop.id }).where('id', '=', productThree).execute();
    await database.updateTable('offers').set({ stock_available: true }).where('idempotency_key', '=', 'three-out').execute();
    await database.updateTable('standard_product_members').set({ standard_product_id: standardOne }).where('product_id', '=', productTwo).execute();
    const base = { tags: [], limit: 1, standardProductId: String(standardOne), detailKind: 'offers' as const };
    const grouped = { ...base, groupByName: true as const, detailPageSize: 1 };
    const first = (await readPublished(grouped)).items[0]!;
    assert.equal(first.productCount, 3);
    assert.equal(first.detail?.total, 2);
    const [winner] = detailOffers(first);
    assert.equal(winner?.productId, String(productThree));
    assert.equal(winner?.sameNameCount, 2);
    const next = (await repository.search({ ...grouped, detailPage: 1 })).items[0]!;
    assert.deepEqual(detailOffers(next).map(offer => offer.productId), [String(productTwo)]);
    for (const offerSort of ['price', 'priceDesc', 'sales', 'updated'] as const) {
      const scope = { ...base, offerSort, sameNameAs: winner!.productId };
      const expanded = (await repository.search(scope)).items[0]!;
      assert.equal(expanded.detail?.total, 2);
      const all = detailOffers((await repository.search({ ...base, offerSort })).items[0]!);
      assert.deepEqual(detailOffers(expanded), all.filter(offer => offer.productId !== String(productTwo)));
      const rows = detailOffers((await repository.search({ ...grouped, offerSort, detailPageSize: 2 })).items[0]!);
      assert.equal(rows.find(offer => offer.sameNameCount === 2)?.productId, detailOffers(expanded)[0]?.productId);
    }
    const filtered = (await repository.search({ ...grouped, priceMin: '8' })).items[0]!;
    assert.equal(filtered.detail?.total, 1);
    assert.equal(detailOffers(filtered)[0]?.sameNameCount, 1);
    assert.deepEqual((await repository.search({ ...base, sameNameAs: '999999999' })).items, []);
  });

  test('elapsed capture time retains quotes while explicit stock updates remove them', async context => {
    const before = await readPublished({ tags: [], limit: 20 });
    context.mock.timers.tick(7 * 86_400_000);
    const after = await readPublished({ tags: [], limit: 20 });
    assert.deepEqual(after.items, before.items);
    assert.equal(after.nextExpiryAt, null);
    assert.equal(after.items[0]?.offers[0]?.inventoryExpiresAt, null);
    await database.updateTable('offers').set({ stock_available: false }).where('product_id', '=', productOne).execute();
    assert.deepEqual((await readPublished({ tags: [], limit: 20 })).items.map(item => item.id), [String(standardTwo)]);
  });

  test('order warnings exclude the cheapest SKU across published prices, details and references', async () => {
    const query = { tags: [], limit: 20, standardProductId: String(standardOne) };
    const minimum = async () => (await readPublished(query)).items[0]?.minPrice;
    await database.updateTable('offers').set({ stock_available: true }).where('idempotency_key', '=', 'three-out').execute();
    assert.equal(await minimum(), '3.00');
    await database.updateTable('products').set({ source_description: '<p style="text-align: left; line-height: 1.5;">不要下单，具体类型与库存以下方为准</p>' })
      .where('id', '=', productThree).execute();
    assert.equal(await minimum(), '10.00');
    assert.deepEqual(detailOffers((await repository.search({ ...query, detailKind: 'offers' })).items[0]!)
      .map(offer => offer.productId), [String(productOne)]);
    assert.deepEqual((await repository.referenceOffers(query)).map(offer => offer.productId), [String(productOne)]);
    await database.updateTable('offers').set({ sold_count: 999 }).where('idempotency_key', '=', 'three-out').execute();
    assert.equal(await minimum(), '10.00');
    await database.updateTable('products').set({ source_description: '正常发货', deleted_at: null, deletion_source: null }).where('id', '=', productThree).execute();
    assert.equal(await minimum(), '3.00');
  });

  test('order warnings distinguish unconditional prohibitions from buyer restrictions and instructions', async () => {
    for (const [description, blocked] of [
      ['不要下单', true], ['<p>请 <b>勿</b> 下&nbsp;单！</p>', true], ['此链接禁止购买', true],
      ['【勿拍】测试专用', true], ['暂时不要拍下', true], ['仅供展示，下单不发货', true],
      ['仅作展示，请不要下单！', true], ['测试商品，请勿下单', true], ['不要下单不要下单', true],
      ['反代教程【不要下单，直接点开看就行】', true], ['开票提前联系；不要直接下单', false],
      ['不<b>要</b> 下 单', true], ['谷歌欠费不冲！不要买！会顶掉', false],
      ['请勿直接下单，先联系客服', false], ['不会用请勿下单！', false], ['注册Claude不要下单', false],
      ['账号现有Plus / Team / Pro订阅，请勿下单。', false], ['已开通 Plus 的账号请勿下单', false],
      ['介意勿拍，支持自动发货', false], ['请勿重复下单', false], ['不要下单后催发货', false],
      ['不符合条件，请不要下单', false], ['请勿购买其他套餐', false],
    ] as const) {
      await database.updateTable('products').set({ source_description: description, deleted_at: null, deletion_source: null }).where('id', '=', productOne).execute();
      const offer = await database.selectFrom('catalog_read_offers').select('product_id').where('product_id', '=', productOne).executeTakeFirst();
      assert.equal(!offer, blocked, description);
    }
    for (const warning of [{ name: '测试链接【勿拍】' }, { spec: '请勿购买' }, { source_data: jsonb({ evidence: '禁止下单' }) }]) {
      await database.updateTable('products').set({ name: '正常商品', spec: '', source_description: '', deleted_at: null, deletion_source: null, ...warning })
        .where('id', '=', productOne).execute();
      const price = await database.selectFrom('catalog_read_offer_prices').select('product_id').where('product_id', '=', productOne).executeTakeFirst();
      assert.equal(price, undefined);
    }
  });

  test('estimated settlement amounts remain usable without claiming actual verification', async () => {
    await database.updateTable('offers').set({
      settlement_price: '10.40', settlement_total_amount: '10.40', settlement_payment_method: '支付价（预估：售价加4%）', settlement_kind: 'estimated',
    }).where('product_id', '=', productOne).execute();
    const page = await readPublished({ tags: [], limit: 20 });
    const offer = page.items.find(item => item.id === String(standardOne))!.offers[0]!;
    assert.equal(offer.price, '10.40');
    assert.equal(offer.priceStatus, 'estimated');
    assert.equal(offer.priceVerifiedAt, null);
    assert.equal(offer.paymentMethod, '支付价（预估：售价加4%）');
    const detail = await readPublished({ tags: [], standardProductId: String(standardOne), detailKind: 'offers', limit: 20 });
    assert.equal(detailOffers(detail.items[0]!)[0]!.priceStatus, 'estimated');
    const reference = (await repository.referenceOffers({ tags: [], limit: 50, standardProductId: String(standardOne) }))
      .find(item => item.productId === String(productOne))!;
    assert.equal(reference.price, '10.40');
    assert.equal(reference.priceStatus, 'estimated');
    assert.equal(reference.priceVerifiedAt, null);
  });

  test('stock quantities follow the latest quote in previews, details and references', async () => {
    await database.updateTable('offers').set({ stock_quantity: 99 }).where('idempotency_key', '=', 'one-old').execute();
    await database.updateTable('offers').set({ stock_quantity: 16 }).where('idempotency_key', '=', 'one-new').execute();
    for (const detailKind of [undefined, 'offers', 'shops'] as const) {
      const item = (await readPublished({ tags: [], limit: 20, standardProductId: String(standardOne), detailKind })).items[0]!;
      assert.equal(item.offers[0]?.stockQuantity, 16);
      if (item.detail?.kind === 'offers') assert.equal(item.detail.entries[0]?.stockQuantity, 16);
      if (item.detail?.kind === 'shops') assert.equal(item.detail.entries[0]?.offer.stockQuantity, 16);
    }
    const references = await repository.referenceOffers({ tags: [], limit: 20, standardProductId: String(standardOne) });
    assert.equal(references.find(offer => offer.productId === String(productOne))?.stockQuantity, 16);
    await database.updateTable('offers').set({ stock_quantity: null }).where('idempotency_key', '=', 'one-new').execute();
    assert.equal((await readPublished({ tags: [], limit: 20, standardProductId: String(standardOne) })).items[0]?.offers[0]?.stockQuantity, null);
  });

  test('product sales follow the latest quote and refresh on sales-only changes', async () => {
    await database.updateTable('offers').set({ sold_count: 999 }).where('idempotency_key', '=', 'one-old').execute();
    for (const count of [1234, 12, 0, null]) {
      await database.updateTable('offers').set({ sold_count: count }).where('idempotency_key', '=', 'one-new').execute();
      for (const detailKind of [undefined, 'offers', 'shops'] as const) {
        const item = (await readPublished({ tags: [], limit: 20, standardProductId: String(standardOne), detailKind })).items[0]!;
        assert.equal(item.offers[0]?.soldCount, count);
        if (item.detail?.kind === 'offers') assert.equal(item.detail.entries[0]?.soldCount, count);
        if (item.detail?.kind === 'shops') assert.equal(item.detail.entries[0]?.offer.soldCount, count);
      }
      const references = await repository.referenceOffers({ tags: [], limit: 20, standardProductId: String(standardOne) });
      assert.equal(references.find(offer => offer.productId === String(productOne))?.soldCount, count);
    }
    for (const sold_count of [-1, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(database.updateTable('offers').set({ sold_count }).where('idempotency_key', '=', 'one-new').execute());
    }
  });

  test('sales migration upgrades existing quotes and supports rollback without changing inventory', async () => {
    await database.updateTable('offers').set({ stock_quantity: 16 }).where('idempotency_key', '=', 'one-new').execute();
    const definitions = async () => (await sql<{ definition: string }>`
      select pg_get_functiondef(signature::regprocedure) as definition
      from unnest(array['refresh_catalog_read_offers(bigint[])', 'catalog_read_offers_offers_changed()']) signature
      order by signature`.execute(database)).rows;
    const original = await definitions();
    await deltas.down(database);
    await clocks.down(database);
    await confirmation.down(database);
    await removeSalesRanking(database as Kysely<unknown>);
    await removeSoldCount(database as Kysely<unknown>);
    await database.updateTable('offers').set({ stock_quantity: 17 }).where('idempotency_key', '=', 'one-new').execute();
    await addSoldCount(database as Kysely<unknown>);
    await addSalesRanking(database as Kysely<unknown>);
    await confirmation.up(database);
    await clocks.up(database);
    await deltas.up(database);
    assert.deepEqual(await definitions(), original);
    const item = (await readPublished({ tags: [], limit: 20, standardProductId: String(standardOne) })).items[0]!;
    assert.equal(item.offers[0]?.stockQuantity, 17);
    assert.equal(item.offers[0]?.soldCount, null);
  });

  test('quote sorting preserves standard order and independently retains the minimum price', async () => {
    await database.updateTable('offers').set({ sold_count: 10 }).where('idempotency_key', '=', 'one-new').execute();
    await database.updateTable('offers').set({ sold_count: 9999 }).where('idempotency_key', '=', 'two-visible').execute();
    await database.updateTable('offers').set({ stock_available: true, price: '30', settlement_price: '30',
      settlement_total_amount: '30', sold_count: 100, captured_at: new Date('2026-09-10T02:00:00Z') })
      .where('idempotency_key', '=', 'three-out').execute();
    for (const offerSort of ['price', 'priceDesc', 'updated', 'sales'] as const) {
      const query = { offerSort, tags: [], limit: 1 };
      const first = await readPublished(query);
      assert.equal(first.items[0]?.id, String(standardOne));
      assert.equal(first.items[0]?.offers[0]?.productId, String(offerSort === 'price' ? productOne : productThree));
      assert.equal(first.items[0]?.minPrice, '10.00');
      if (offerSort !== 'price') assert.equal(first.items[0]?.minOffer?.productId, String(productOne));
      const next = await readPublished({ ...query, cursor: first.nextCursor });
      assert.equal(next.items[0]?.id, String(standardTwo));
      assert.equal(next.nextCursor, undefined);
    }
    const obsoleteCursor = Buffer.from(JSON.stringify({ v: 3, s: '1', sp: String(standardOne), order: 'sales', k: '-100' })).toString('base64url');
    assert.throws(() => decodeCatalogCursor(obsoleteCursor), { code: 'INVALID_CURSOR' });
  });

  test('minimum quote retains its rating outside the sorted four-shop preview', async () => {
    for (let index = 0; index < 4; index++) {
      const shop = await database.insertInto('shops').values({ name: `Sales ${index}`, platform: 'alpha',
        url: `https://sales-${index}.invalid` }).returning('id').executeTakeFirstOrThrow();
      const product = await addSku(shop.id, `popular-${index}`, String(20 + index));
      await database.updateTable('offers').set({ sold_count: 100 + index }).where('product_id', '=', product).execute();
    }
    await publishChanges();
    await sql`update catalog_shop_ratings set score = 42 where shop_id = ${shopOne}`.execute(database);
    const item = (await repository.search({ standardProductId: String(standardOne), offerSort: 'sales', tags: [], limit: 1 })).items[0]!;
    assert.equal(item.offers.length, 4);
    assert.ok(item.offers.every(offer => offer.shopId !== String(shopOne)));
    assert.equal(item.minOffer?.productId, String(productOne));
    assert.equal(Number(item.minOffer?.shopScore), 42);
  });

  test('sales ranking orders all quote details and picks each shop highest-selling product', async () => {
    await database.updateTable('offers').set({ sold_count: 10 }).where('idempotency_key', '=', 'one-new').execute();
    await database.updateTable('offers').set({ stock_available: true, price: '30', settlement_price: '30',
      settlement_total_amount: '30', sold_count: 100 }).where('idempotency_key', '=', 'three-out').execute();
    for (const detailKind of ['offers', 'shops'] as const) {
      const query = { tags: [], limit: 20, standardProductId: String(standardOne), offerSort: 'sales', detailKind, detailPageSize: 1 } as const;
      const item = (await readPublished(query)).items[0]!;
      const entry = item.detail!.entries[0]!;
      assert.equal(('offer' in entry ? entry.offer : entry).productId, String(productThree));
      assert.equal(item.minPrice, '10.00');
      if (detailKind === 'offers') {
        const next = (await readPublished({ ...query, detailPage: 1 })).items[0]!;
        assert.equal(detailOffers(next)[0]?.productId, String(productOne));
      }
    }
  });

  test('published sales previews fetch full quote payloads only after selecting winners and the minimum', async () => {
    for (let merchant = 0; merchant < 3; merchant++) {
      const shop = await database.insertInto('shops').values({ name: `Sales plan ${merchant}`, platform: 'alpha',
        url: `https://sales-plan-${merchant}.invalid` }).returning('id').executeTakeFirstOrThrow();
      for (let sku = 0; sku < 8; sku++) {
        const id = await addSku(shop.id, `plan-${merchant}-${sku}`, String(20 + merchant * 8 + sku));
        await database.updateTable('offers').set({ sold_count: sku }).where('product_id', '=', id).execute();
      }
    }
    await publishChanges();
    const query = { standardProductId: String(standardOne), offerSort: 'sales', tags: [], limit: 1 } as const;
    const item = (await repository.search(query)).items[0]!;
    assert.equal(item.offers.length, 4);
    assert.equal(item.minOffer?.productId, String(productOne));
    const plan: any = await repository.explain(query);
    let payloadRows = 0;
    const walk = (node: any) => {
      if (node['Relation Name'] === 'catalog_read_offers') {
        payloadRows += node['Actual Rows'] * node['Actual Loops'];
      }
      for (const child of node.Plans ?? []) walk(child);
    };
    walk(plan[0].Plan);
    assert.ok(payloadRows <= 5, `four preview quotes and one minimum need at most five payloads, read ${payloadRows}`);
  });

  test('sales winners remain current before publication and while new summaries await backfill', async () => {
    await database.updateTable('offers').set({ sold_count: 10 }).where('idempotency_key', '=', 'one-new').execute();
    await database.updateTable('offers').set({ stock_available: true, price: '30', settlement_price: '30',
      settlement_total_amount: '30', sold_count: 100 }).where('idempotency_key', '=', 'three-out').execute();
    const query = { standardProductId: String(standardOne), offerSort: 'sales', tags: [], limit: 1 } as const;
    assert.equal((await readPublished(query)).items[0]?.offers[0]?.productId, String(productThree));
    await database.updateTable('offers').set({ sold_count: 200 }).where('idempotency_key', '=', 'one-new').execute();
    const unpublished = await repository.search(query);
    assert.equal(unpublished.items[0]?.offers[0]?.productId, String(productOne));
    assert.deepEqual(await readPublished(query), unpublished);
    await clocks.down(database);
    await removeSalesRanking(database as Kysely<unknown>);
    await addSalesRanking(database as Kysely<unknown>);
    await clocks.up(database);
    assert.deepEqual(await repository.search(query), unpublished);
    assert.deepEqual(await readPublished(query), unpublished);
  });

  test('live sales selection keeps zero, exact prices and bigint identity tie-breaks', async () => {
    await publishChanges();
    const lower = 9007199254740992n, higher = lower + 1n;
    for (const id of [higher, lower]) {
      await database.insertInto('products').values({ id, shop_id: shopOne, external_id: `large-${id}`,
        name: 'Exact sales tie', normalized_key: `large-${id}`, url: `https://catalog-shop.invalid/${id}` }).execute();
      await database.insertInto('standard_product_members').values({ standard_product_id: standardOne,
        product_id: id, publication_state: 'published', assignment_source: 'ai' }).execute();
      await database.insertInto('offers').values({ product_id: id, idempotency_key: `large-${id}`,
        price: '10.01', currency: 'CNY', captured_at: new Date(), stock_available: true, sold_count: 0 }).execute();
    }
    const query = { standardProductId: String(standardOne), offerSort: 'sales', tags: [], limit: 1 } as const;
    assert.equal((await repository.search(query)).items[0]?.offers[0]?.productId, String(lower));
    assert.equal((await readPublished(query)).items[0]?.offers[0]?.productId, String(lower));
    await database.updateTable('offers').set({ price: '10.02' }).where('product_id', '=', lower).execute();
    const changed = (await repository.search(query)).items[0]!;
    assert.equal(changed.offers[0]?.productId, String(higher));
    assert.equal(changed.offers[0]?.price, '10.01');
    assert.equal(changed.minOffer?.productId, String(productOne));
  });

  test('pending sales rankings include a newly published shop before summary refresh', async () => {
    await publishChanges();
    const shop = await database.insertInto('shops').values({ name: 'New sales leader', platform: 'alpha',
      url: 'https://new-sales-leader.invalid' }).returning('id').executeTakeFirstOrThrow();
    const product = await addSku(shop.id, 'new-sales-leader', '1');
    await database.updateTable('offers').set({ sold_count: 500 }).where('product_id', '=', product).execute();
    const query = { standardProductId: String(standardOne), offerSort: 'sales', tags: [], limit: 1 } as const;
    const pending = (await repository.search(query)).items[0]!;
    assert.equal(pending.offers[0]?.productId, String(product));
    assert.equal(pending.minOffer?.productId, String(product));
    assert.deepEqual((await readPublished(query)).items[0]?.offers, pending.offers);
  });

  test('global search matches Plus by standard identity, not merchant text or shop names', async () => {
    await database.updateTable('standard_products').set({ name: 'ChatGPT Plus' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ name: 'ChatGPT Go' }).where('id', '=', standardTwo).execute();
    await database.updateTable('shops').set({ name: 'Plus Store' }).where('id', '=', shopOne).execute();
    await database.updateTable('products').set({ spec: '不支持 Plus' }).where('id', '=', productTwo).execute();
    await database.insertInto('product_tags').values({ product_id: productTwo, name: 'access_channel', value: jsonb('api') }).execute();
    const service = new CatalogService(repository, createCache());
    for (const q of ['plus', 'ChatGPT Ｐｌｕｓ']) {
      const page = await service.getCatalog({ q });
      assert.deepEqual(page.items.map(item => item.id), [String(standardOne)]);
      assert.equal(page.offerTotal, 1);
      assert.ok(!(await service.getFacets({ q })).tagFacets.some(tag => tag.name === 'access_channel'));
      assert.equal((await service.getCatalog({ q, standardProductId: String(standardTwo) })).total, 0);
    }
  });

  test('Claude trial invitation migration adds one candidate without moving Pro offers', async () => {
    await database.updateTable('standard_products').set({ name: 'Claude Pro', platform: 'anthropic',
      canonical_family: 'anthropic', canonical_product: 'claude', canonical_tier: 'pro' }).where('id', '=', standardOne).execute();
    const version = async () => (await database.selectFrom('standardization_catalog_versions').select('version').executeTakeFirstOrThrow()).version;
    const before = await version();
    await addClaudeInvitation(database);
    await addClaudeInvitation(database);
    assert.equal(await version(), before + 1n);
    const rows = await database.selectFrom('standard_products').selectAll().where('canonical_product', '=', 'claude_pro_trial_invitation').execute();
    assert.equal(rows.length, 1);
    const invitation = rows[0]!;
    assert.equal(invitation.name, 'Claude Pro 试用邀请链接');
    assert.equal(invitation.standard_key, buildCanonicalStandardKey({ family: 'anthropic', product: 'claude_pro_trial_invitation', tier: 'standard' }));
    assert.ok(invitation.aliases.includes('Guest Pass'));
    assert.equal(invitation.verification_state, 'verified');
    assert.equal(await database.selectFrom('standard_product_members').select('product_id').where('standard_product_id', '=', invitation.id).executeTakeFirst(), undefined);
    assert.equal((await repository.search(normalizeCatalogQuery({ q: 'Guest Pass' }))).total, 0);
  });

  test('Antigravity account migration preserves quarantine and separates tutorials', async () => {
    await database.updateTable('standard_products').set({ name: 'Gemini 教程', canonical_family: 'google', canonical_product: 'gemini', canonical_tier: 'tutorial' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_product_members').set({ publication_state: 'quarantined' }).where('product_id', '=', productTwo).execute();
    await addAntigravityAccount(database);
    await addAntigravityAccount(database);
    const accounts = await database.selectFrom('standard_products').select(['id', 'name', 'standard_key']).where('canonical_product', '=', 'antigravity_account').execute();
    assert.equal(accounts.length, 1);
    const account = accounts[0]!;
    assert.equal(account.name, '反重力账号');
    assert.equal(account.standard_key, buildCanonicalStandardKey({ family: 'google', product: 'antigravity_account', tier: 'standard' }));
    const service = new CatalogService(repository, createCache());
    assert.equal((await service.getCatalog({ q: '反重力账号' })).total, 0);
    await database.updateTable('standard_product_members').set({ publication_state: 'published', standard_product_id: account.id }).where('product_id', '=', productTwo).execute();
    await publishChanges();
    assert.equal((await repository.search(normalizeCatalogQuery({ q: '反重力账号' }))).items[0]?.id, String(account.id));
    assert.equal((await service.getCatalog({ q: 'Anti Gravity 教程' })).items[0]?.id, String(standardOne));
    assert.equal((await service.getCatalog({ q: '反重力' })).total, 2);
  });

  test('Antigravity search separates services from confirmed Gemini support before pricing', async () => {
    await database.updateTable('standard_products').set({ name: 'Gemini Pro', canonical_family: 'google', canonical_product: 'gemini', canonical_tier: 'pro' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ name: 'Antigravity 激活服务', canonical_family: 'google', canonical_product: 'antigravity_activation_service', canonical_tier: 'standard' }).where('id', '=', standardTwo).execute();
    await database.updateTable('products').set({ name: 'Gemini Pro 支持反重力' }).where('id', '=', productOne).execute();
    for (const name of ['不包反重力', 'Antigravity 已封', '仅网页', '反重力', '不支持 Anti Gravity', '支持反重力 但反重力不可用']) {
      await addSku(shopOne, name, '1');
    }
    await publishChanges();
    const service = new CatalogService(repository, createCache());
    const tag = { name: 'supported_client', value: 'antigravity' };
    for (const q of ['反重力', 'Antigravity', 'Anti Gravity']) {
      const page = await service.getCatalog({ q });
      assert.equal(page.offerTotal, 2, q);
      assert.equal(page.items.find(item => item.id === String(standardTwo))?.name, '反重力激活服务');
      const gemini = page.items.find(item => item.id === String(standardOne))!;
      assert.equal(gemini.minPrice, '10.00');
      assert.ok(gemini.offers[0]!.tags.some(entry => entry.value === tag.value));
    }
    assert.equal((await service.getCatalog({ q: '反重力激活' })).items[0]?.id, String(standardTwo));
    assert.ok((await service.getFacets({ q: 'Gemini' })).tagFacets.some(entry => entry.value === tag.value));
    for (const query of [{ q: 'Gemini Pro 反重力' }, { q: '支持反重力' }, { tag }]) {
      assert.equal((await service.getCatalog(query)).offerTotal, 1);
    }
    const detail = await service.getCatalog({ tag, standardProductId: String(standardOne), detailKind: 'offers' });
    assert.deepEqual(detailOffers(detail.items[0]!).map(offer => offer.productId), [String(productOne)]);
    await database.updateTable('products').set({ spec: '不保证反重力' }).where('id', '=', productOne).execute();
    assert.equal((await repository.search({ tags: [tag], limit: 20 })).offerTotal, 0);
  });

  test('client evidence follows individual offers across unrelated products and updates', async () => {
    const service = new CatalogService(repository, createCache());
    const tag = { name: 'supported_client', value: 'codex' };
    const positive = await addSku(shopOne, '支持 Codex', '9');
    const reviewed = await addSku(shopOne, '套餐甲', '8', [tag]);
    for (const name of ['Codex', '支持 Codex 教程', '支持 CodexPro', '可能支持 Codex', '不支持 Codex']) {
      await addSku(shopOne, name, '1');
    }
    await addSku(shopOne, 'Codex 不可用', '1', [tag]);
    await publishChanges();
    for (const query of [{ q: '支持 Codex' }, { q: 'Codex' }, { tag }]) {
      const page = await service.getCatalog(query);
      assert.equal(page.offerTotal, 2);
      assert.equal(page.items[0]!.minPrice, '8.00');
    }
    await database.updateTable('products').set({ spec: '不保证支持 Codex' }).where('id', '=', reviewed).execute();
    const detail = await repository.search({ tags: [tag], limit: 20 });
    assert.equal(detail.offerTotal, 1);
    assert.equal(detail.items[0]!.offers[0]!.productId, String(positive));
  });

  test('rebuilding client evidence preserves reviewed tags and recorded purchase conditions', async () => {
    const custom = { name: 'supported_client', value: 'star.canvas+' };
    const source = await addSku(shopOne, '支持 Sub2API，不支持 star.canvas+', '9', [custom]);
    const tags = async () => (await database.selectFrom('catalog_product_facts').select('tags')
      .where('product_id', '=', source).executeTakeFirstOrThrow()).tags;
    const recorded = async () => (await sql`select purchase_tags from offer_price_history where product_id = ${source}`.execute(database)).rows;
    const expected = [{ name: 'supported_client', value: 'sub2api' }];
    assert.deepEqual(await tags(), expected);
    assert.deepEqual(await recorded(), [{ purchase_tags: expected }]);
    await restoreFeatures(database);
    await restoreClients(database);
    assert.deepEqual(await tags(), [custom]);
    await projectClients(database);
    await projectFeatures(database);
    assert.deepEqual(await tags(), expected);
    await database.updateTable('products').set({ name: '不支持 starXcanvas+', spec: '' }).where('id', '=', source).execute();
    assert.deepEqual(await tags(), [custom]);
    assert.deepEqual(await recorded(), [{ purchase_tags: expected }]);
  });

  test('checkout links keep payment, specification and tags fixed when cheaper alternatives arrive', async () => {
    const source = await addSku(shopOne, '独享', '29');
    const other = await addSku(shopOne, '独享卡付', '18');
    await database.updateTable('products').set({ spec: '独享' }).where('id', '=', other).execute();
    await database.updateTable('offers').set({ settlement_payment_method: 'card' }).where('product_id', '=', other).execute();
    await addSku(shopOne, '共享', '8');
    await publishChanges();
    const checkoutKey = (await sql<{ key: string }>`select encode(sha256(convert_to(
      jsonb_build_array('独享'::text, '[]'::jsonb, null, 'alipay'::text)::text, 'UTF8')), 'hex') as key`.execute(database)).rows[0]!.key;
    const query = { standardProductId: String(standardOne), quantity: '1', checkoutKey };
    const service = new CatalogService(repository, createCache());
    const page = await service.getCatalog(query);
    assert.equal(page.offerTotal, 1);
    assert.equal(page.items[0]?.minPrice, '29.00');
    assert.equal(page.items[0]?.offers[0]?.productId, String(source));
    assert.throws(() => normalizeCatalogQuery({ ...query, checkoutKey: 'bad' }), { code: 'INVALID_FILTER' });
    assert.throws(() => normalizeCatalogQuery({ ...query, quantity: undefined }), { code: 'INVALID_FILTER' });
    await database.updateTable('products').set({ spec: '共享' }).where('id', '=', source).execute();
    assert.equal((await repository.search(normalizeCatalogQuery(query))).offerTotal, 0);
  });

  test('merchant minimum backfills, updates and clears without a new quote or an identity change', async () => {
    await publishChanges();
    const minimum = async () => (await database.selectFrom('catalog_read_offers').select('merchant_minimum')
      .where('product_id', '=', productOne).executeTakeFirstOrThrow()).merchant_minimum;
    await restorePriceMinimum(database);
    await restoreMinimum(database);
    await sql`update products set source_data = source_data || '{"merchantMinimum":5}'::jsonb where id = ${productOne}`.execute(database);
    await projectMinimum(database);
    await projectPriceMinimum(database);
    const startingPrice = async () => (await readPublished({ tags: [], limit: 1 })).items[0]!.minPrice;
    assert.equal(await minimum(), 5);
    assert.equal(await startingPrice(), null);
    await sql`update products set source_data = source_data || '{"merchantMinimum":3}'::jsonb where id = ${productOne}`.execute(database);
    assert.equal(await minimum(), 3);
    assert.equal(await startingPrice(), null);
    await sql`update products set source_data = source_data - 'merchantMinimum' where id = ${productOne}`.execute(database);
    assert.equal(await minimum(), null);
    assert.equal(await startingPrice(), '10.00');
    await sql`update products set source_data = source_data || '{"merchantMinimum":"5"}'::jsonb where id = ${productOne}`.execute(database);
    assert.equal(await minimum(), null);
  });

  test('channel feature requirements are conjunctive and conflicting seller evidence wins', async () => {
    const feature = (value: string) => ({ name: 'supported_feature', value });
    const required = [feature('离线'), feature('多轨导出')];
    const source = await addSku(shopOne, '月卡 支持离线，支持多轨导出', '29', required);
    const bulk = await addSku(shopOne, '五份起购 支持离线，支持多轨导出', '19', required);
    await sql`update products set source_data = source_data || '{"merchantMinimum":5}'::jsonb where id = ${bulk}`.execute(database);
    await addSku(shopOne, '月卡 不支持离线，支持多轨导出', '15', required);
    await addSku(shopOne, '仅支持离线', '18', [required[0]!]);
    await addSku(shopOne, '离线 多轨导出', '8');
    await publishChanges();
    const service = new CatalogService(repository, createCache());
    const result = await service.getCatalog({ tags: required, quantity: '1' });
    assert.equal(result.offerTotal, 1);
    assert.equal(result.items[0]?.minPrice, '29.00');
    assert.equal(result.items[0]?.offers[0]?.productId, String(source));
    const assistant = await service.getReferenceOffers({ standardProductId: String(standardOne), tags: required, quantity: 1 });
    assert.deepEqual(assistant.map(offer => [offer.productId, offer.price]), [[String(source), '29']]);
    await database.updateTable('products').set({ spec: '多轨导出不可用' }).where('id', '=', source).execute();
    assert.equal((await repository.search({ tags: required, quantity: 1, limit: 20 })).offerTotal, 0);
  });

  test('only published, visible identities enter keyword and client searches', async () => {
    await database.updateTable('products').set({ name: '支持 CPA' }).where('id', '=', productOne).execute();
    async function assertVisible(expected: boolean) {
      await publishChanges();
      const service = new CatalogService(repository, createCache());
      for (const q of ['Widget One', 'CPA', '支持 CPA']) {
        const page = await service.getCatalog({ q });
        assert.deepEqual(page.items.map(item => item.id), expected ? [String(standardOne)] : [], q);
      }
      assert.equal((await service.getProducts()).items.some(item => item.id === String(standardOne)), expected);
    }
    await assertVisible(true);
    await database.updateTable('standard_product_members').set({ publication_state: 'provisional' }).where('standard_product_id', '=', standardOne).execute();
    await assertVisible(false);
    await database.updateTable('standard_product_members').set({ publication_state: 'published' }).where('standard_product_id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ hidden: true }).where('id', '=', standardOne).execute();
    await assertVisible(false);
    await database.updateTable('standard_products').set({ merged_into_id: standardTwo }).where('id', '=', standardOne).execute();
    await assertVisible(false);
  });

  test('current and legacy plan searches share the existing products and offers', async () => {
    await database.updateTable('standard_products').set({ name: 'Claude Max 20x', canonical_family: 'anthropic',
      canonical_product: 'claude', canonical_tier: 'max_20x' }).where('id', '=', standardOne).execute();
    for (const search of ['Claude Ultra', 'Claude Max 20x', 'Claude Ultra 10x']) {
      const page = await readPublished({ search, tags: [], limit: 20 });
      assert.deepEqual(page.items.map(item => item.id), [String(standardOne)], search);
      assert.equal(page.items[0]?.name, 'Claude Ultra');
      assert.equal(page.items[0]?.offers[0]?.productId, String(productOne));
    }
    await database.updateTable('standard_products').set({ name: 'Claude Team 5x', canonical_tier: 'team_5x' })
      .where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ name: 'ChatGPT Team 5x', canonical_family: 'openai',
      canonical_product: 'chatgpt', canonical_tier: 'team_5x' }).where('id', '=', standardTwo).execute();
    const premium = await readPublished({ search: 'Premium', tags: [], limit: 20 });
    assert.deepEqual(new Map(premium.items.map(item => [item.id, item.name])),
      new Map([[String(standardOne), 'Claude Team Premium'], [String(standardTwo), 'ChatGPT Premium']]));
    for (const search of ['ChatGPT Premium', 'ChatGPT Team 5x', 'ChatGPT Team 10x', 'ChatGPT Business Premium']) {
      const page = await readPublished({ search, tags: [], limit: 20 });
      assert.deepEqual(page.items.map(item => item.id), [String(standardTwo)], search);
      assert.equal(page.items[0]?.name, 'ChatGPT Premium');
      assert.equal(page.items[0]?.offers[0]?.productId, String(productTwo));
    }
  });

  async function addSku(shopId: bigint, externalId: string, price: string, tags: PurchaseTag[] = []) {
    const product = await database.insertInto('products').values({
      shop_id: shopId, external_id: externalId, name: `Widget ${externalId}`, spec: externalId,
      normalized_key: externalId, url: `https://catalog.invalid/${externalId}`, image_url: null, deleted_at: null,
    }).returning('id').executeTakeFirstOrThrow();
    await database.insertInto('standard_product_members').values({ standard_product_id: standardOne, product_id: product.id }).execute();
    if (tags.length) await database.insertInto('product_tags').values(tags.map(tag => ({ ...tag, value: jsonb(tag.value), product_id: product.id }))).execute();
    await database.insertInto('offers').values({
      idempotency_key: `sku-${product.id}`, product_id: product.id, price, captured_at: new Date(), currency: 'CNY',
      settlement_price: price === 'NaN' ? null : price, settlement_verified_at: price === 'NaN' ? null : new Date(), settlement_payment_method: price === 'NaN' ? null : 'alipay',
      settlement_quantity: price === 'NaN' ? null : 1, settlement_total_amount: price === 'NaN' ? null : price,
    }).execute();
    return product.id;
  }

  test('verified minimum ignores cheaper estimates and bulk without filtering offers', async () => {
    await sql`update offers set stock_available=true, settlement_kind='estimated' where idempotency_key='three-out'`.execute(database);
    const bulk = await addSku(shopOne, 'bulk-only', '1');
    await sql`update offers set settlement_quantity=5, settlement_total_amount=5 where product_id=${bulk}`.execute(database);
    const query = { tags: [], limit: 1, standardProductId: String(standardOne) } as const;
    for (const offerSort of ['price', 'sales', 'updated', 'priceDesc'] as const) {
      const item = (await readPublished({ ...query, offerSort, detailKind: 'offers', detailPageSize: 1 })).items[0]!;
      assert.equal(item.productCount, 3);
      assert.equal(item.minPrice, '10.00');
      if (offerSort === 'price') assert.equal(detailOffers(item)[0]!.price, '1');
      else assert.equal(item.minOffer?.productId, String(productOne));
    }
    assert.equal((await readPublished({ ...query, priceMax: '4' })).items[0]!.minPrice, null);
  });

  test('common price uses all filtered shops once before detail pagination and excludes estimates and bulk', async () => {
    await addSku(shopOne, 'duplicate', '11');
    for (const price of ['20', '30', '40', '50', '60', '70']) {
      const shop = await database.insertInto('shops').values({
        platform: 'alpha', url: `https://range-${price}.invalid`, name: `Shop ${price}`, enabled: true,
      }).returning('id').executeTakeFirstOrThrow();
      const id = await addSku(shop.id, `range-${price}`, price);
      if (price === '60') await sql`update offers set settlement_kind='estimated' where product_id=${id}`.execute(database);
      if (price === '70') await sql`update offers set settlement_quantity=2, settlement_total_amount=140 where product_id=${id}`.execute(database);
    }
    const query = { standardProductId: String(standardOne), detailKind: 'offers' as const, detailPageSize: 2, tags: [], limit: 1 };
    const detail = (await readPublished(query)).items[0]!.detail!;
    assert.equal(detail.entries.length, 2);
    assert.deepEqual(detail.commonPrice?.map(Number), [20, 40]);
    const cached = new CatalogRepository(database, quotePolicy);
    cached.commonPriceSource = (id, feature) => {
      assert.equal(id, query.standardProductId);
      assert.equal(feature, undefined);
      return sql`'["21.00","39.00"]'::jsonb`;
    };
    assert.deepEqual((await cached.search(query)).items[0]!.detail!.commonPrice, ['21.00', '39.00']);
    const filtered = await cached.search({ ...query, priceMax: '40' });
    assert.equal(filtered.items[0]!.detail!.commonPrice, null);
    cached.commonPriceSource = () => sql`null::jsonb`;
    assert.deepEqual((await cached.search(query)).items[0]!.detail!.commonPrice, detail.commonPrice);
    cached.commonPriceSource = () => sql`'null'::jsonb`;
    assert.equal((await cached.search(query)).items[0]!.detail!.commonPrice, null);
  });

  test('missing prepared results stay missing without doing work in a query', async () => {
    await sql`delete from catalog_read_shop_totals`.execute(database);
    const events = (await sql`select * from catalog_projection_changes`.execute(database)).rows;
    assert.equal((await repository.search({ tags: [], limit: 20 })).items.length, 0);
    assert.deepEqual((await sql`select * from catalog_projection_changes`.execute(database)).rows, events);
    assert.equal((await sql`select * from catalog_read_shop_totals`.execute(database)).rows.length, 0);
    await sql`insert into catalog_projection_changes (standard_product_id) values (${standardOne})`.execute(database);
    await publishChanges();
    assert.equal((await repository.search({ tags: [], limit: 20 })).items.length, 1);
  });

  test('offer removal, restoration and classification events target the affected shop', async () => {
    const check = async () => {
      const events = await sql`select distinct standard_product_id, affected_shop_id from catalog_projection_changes
        where standard_product_id is not null`.execute(database);
      assert.deepEqual(events.rows, [{ standard_product_id: standardOne, affected_shop_id: shopOne }]);
      await publishChanges();
    };
    await sql`delete from standard_product_members where product_id=${productOne}`.execute(database);
    await check();
    assert.equal((await sql`select 1 from catalog_read_shop_totals where standard_product_id=${standardOne}`.execute(database)).rows.length, 0);
    await database.insertInto('standard_product_members').values({ product_id: productOne, standard_product_id: standardOne }).execute();
    await check();
    await sql`insert into catalog_membership_kinds(product_id,kind,policy_version) values (${productOne},'account','test')`.execute(database);
    await check();
    await sql`update catalog_membership_kinds set kind='rental' where product_id=${productOne}`.execute(database);
    await check();
    await sql`delete from catalog_membership_kinds where product_id=${productOne}`.execute(database);
    await check();
    await sql`update products set standardization_revision=standardization_revision+1 where id=${productOne}`.execute(database);
    await check();
    await sql`update shops set url='https://updated.invalid' where id=${shopOne}`.execute(database);
    assert.deepEqual((await sql`select distinct affected_shop_id from catalog_projection_changes
      where standard_product_id is not null`.execute(database)).rows, [{ affected_shop_id: shopOne }]);
  });

  test('old pending work survives the shop scope migration as full refreshes', async () => {
    await clocks.down(database);
    await shopEvents.down(database);
    await catalogScope.down(database);
    await sql`update catalog_read_offer_prices set sold_count = 123 where product_id = ${productOne}`.execute(database);
    await catalogScope.up(database);
    await shopEvents.up(database);
    await clocks.up(database);
    const result = await sql`select standard_product_id, affected_shop_id, queued_at is not null as dated
      from catalog_projection_changes`.execute(database);
    assert.deepEqual(result.rows, [{ standard_product_id: standardOne, affected_shop_id: null, dated: true }]);
    await publishChanges();
  });

  test('one catalog transaction refreshes multiple pending standards but not unrelated ratings', async () => {
    await sql`delete from catalog_read_shop_totals`.execute(database);
    await sql`insert into catalog_projection_changes (standard_product_id) values (${standardOne}), (${standardTwo}), (${standardOne})`.execute(database);
    await sql`insert into catalog_projection_changes (shop_id) values (${shopOne})`.execute(database);
    assert.equal(await publishNextCatalogChange(database), true);
    assert.deepEqual((await sql`select shop_id from catalog_projection_changes`.execute(database)).rows, [{ shop_id: shopOne }]);
    assert.deepEqual((await sql`select standard_product_id from catalog_read_shop_totals order by 1`.execute(database)).rows,
      [{ standard_product_id: standardOne }, { standard_product_id: standardTwo }]);
  });

  test('replaying an unchanged standard does not rewrite its published shop totals', async () => {
    await publishChanges();
    const versions = async () => (await sql`select shop_id, xmin::text from catalog_read_shop_totals
      where standard_product_id = ${standardOne} order by shop_id`.execute(database)).rows;
    const before = await versions();
    assert.ok(before.length);
    await sql`insert into catalog_projection_changes (standard_product_id) values (${standardOne})`.execute(database);
    await publishChanges();
    assert.deepEqual(await versions(), before);
  });

  test('a price change preserves other shops for the same standard unless full work is pending', async () => {
    const other = await database.insertInto('shops').values({ platform: 'alpha', name: 'Second',
      url: 'https://other-shop.example/', enabled: true }).returning('id').executeTakeFirstOrThrow();
    await database.updateTable('products').set({ shop_id: other.id }).where('id', '=', productThree).execute();
    await database.updateTable('offers').set({ stock_available: true }).where('idempotency_key', '=', 'three-out').execute();
    await publishChanges();
    const version = async () => (await sql`select xmin::text as version from catalog_read_shop_totals
      where standard_product_id = ${standardOne} and shop_id = ${other.id}`.execute(database)).rows[0];
    const before = await version();
    assert.ok(before);
    await database.updateTable('offers').set({ price: '9.00', settlement_price: '9.00', settlement_total_amount: '9.00' }).where('idempotency_key', '=', 'one-new').execute();
    await publishChanges();
    assert.deepEqual(await version(), before);
    const row = await sql<{ price: number }>`select min_price::int price from catalog_read_shop_totals
      where standard_product_id = ${standardOne} and shop_id = ${shopOne}`.execute(database);
    assert.equal(row.rows[0]?.price, 9);
    await sql`delete from catalog_read_shop_totals where standard_product_id = ${standardOne} and shop_id = ${other.id}`.execute(database);
    await database.updateTable('offers').set({ price: '8.00', settlement_price: '8.00', settlement_total_amount: '8.00' }).where('idempotency_key', '=', 'one-new').execute();
    await sql`insert into catalog_projection_changes (standard_product_id) values (${standardOne})`.execute(database);
    await publishChanges();
    assert.ok(await version());
    assert.notDeepEqual(await version(), before);
  });

  test('confirmed reports affect only the reviewed shop, survive delisting and can be revoked', async () => {
    const reports = new ProductReportsService(new ProductReportsRepository(database));
    const products = new ProductsRepository(database);
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1' };
    const state = mergeShopObservation(null, source, { deposit: null, volume: 1000,
      observedAt: new Date().toISOString(), counterDefinition: 'count' }, Date.now());
    await database.updateTable('shops').set({ shop_rating: jsonb(state) }).where('id', '=', shopOne).execute();
    const peer = await database.insertInto('shops').values({ name: 'Peer', platform: 'alpha', url: 'https://peer.invalid', enabled: true }).returning('id').executeTakeFirstOrThrow();
    await database.updateTable('products').set({ name: 'Widget One source', shop_id: peer.id }).where('id', '=', productThree).execute();
    const first = await reports.create(productOne, 'unsafe', '举报人原文');
    const duplicate = await reports.create(productOne, 'unsafe', '重复');
    const rating = async () => {
      await publishChanges();
      return (await sql<{ score: string; details: { reports?: unknown } }>`select score, details from catalog_shop_ratings where shop_id = ${shopOne}`.execute(database)).rows[0]!;
    };
    assert.equal(Number((await rating()).score), 5);
    const decision = { finding: 'deception' as const, points: 3, note: '内部依据' };
    await assert.rejects(reports.review(first.id, 'resolved', '7', { ...decision, note: ' ' }), { code: 'INVALID_REPORT_PENALTY' });
    await reports.review(first.id, 'resolved', '7', { ...decision, delist: true });
    assert.equal(await products.findById(productOne), undefined);
    assert.ok(await products.findById(productThree));
    const scored = await rating();
    assert.equal(Number(scored.score), 2);
    assert.deepEqual(scored.details.reports, { count: 1, deception: 1, points: 3 });
    assert.doesNotMatch(JSON.stringify(scored.details), /内部依据|举报人原文/);
    const pending = await reports.list('pending', 1, 10, 'unsafe');
    assert.equal(pending.items[0]?.product_state, 'deleted');
    assert.equal(pending.items[0]?.has_penalty, true);
    assert.equal(pending.items[0]?.shop_score, '2.00');
    await assert.rejects(reports.review(first.id, 'dismissed', '7'), { code: 'PRODUCT_REPORT_ALREADY_REVIEWED' });
    await assert.rejects(reports.review(duplicate.id, 'resolved', '7', decision), { code: 'PRODUCT_ALREADY_PENALIZED' });
    await reports.review(duplicate.id, 'dismissed', '7');
    assert.equal(Number((await rating()).score), 2);
    await reports.revokePenalty(first.id, '8');
    await assert.rejects(reports.revokePenalty(first.id, '8'), { code: 'NO_ACTIVE_PENALTY' });
    assert.equal(Number((await rating()).score), 5);
    assert.equal(await products.findById(productOne), undefined);
    assert.ok(await products.restore(productOne));
  });

  test('report review refuses changed targets, leaves ordinary resolutions unscored and floors deductions at zero', async () => {
    const reports = new ProductReportsService(new ProductReportsRepository(database));
    const first = await reports.create(productOne, 'misleading', '');
    await database.updateTable('products').set({ name: 'New listing' }).where('id', '=', productOne).execute();
    await assert.rejects(reports.review(first.id, 'resolved', '7', { delist: true }), { code: 'REPORT_PRODUCT_CHANGED' });
    assert.ok(await new ProductsRepository(database).findById(productOne));
    assert.equal((await reports.review(first.id, 'resolved', '7')).penalty_points, 0);
    const second = await reports.create(productTwo, 'other', 'other');
    await reports.review(second.id, 'resolved', '7', { finding: 'other', points: 10, note: '已核实' });
    await publishChanges();
    const result = (await sql<{ score: string }>`select score from catalog_shop_ratings where shop_id = ${shopOne}`.execute(database)).rows[0];
    assert.equal(Number(result?.score), 0);
    assert.ok(await new ProductsRepository(database).findById(productTwo));
  });

  test('concurrent report reviews cannot double charge or partially delist', async () => {
    const reports = new ProductReportsService(new ProductReportsRepository(database));
    const first = await reports.create(productOne, 'unsafe', '');
    const second = await reports.create(productOne, 'misleading', '');
    const decision = { finding: 'deception' as const, points: 5, note: 'verified' };
    const outcomes = await Promise.allSettled([first, second].map(report => reports.review(report.id, 'resolved', '7', decision)));
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    const pending = (await reports.list('pending', 1, 10)).items[0]!;
    await assert.rejects(reports.review(pending.id, 'resolved', '7', { ...decision, delist: true }), { code: 'PRODUCT_ALREADY_PENALIZED' });
    assert.ok(await new ProductsRepository(database).findById(productOne));
    assert.equal((await reports.review(pending.id, 'resolved', '7', { delist: true })).penalty_points, 0);
    assert.equal(await new ProductsRepository(database).findById(productOne), undefined);
  });

  test('shop rating backlog batches different shops and acknowledges duplicate events together', async () => {
    const other = await database.insertInto('shops').values({ platform: 'alpha', name: 'Other',
      url: 'https://other-shop.example/', enabled: true }).returning('id').executeTakeFirstOrThrow();
    await publishChanges();
    await sql`delete from catalog_shop_ratings`.execute(database);
    await sql`insert into catalog_projection_changes (shop_id) values (${shopOne}), (${shopOne}), (${other.id})`.execute(database);
    await sql`insert into catalog_projection_changes (standard_product_id) values (${standardOne})`.execute(database);
    assert.ok(await publishCatalogBatch(database, 'ratings'));
    assert.equal((await sql`select * from catalog_shop_ratings`.execute(database)).rows.length, 2);
    assert.deepEqual((await sql`select standard_product_id from catalog_projection_changes`.execute(database)).rows,
      [{ standard_product_id: standardOne }]);
  });

  test('rating and product publishers have separate locks and only acknowledge their own events', async () => {
    await publishChanges();
    for (const queue of ['ratings', 'products'] as const) {
      await sql`insert into catalog_projection_changes (shop_id) values (${shopOne})`.execute(database);
      await sql`insert into catalog_projection_changes (standard_product_id) values (${standardOne})`.execute(database);
      await database.transaction().execute(async blocker => {
        const key = queue === 'ratings' ? 'catalog-shop-ratings' : 'catalog-projection';
        await sql`select pg_advisory_xact_lock(hashtext(current_schema()), hashtext(${key}))`.execute(blocker);
        assert.equal(await publishCatalogBatch(database, queue), false);
        const available = queue === 'ratings' ? 'products' : 'ratings';
        assert.equal(await publishCatalogBatch(database, available), true);
        assert.equal(await publishCatalogBatch(database, available), false);
        assert.deepEqual((await sql`select shop_id from catalog_projection_changes`.execute(database)).rows,
          [{ shop_id: queue === 'ratings' ? shopOne : null }]);
      });
      assert.equal(await publishCatalogBatch(database, queue), true);
    }
  });

  test('initial catalog publication does not wait for the shop rating backlog', async () => {
    await sql`delete from catalog_read_shop_totals`.execute(database);
    await sql`delete from catalog_shop_ratings`.execute(database);
    await sql`insert into catalog_projection_changes (shop_id) values (${shopOne})`.execute(database);
    await sql`insert into catalog_projection_changes (coverage) values (true)`.execute(database);
    await sql`insert into catalog_projection_changes (standard_product_id) values (${standardOne})`.execute(database);
    assert.equal((await repository.search({ tags: [], limit: 20 })).items.length, 0);
    assert.equal(await publishNextCatalogChange(database), true);
    assert.equal(await publishNextCatalogChange(database), true);
    const page = await repository.search({ tags: [], limit: 20 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.offers[0]?.shopScore, null);
    assert.equal((await sql`select * from catalog_projection_changes where shop_id = ${shopOne}`.execute(database)).rows.length, 1);
    await publishChanges();
    assert.equal((await sql`select * from catalog_shop_ratings`.execute(database)).rows.length, 1);
  });

  test('coverage keeps published counts until source changes are processed in the background', async () => {
    const before = await repository.coverage();
    await database.insertInto('products').values({ shop_id: shopOne, external_id: 'coverage',
      name: 'Unpublished', normalized_key: 'coverage', url: '' }).execute();
    assert.deepEqual(await repository.coverage(), before);
    await publishChanges();
    assert.deepEqual(await repository.coverage(), { ...before, productCount: before.productCount + 1 });
    await database.deleteFrom('products').where('external_id', '=', 'coverage').execute();
    await publishChanges();
    assert.deepEqual(await repository.coverage(), before);
  });

  test('cold queries read published scores without transmitting source manifests or reviews', async () => {
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1', platform: 'alpha' };
    await database.updateTable('shops').set({ rating_manifest: jsonb({
      sourceUrl: source.url, sourceProtocol: source.protocol, sourcePlatform: source.platform,
      observedAt: Date.now() - 30 * 86_400_000,
      units: Array.from({ length: 20000 }, (_, i) => ({ unitId: String(i), hash: null })),
    }) }).where('id', '=', shopOne).execute();
    await publishChanges();
    let bytes = 0;
    const measured = database.withPlugin({ transformQuery: args => args.node,
      async transformResult(args) { bytes += Buffer.byteLength(JSON.stringify(args.result.rows)); return args.result; } });
    for (const input of [{}, { search: 'Widget' }, { standardProductId: String(standardOne), detailKind: 'shops' as const }]) {
      const page = await new CatalogRepository(measured, quotePolicy).search({ ...input, tags: [], limit: 1 });
      assert.equal(page.items[0]?.offers[0]?.shopScore, '0.00');
      assert.equal(page.items[0]?.offers[0]?.shopScoreDetails?.text?.total, 20000);
    }
    assert.ok(bytes < 16 * 1024, 'queries transfer scores, never their source evidence');
  });

  test('failed score publication keeps the old score and pending work for retry', async () => {
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1' };
    const state = (volume: number) => jsonb(mergeShopObservation(null, source, { deposit: null, volume,
      observedAt: new Date().toISOString(), counterDefinition: 'count' }, Date.now()));
    await database.updateTable('shops').set({ shop_rating: state(1000) }).where('id', '=', shopOne).execute();
    await publishChanges();
    await database.updateTable('shops').set({ shop_rating: state(0) }).where('id', '=', shopOne).execute();
    const failure = new Error('publication failed');
    const broken = database.withPlugin({ transformQuery: args => args.node,
      async transformResult(args) {
        if (args.result.numAffectedRows === 1n) throw failure;
        return args.result;
      } });
    await assert.rejects(publishNextCatalogChange(broken), failure);
    assert.equal((await repository.search({ tags: [], limit: 1 })).items[0]?.offers[0]?.shopScore, '5.00');
    assert.ok((await sql`select id from catalog_projection_changes`.execute(database)).rows.length);
    await publishChanges();
    assert.equal((await repository.search({ tags: [], limit: 1 })).items[0]?.offers[0]?.shopScore, '0.00');
  });

  test('scores do not activate or expire solely because wall clock time advances', async t => {
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1' };
    const future = Date.now() + 1000;
    const state = mergeShopObservation(null, source, { deposit: null, volume: 1000,
      observedAt: new Date(future).toISOString(), counterDefinition: 'count' }, future);
    await database.updateTable('shops').set({ shop_rating: jsonb(state) }).where('id', '=', shopOne).execute();
    await publishChanges();
    t.mock.timers.tick(1000);
    assert.equal((await repository.search({ tags: [], limit: 1 })).items[0]?.offers[0]?.shopScore, null);
    assert.equal(await publishNextCatalogChange(database), false);
    await database.updateTable('shops').set({ shop_rating: jsonb({ ...state, volume: { ...state.volume!, value: 2000 } }) })
      .where('id', '=', shopOne).execute();
    await publishChanges();
    const saved = await repository.search({ tags: [], limit: 1 });
    t.mock.timers.tick(30 * 86_400_000);
    assert.deepEqual(await repository.search({ tags: [], limit: 1 }), saved);
  });

  test('background scoring deduplicates reviews and retains conflicting judgments', async () => {
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1', platform: 'alpha' };
    const text = { unitId: 'shared-parent', name: '套餐', description: 'x'.repeat(32768), hash: 'a'.repeat(64) };
    const review = {
      answers: Object.fromEntries(['L1','L2','L3','R1','R2','R3','A1','A2'].map(key => [key, true])),
      consistency: Object.fromEntries(['C1','C2','C3','C4','C5','C6'].map(key => [key, false])),
    };
    await database.updateTable('shops').set({ rating_manifest: jsonb({
      sourceUrl: source.url, sourceProtocol: source.protocol, sourcePlatform: source.platform,
      observedAt: Date.now(), units: [{ unitId: text.unitId, hash: text.hash }, { unitId: 'unknown', hash: null }],
    }) }).where('id', '=', shopOne).execute();
    await database.insertInto('products').values(Array.from({ length: 130 }, (_, i) => ({
      shop_id: shopOne, external_id: `review-${i}`, name: 'Review source', spec: '',
      normalized_key: `review-${i}`, url: `https://catalog.invalid/review-${i}`,
      content_version: BigInt(i + 1), content_fingerprint: i.toString(16).padStart(64, '0'), source_data: jsonb({ ratingText: text }),
      text_review: jsonb({ version: TEXT_REVIEW_VERSION, contentVersion: String(i + 1), fingerprint: i.toString(16).padStart(64, '0'),
        source, textHash: text.hash, review: i === 129
          ? { ...review, answers: { ...review.answers, L1: false } } : review }),
    }))).execute();
    let reviewRows = 0;
    const measured = database.withPlugin({
      transformQuery: args => args.node,
      async transformResult(args) {
        reviewRows += args.result.rows.filter(row => 'text_review' in row).length;
        return args.result;
      },
    });
    while (await publishNextCatalogChange(measured)) {}
    assert.equal(reviewRows, 2);
    assert.equal((await repository.search({ tags: [], limit: 1 })).items[0]?.offers[0]?.shopScoreDetails?.text?.reviewed, 0);
    await database.deleteFrom('products').where('shop_id', '=', shopOne).where('external_id', '=', 'review-129').execute();
    await publishChanges();
    assert.equal((await repository.search({ tags: [], limit: 1 })).items[0]?.offers[0]?.shopScoreDetails?.text?.reviewed, 1);
    await database.updateTable('products').set({ source_data: jsonb({ ratingText: text, unrelated: true }) })
      .where('shop_id', '=', shopOne).where('external_id', 'like', 'review-%').execute();
    assert.equal(await publishNextCatalogChange(database), false);
    const units = Array.from({ length: 65 }, (_, i) => ({ ...text, unitId: `batch-${i}`, hash: i.toString(16).padStart(64, '0') }));
    await database.updateTable('shops').set({ rating_manifest: jsonb({
      sourceUrl: source.url, sourceProtocol: source.protocol, sourcePlatform: source.platform,
      observedAt: Date.now(), units: units.map(({ unitId, hash }) => ({ unitId, hash })),
    }) }).where('id', '=', shopOne).execute();
    await database.insertInto('products').values(units.map(unit => ({
      shop_id: shopOne, external_id: unit.unitId, name: 'Batch review', spec: '',
      normalized_key: unit.unitId, url: `https://catalog.invalid/${unit.unitId}`,
      content_version: 1n, content_fingerprint: unit.hash, source_data: jsonb({ ratingText: unit }),
      text_review: jsonb({ version: TEXT_REVIEW_VERSION, contentVersion: '1', fingerprint: unit.hash,
        source, textHash: unit.hash, review }),
    }))).execute();
    reviewRows = 0;
    while (await publishNextCatalogChange(measured)) {}
    assert.equal(reviewRows, 66, 'the cursor must consume all unique reviews across batches');
    assert.equal((await repository.search({ tags: [], limit: 1 })).items[0]?.offers[0]?.shopScoreDetails?.text?.reviewed, 65);
  });

  test('review content keys track every validation input and exclude unrelated source metadata', async () => {
    const text = { unitId: 'keyed', name: 'Plan', description: 'Complete description', hash: 'a'.repeat(64) };
    const stored = { version: TEXT_REVIEW_VERSION, contentVersion: '1', fingerprint: 'b'.repeat(64), marker: 'original' };
    const original = { content_version: 1n, content_fingerprint: 'b'.repeat(64),
      source_data: jsonb({ ratingText: text }), text_review: jsonb(stored) };
    const key = async (changes: Partial<typeof original> = {}) =>
      (await database.updateTable('products').set({ ...original, ...changes }).where('id', '=', productOne)
        .returning('text_review_key').executeTakeFirstOrThrow()).text_review_key;
    const initial = await key();
    assert.match(initial!, /^[a-f0-9]{64}$/u);
    assert.equal(await key({ source_data: jsonb({ ratingText: text, unrelated: 'metadata' }) }), initial);
    for (const changes of [
      { content_version: 2n }, { content_fingerprint: 'c'.repeat(64) },
      { source_data: jsonb({ ratingText: { ...text, description: 'Changed source text' } }) },
      { text_review: jsonb({ ...stored, marker: 'changed' }) },
    ]) assert.notEqual(await key(changes), initial);
    assert.equal(await key(), initial);
    assert.equal(await key({ content_version: 2n, content_fingerprint: 'c'.repeat(64),
      text_review: jsonb({ ...stored, contentVersion: '2', fingerprint: 'c'.repeat(64) }) }), initial,
    'different SKUs with valid evidence bindings can share the same reviewed text');
    assert.equal(await key({ text_review: jsonb({ ...stored, contentVersion: 1 }) }), null,
      'a numeric stored version must not bypass the string version contract');
    const cleared = await database.updateTable('products').set({ text_review: null }).where('id', '=', productOne)
      .returning('text_review_key').executeTakeFirstOrThrow();
    assert.equal(cleared.text_review_key, null);
  });

  test('failed catalog reads restore the caller transaction settings', async () => {
    const failure = new Error('interrupted catalog consumer');
    await database.transaction().execute(async tx => {
      await sql`set local jit = on`.execute(tx);
      const interrupted = tx.withPlugin({
        transformQuery: args => args.node,
        async transformResult(args) {
          if (args.result.rows.some(row => 'entries' in row)) throw failure;
          return args.result;
        },
      });
      await assert.rejects(new CatalogRepository(interrupted, quotePolicy).search({ tags: [], limit: 1 }),
        error => error === failure);
      assert.equal((await sql<{ jit: string }>`show jit`.execute(tx)).rows[0]?.jit, 'on');
      assert.equal((await sql<{ count: number }>`select count(*)::int as count from pg_cursors
        where name like 'catalog_%'`.execute(tx)).rows[0]?.count, 0);
      assert.equal((await new CatalogRepository(tx, quotePolicy).search({ tags: [], limit: 1 })).items.length, 1);
    });
  });

  test('shop rating migration retains observed facts and rebuilds one score per shop', async () => {
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1' };
    const state = mergeShopObservation(null, source, { deposit: { amountMinor: 10000, currency: 'CNY', purpose: null },
      volume: 1000, counterDefinition: 'public_display_count', observedAt: new Date().toISOString() }, Date.now(),
    summarizeProductSales('catalog-json-v1', [{ externalId: 'parent', price: '100', soldCount: 100 }]));
    // 073 往返测试使用当时的六字段状态，不携带后续增加的资料缓存时间。
    delete state.shopObservedAt;
    await database.updateTable('shops').set({ shop_rating: jsonb(state) }).where('id', '=', shopOne).execute();
    await publishChanges();
    await downgradeShopSalesRating(database as Kysely<unknown>);
    const old = (await database.selectFrom('shops').select('shop_rating').where('id', '=', shopOne).executeTakeFirstOrThrow()).shop_rating;
    assert.deepEqual(old, { policyId: 'shop-public-information-score-v2', sourceUrl: state.sourceUrl,
      sourceProtocol: state.sourceProtocol, deposit: state.deposit, volume: state.volume });
    assert.equal((await sql`select * from catalog_shop_ratings`.execute(database)).rows.length, 0);
    await upgradeShopSalesRating(database as Kysely<unknown>);
    const upgraded = (await database.selectFrom('shops').select('shop_rating').where('id', '=', shopOne).executeTakeFirstOrThrow()).shop_rating;
    assert.deepEqual(upgraded, { ...state, productSales: null });
    const pending = await sql<{ count: number }>`select count(*)::int count from catalog_projection_changes where shop_id = ${shopOne}`.execute(database);
    assert.ok(pending.rows[0]!.count >= 1, 'append-only publication events retain both policy transitions');
    const item = (await readPublished({ standardProductId: String(standardOne), tags: [], limit: 10 })).items[0]!;
    assert.equal(item.offers[0]?.shopScore, '23.75');
  });

  test('published shop scores stay identical across time and catalog shapes without exposing observations', async () => {
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1' };
    const now = Date.now();
    const state = mergeShopObservation(null, source, { deposit: { amountMinor: 10000, currency: 'CNY', purpose: null },
      volume: 1000, counterDefinition: 'public_display_count', observedAt: new Date(now - 86_370_000).toISOString() }, now,
    summarizeProductSales('catalog-json-v1', [{ externalId: 'rated-product', price: '100', soldCount: 100 }]));
    await database.updateTable('shops').set({ shop_rating: jsonb(state) }).where('id', '=', shopOne).execute();
    for (const input of [{}, { search: 'Widget' }, {},
      { standardProductId: String(standardOne), detailKind: 'offers' as const },
      { standardProductId: String(standardOne), detailKind: 'shops' as const }]) {
      const page = await readPublished({ ...input, tags: [], limit: 10 });
      const offers = page.items.flatMap(item => [...item.offers,
        ...(item.detail?.entries ?? []).map(entry => 'offer' in entry ? entry.offer : entry)]);
      assert.ok(offers.length > 0);
      assert.ok(offers.every(offer => offer.shopScore === '30.42'));
      for (const offer of offers) assert.deepEqual(offer.shopScoreDetails, {
        deposit: { amountMinor: 10000, currency: 'CNY', contribution: '18.75' },
        volume: { count: 1000, unit: 'count', contribution: '5.00' },
        productSales: { total: 1, observed: 1, contribution: '6.67' },
      });
      assert.equal(page.nextExpiryAt, null);
      assert.ok(!JSON.stringify(page).includes('_shopRating'));
      assert.ok(!JSON.stringify(page).includes('public_display_unverified'));
    }
    const later = new CatalogRepository(database, { ...quotePolicy, now: () => now + 30000 });
    assert.ok((await later.search({ tags: [], limit: 10 })).items.every(item => item.offers.every(offer => offer.shopScore === '30.42' && offer.shopScoreExpiresAt === null)));
    await database.updateTable('shops').set({ name: 'Renamed' }).where('id', '=', shopOne).execute();
    assert.notEqual((await database.selectFrom('shops').select('shop_rating').where('id', '=', shopOne).executeTakeFirstOrThrow()).shop_rating, null);
    await database.updateTable('shops').set({ protocol: 'other' }).where('id', '=', shopOne).execute();
    assert.equal((await database.selectFrom('shops').select('shop_rating').where('id', '=', shopOne).executeTakeFirstOrThrow()).shop_rating, null);
  });

  test('text rating uses the complete source manifest across searches and invalidates changed content', async () => {
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1', platform: 'alpha' };
    const text = { unitId: 'source-product', name: '月度套餐', description: '交付账号', hash: 'a'.repeat(64) };
    const review = { answers: Object.fromEntries(['L1','L2','L3','R1','R2','R3','A1','A2'].map(key => [key, true])),
      consistency: Object.fromEntries(['C1','C2','C3','C4','C5','C6'].map(key => [key, false])) };
    const product = await database.updateTable('products').set({ source_data: jsonb({ ratingText: text }),
      content_fingerprint: 'b'.repeat(64) }).where('id', '=', productOne).returningAll().executeTakeFirstOrThrow();
    const stored = { version: TEXT_REVIEW_VERSION, contentVersion: String(product.content_version),
      fingerprint: product.content_fingerprint, source, textHash: text.hash, review };
    await database.updateTable('products').set({ text_review: jsonb(stored) }).where('id', '=', productOne).execute();
    await database.updateTable('shops').set({ rating_manifest: jsonb({ sourceUrl: source.url, sourceProtocol: source.protocol,
      sourcePlatform: source.platform, observedAt: Date.now(), units: [{ unitId: text.unitId, hash: text.hash },
        { unitId: 'unpublished-product', hash: null }] }) }).where('id', '=', shopOne).execute();
    for (const input of [{}, { search: 'Widget One' }, {},
      { standardProductId: String(standardOne), detailKind: 'offers' as const },
      { standardProductId: String(standardOne), detailKind: 'shops' as const }]) {
      const page = await readPublished({ ...input, tags: [], limit: 10 });
      const offers = page.items.flatMap(item => [...item.offers,
        ...(item.detail?.entries ?? []).map(entry => 'offer' in entry ? entry.offer : entry)]);
      assert.ok(offers.length);
      assert.ok(offers.every(offer => offer.shopScore === '10.00'));
      assert.deepEqual(offers[0]!.shopScoreDetails?.text, { total: 2, reviewed: 1,
        disclosureContribution: '9.00', consistencyContribution: '1.00' });
      assert.ok(!JSON.stringify(page).includes(text.hash));
    }
    const sku = await addSku(shopOne, 'same-source-sku', '50.00');
    await database.updateTable('products').set({ source_data: jsonb({ ratingText: text }), content_fingerprint: product.content_fingerprint,
      content_version: product.content_version, text_review: jsonb(stored) }).where('id', '=', sku).execute();
    assert.ok((await readPublished({ tags: [], limit: 10 })).items.every(item => item.offers.every(offer => offer.shopScore === '10.00')));
    await database.updateTable('products').set({ content_version: product.content_version + 1n }).where('shop_id', '=', shopOne).execute();
    const changed = await readPublished({ tags: [], limit: 10 });
    assert.ok(changed.items.every(item => item.offers.every(offer => offer.shopScore === '0.00')));
    await database.updateTable('shops').set({ protocol: 'other' }).where('id', '=', shopOne).execute();
    assert.equal((await database.selectFrom('shops').select('rating_manifest').where('id', '=', shopOne).executeTakeFirstOrThrow()).rating_manifest, null);
  });

  test('background publication is atomic and preserves changes arriving during calculation', async () => {
    const source = { url: 'https://catalog-shop.invalid', protocol: 'catalog-json-v1', platform: 'alpha' };
    const text = { unitId: 'one', name: '套餐', description: '账号', hash: 'a'.repeat(64) };
    const product = await database.updateTable('products').set({ source_data: jsonb({ ratingText: text }),
      content_fingerprint: 'b'.repeat(64) }).where('id', '=', productOne).returningAll().executeTakeFirstOrThrow();
    const manifest = { sourceUrl: source.url, sourceProtocol: source.protocol, sourcePlatform: source.platform,
      observedAt: Date.now(), units: [{ unitId: text.unitId, hash: text.hash }] };
    await database.updateTable('shops').set({ rating_manifest: jsonb(manifest) }).where('id', '=', shopOne).execute();
    const stored = { version: TEXT_REVIEW_VERSION, contentVersion: String(product.content_version),
      fingerprint: product.content_fingerprint, source, textHash: text.hash, review: {
        answers: Object.fromEntries(['L1','L2','L3','R1','R2','R3','A1','A2'].map(key => [key, true])),
        consistency: Object.fromEntries(['C1','C2','C3','C4','C5','C6'].map(key => [key, false])),
      } };
    await publishChanges();
    await sql`insert into catalog_projection_changes (shop_id) values (${shopOne})`.execute(database);
    let changed = false;
    const concurrent = database.withPlugin({
      transformQuery: args => args.node,
      async transformResult(args) {
        if (!changed && args.result.rows.some(row => 'rating_manifest' in row)) {
          changed = true;
          assert.equal(await publishNextCatalogChange(database), false, 'another worker must not publish concurrently');
          assert.equal((await repository.search({ tags: [], limit: 1 })).items[0]?.offers[0]?.shopScore, '0.00');
          await database.transaction().execute(async tx => {
            await tx.updateTable('shops').set({ rating_manifest: jsonb({ ...manifest,
              units: [...manifest.units, { unitId: 'new-unreviewed-parent', hash: null }] }) }).where('id', '=', shopOne).execute();
            await tx.updateTable('products').set({ text_review: jsonb(stored) }).where('id', '=', productOne).execute();
          });
        }
        return args.result;
      },
    });
    statements.length = 0;
    await publishNextCatalogChange(concurrent);
    const page = await repository.search({ tags: [], limit: 10 });
    assert.ok(changed);
    assert.ok(page.items.every(item => item.offers.every(offer => offer.shopScore === '0.00')),
      'the old manifest must not be combined with a newly published review');
    assert.ok((await sql`select id from catalog_projection_changes`.execute(database)).rows.length);
    const next = await readPublished({ tags: [], limit: 10 });
    assert.ok(next.items.every(item => item.offers.every(offer => offer.shopScore === '10.00')));
  });

  test('newcomer mode leaves non-AI offers, facets, counts and detail pagination unchanged', async () => {
    await addSku(shopOne, 'non-ai-short', '1.00', [{ name: 'bulk_purchase', value: 'supported' }, { name: 'warranty_days', value: '1' }]);
    await addSku(shopOne, 'non-ai-code', '3.00', [{ name: 'bulk_purchase', value: 'bundle' }]);
    for (const detailKind of ['offers', 'shops'] as const) {
      const query = { standardProductId: String(standardOne), detailKind, detailPageSize: 1, detailPage: 1, tags: [], limit: 20 };
      assert.deepEqual(await readPublished({ ...query, newcomer: true }), await readPublished(query));
    }
    const values = (facets: Awaited<ReturnType<CatalogRepository['facets']>>) =>
      facets.tagFacets.map(({ name, value }) => ({ name, value }));
    assert.deepEqual(values(await repository.facets({ newcomer: true, tags: [] })), values(await repository.facets({ tags: [] })));
  });

  test('orders all public products only by editable sort order before pagination', async () => {
    const identities = [
      ['openai', 'chatgpt', 'free'], ['openai', 'chatgpt', 'plus'],
      ['openai', 'chatgpt', 'team'], ['openai', 'chatgpt', 'team_5x'],
      ['openai', 'codex', 'sms'], ['openai', 'codex', 'credits'], ['openai', 'chatgpt', 'tutorial'],
      ['anthropic', 'claude', 'pro'], ['anthropic', 'claude_sms', 'standard'],
      ['google', 'gemini', 'pro'], ['youtube', 'youtube', 'family'],
      ['google', 'gcp_account', 'standard'], ['google', 'google', 'sms'],
      ['xai', 'grok', 'plus'], ['xai', 'grok', 'premium'], ['xai', 'grok', 'super'], ['xai', 'grok', 'ultra'],
      ['xai', 'grok', 'heavy'], ['x', 'account', 'standard'], ['x', 'premium_membership', 'premium_plus'],
      ['cursor', 'cursor', 'pro_plus'], ['network', 'ip', 'standard'],
      ['google', 'email', 'standard'], ['microsoft', 'outlook', 'standard'],
      ['google', 'gmail_code_service', 'standard'], ['apple', 'icloud_mail', 'standard'],
    ];
    const ids: string[] = [];
    for (const [index, [family, product, tier]] of identities.entries()) {
      const standard = await database.insertInto('standard_products').values({
        name: `Approved ${family} / ${product} / ${tier}`, platform: family!,
        canonical_family: family!, canonical_product: product!, canonical_tier: tier!,
        sort_order: BigInt(100 - index), verification_state: 'verified',
      }).returning('id').executeTakeFirstOrThrow();
      const sku = await addSku(shopOne, `approved-${index}`, String(100 - index));
      await database.updateTable('standard_product_members').set({ standard_product_id: standard.id }).where('product_id', '=', sku).execute();
      ids.push(String(standard.id));
    }
    const expected = [String(standardOne), String(standardTwo), ...ids.toReversed()];
    {
      assert.deepEqual((await readPublished({ tags: [], limit: 100 })).items.map(item => item.id), expected);
      const combined = identities.flatMap(([family], index) => ['xai', 'x', 'cursor'].includes(family!) ? [ids[index]!] : []).reverse();
      for (const platform of ['xai', 'x', 'twitter', 'cursor']) {
        assert.deepEqual((await readPublished({ platform, tags: [], limit: 100 })).items.map(item => item.id), combined);
      }
      const paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await readPublished({ tags: [], limit: 3, ...(cursor ? { cursor } : {}) });
        paged.push(...page.items.map(item => item.id));
        cursor = page.nextCursor;
      } while (cursor);
      assert.deepEqual(paged, expected);
      assert.deepEqual((await readPublished({ platform: 'openai', tags: [], limit: 100 })).items.map(item => item.id), ids.slice(0, 7).reverse());
      assert.deepEqual((await readPublished({ platform: 'email', tags: [], limit: 100 })).items.map(item => item.id), ids.slice(22).reverse());
      assert.deepEqual((await readPublished({ search: 'Approved', tags: [], limit: 100 })).items.map(item => item.id), ids.toReversed());
      assert.deepEqual((await readPublished({ sort: 'price', tags: [], limit: 100 })).items.map(item => item.id),
        [String(standardTwo), String(standardOne), ...ids.toReversed()]);
    }
    assert.deepEqual((await repository.publicProducts()).items.map(item => item.id), expected);
    const defaultCursor = encodeCatalogCursor({ sortOrder: 97n, standardProductId: BigInt(ids[3]!) });
    assert.deepEqual((await readPublished({ tags: [], limit: 100, cursor: defaultCursor })).items.map(item => item.id), ids.slice(0, 3).reverse());
    const rankedCursor = Buffer.from(JSON.stringify({ v: 4, s: '97', sp: ids[3], r: 107 })).toString('base64url');
    await assert.rejects(readPublished({ tags: [], limit: 100, cursor: rankedCursor }), { code: 'INVALID_CURSOR' });
    await database.updateTable('standard_products').set({ sort_order: -1n }).where('id', '=', BigInt(ids[0]!)).execute();
    assert.equal((await readPublished({ tags: [], limit: 1 })).items[0]?.id, ids[0]);
    assert.equal((await repository.publicProducts()).items[0]?.id, ids[0]);
    const memberBefore = await database.selectFrom('products').select('standardization_revision').where('id', '=', productOne).executeTakeFirstOrThrow();
    await new AdminRepository(database).updateStandardProduct(standardOne, { platform: 'Alpha', sortOrder: '-2' });
    assert.deepEqual(await database.selectFrom('products').select('standardization_revision').where('id', '=', productOne).executeTakeFirstOrThrow(), memberBefore);
    assert.equal((await readPublished({ tags: [], limit: 1 })).items[0]?.id, String(standardOne));
  });

  async function addOfferHistory() {
    // A sequential scan is reasonable for a six-row table and can appear after
    // auto-analyze. Plan assertions need enough history to exercise the index.
    await sql`
      insert into offers (idempotency_key, product_id, price, captured_at)
      select 'history-' || n, ${productOne}, 20, '2025-01-01'::timestamptz
      from generate_series(1, 5000) n
    `.execute(database);
    await sql`analyze offers`.execute(database);
  }

  test('public product metadata survives missing quotes and excludes non-public members and standards', async () => {
    await database.updateTable('standard_products').set({ name: 'openai / codex / sms', canonical_family: 'openai', canonical_product: 'codex', canonical_tier: 'sms' }).where('id', '=', standardOne).execute();
    await database.deleteFrom('offers').execute();
    assert.deepEqual(await repository.publicProducts(), { items: [
      { id: String(standardOne), name: 'Codex 手机接码', platform: 'Alpha', platformGroup: 'other', kind: '手机接码',
        identity: { family: 'openai', product: 'codex', tier: 'sms' }, isAiMembership: false,
        identityNames: ['openai / codex / sms', 'Codex 手机接码', 'openai codex sms'] },
      { id: String(standardTwo), name: 'Widget Two', platform: 'Alpha', platformGroup: 'other', kind: '其他',
        identity: { family: '', product: '', tier: '' }, isAiMembership: false,
        identityNames: ['Widget Two', ' /  / '] },
    ] });
    assert.equal((await repository.publicProduct(String(standardOne)))?.name, 'Codex 手机接码');
    await database.updateTable('standard_product_members').set({ publication_state: 'provisional' }).where('standard_product_id', '=', standardOne).execute();
    assert.equal(await repository.publicProduct(String(standardOne)), null);
    await database.updateTable('shops').set({ enabled: false }).where('id', '=', shopOne).execute();
    assert.deepEqual((await repository.publicProducts()).items, []);
    await database.updateTable('shops').set({ enabled: true }).where('id', '=', shopOne).execute();
    await database.updateTable('standard_product_members').set({ publication_state: 'published' }).execute();
    await database.updateTable('products').set({ deleted_at: new Date() }).where('id', 'in', [productOne, productThree]).execute();
    assert.equal(await repository.publicProduct(String(standardOne)), null);
    await database.updateTable('products').set({ deleted_at: null }).execute();
    await database.updateTable('shops').set({ deleted_at: new Date() }).where('id', '=', shopOne).execute();
    assert.deepEqual((await repository.publicProducts()).items, []);
    await database.updateTable('shops').set({ deleted_at: null }).execute();
    for (const verification_state of ['provisional', 'quarantined'] as const) {
      await database.updateTable('standard_products').set({ verification_state }).where('id', '=', standardOne).execute();
      assert.equal(await repository.publicProduct(String(standardOne)), null);
      assert.deepEqual((await repository.publicProducts()).items.map(item => item.id), [String(standardTwo)]);
    }
    await database.updateTable('standard_products').set({ verification_state: 'verified' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ hidden: true }).where('id', '=', standardOne).execute();
    assert.equal(await repository.publicProduct(String(standardOne)), null);
    await database.updateTable('standard_products').set({ merged_into_id: standardTwo }).where('id', '=', standardOne).execute();
    assert.equal((await repository.publicProduct(String(standardOne)))?.mergedIntoId, String(standardTwo));
    assert.deepEqual((await repository.publicProducts()).items.map(item => item.id), [String(standardTwo)]);
    await database.updateTable('standard_products').set({ hidden: true }).where('id', '=', standardTwo).execute();
    assert.equal(await repository.publicProduct(String(standardOne)), null);
  });

  test('public directory explicitly fails beyond its 10000 metadata limit', async () => {
    await sql`insert into standard_products(name, platform, verification_state) select 'bulk-' || n, 'Alpha', 'verified' from generate_series(1, 9999) n`.execute(database);
    await sql`insert into products(shop_id, external_id, name, normalized_key, url) select ${shopOne}, 'bulk-' || sp.id, sp.name, 'bulk-' || sp.id, 'https://catalog.invalid/' || sp.id from standard_products sp where sp.name like 'bulk-%'`.execute(database);
    await sql`insert into standard_product_members(standard_product_id, product_id) select sp.id, p.id from standard_products sp join products p on p.name = sp.name where sp.name like 'bulk-%'`.execute(database);
    await assert.rejects(() => repository.publicProducts(), /10000/);
  });

  for (const query of [
    {},
    { search: 'Widget' }, { offerSort: 'updated' as const },
    { detailKind: 'offers' as const }, { detailKind: 'shops' as const },
  ]) test(`exposes exact verified multi-unit checkout totals: ${JSON.stringify(query)}`, async () => {
    await sql`update offers set captured_at = '2026-09-10T01:00:00Z', settlement_quantity = 5,
      settlement_price = 4, settlement_total_amount = 20 where idempotency_key = 'one-old'`.execute(database);
    await sql`update offers set settlement_quantity = 5, settlement_price = 2.002,
      settlement_total_amount = 10.01 where idempotency_key = 'one-new'`.execute(database);
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'minimum_quantity', value: jsonb('10') }).execute();
    const page = await readPublished({
      ...query, ...(query.detailKind ? { standardProductId: String(standardOne), detailPageSize: 1 } : {}),
      sort: 'price', tags: [], limit: 20,
    });
    const item = page.items.find(entry => entry.id === String(standardOne))!;
    assert.equal(item.minPrice, null);
    const single = await readPublished({ ...query, standardProductId: String(standardOne), quantity: 1, tags: [], limit: 20 });
    assert.equal(single.total, 0);
    const bulk = await readPublished({ ...query, standardProductId: String(standardOne), quantity: 5, tags: [], limit: 20 });
    assert.equal(bulk.items[0]?.minPrice, '10.01');
    assert.equal(bulk.items[0]?.offers[0]?.settlementTotalAmount, '10.01');
    assert.equal(bulk.items[0]?.offers[0]?.merchantMinimum, undefined);
    await sql`update products set source_data = source_data || '{"merchantMinimum":5}'::jsonb where id = ${productOne}`.execute(database);
    const restricted = await readPublished({ ...query, standardProductId: String(standardOne), quantity: 5, tags: [], limit: 20 });
    assert.equal(restricted.items[0]?.offers[0]?.merchantMinimum, 5);
    const offers = [...item.offers, ...(item.minOffer ? [item.minOffer] : []),
      ...(item.detail?.entries.map(entry => 'offer' in entry ? entry.offer : entry) ?? [])];
    assert.ok(offers.length > 0);
    for (const offer of offers) {
      assert.equal(offer.productId, String(productOne));
      assert.equal(offer.settlementQuantity, 5);
      assert.equal(offer.price, '2.002');
      assert.equal(offer.independentShop, true, 'self-built protocol shops carry the risk marker');
      assert.equal(offer.settlementTotalAmount, '10.01');
      assert.equal('settlement_total_amount' in offer, false);
    }
    if (query.detailKind) assert.equal(item.detail?.entries.length, 1);
    else assert.equal(page.items[0]?.offers[0]?.settlementQuantity, 1, 'single-unit quotes rank before bulk-only items');
    for (const [quantity, total, price, expected] of [[1, '1.00', '1', '1.00'], [1, '1.50', '1.5', '1.50'],
      [5, '0.00', '0', '0'], [5, '0.01', '0.002', '0.002'], [3, '1.00', '0.333333333333', '0.333333333333']] as const) {
      await sql`update offers set settlement_quantity = ${quantity}, settlement_total_amount = ${total}::numeric, settlement_price = ${price}::numeric
        where idempotency_key = 'one-new'`.execute(database);
      const formatted = (await readPublished({ ...query, standardProductId: String(standardOne), tags: [], limit: 20 })).items[0]!;
      assert.equal(formatted.minPrice, null, 'the merchant requires at least five units');
      for (const offer of [...formatted.offers,
        ...(formatted.detail?.entries.map(entry => 'offer' in entry ? entry.offer : entry) ?? [])]) {
        assert.equal(offer.price, expected);
        assert.equal(offer.settlementQuantity, quantity);
        assert.equal(offer.settlementTotalAmount, quantity > 1 ? total : undefined);
      }
    }
    await database.updateTable('shops').set({ protocol: 'other' }).where('id', '=', shopOne).execute();
    const changedSource = await readPublished({ sort: 'price', tags: [], limit: 20 });
    assert.ok(changedSource.items[0]!.offers.every(offer => offer.independentShop === true), 'unknown protocols retain the risk marker');
  });

  test('checkout totals require the latest offer to match the published quote', async () => {
    const query = { standardProductId: String(standardOne), tags: [], limit: 1 };
    await sql`update offers set settlement_quantity = 5, settlement_price = 2.002,
      settlement_total_amount = 10.01 where idempotency_key = 'one-new'`.execute(database);
    await publishChanges();
    assert.equal((await repository.referenceOffers(query))[0]?.settlementTotalAmount, '10.01');
    await sql`update catalog_read_offers set captured_at = captured_at - interval '1 hour'
      where product_id = ${productOne}`.execute(database);
    const pending = (await repository.search(query)).items[0]!.offers[0]!;
    assert.equal(pending.price, '2.002');
    assert.equal(pending.settlementTotalAmount, undefined);
  });

  test('estimated multi-unit prices never expose a checkout total or qualify as measured', async () => {
    await sql`update offers set settlement_quantity = 5, settlement_price = 2.002,
      settlement_total_amount = 10.01, settlement_kind = 'estimated' where idempotency_key = 'one-new'`.execute(database);
    const query = { standardProductId: String(standardOne), tags: [], limit: 1 };
    const offer = (await readPublished(query)).items[0]!.offers[0]!;
    assert.equal(offer.priceStatus, 'estimated');
    assert.equal(offer.settlementTotalAmount, undefined);
    assert.equal((await readPublished({ ...query, quantity: 5 })).total, 0);
  });

  test('payment prices and listed-price estimates rank together and all filters use the payable amount', async () => {
    const a = await addSku(shopOne, 'settlement-a', '90.00');
    const shop = await database.insertInto('shops').values({ platform: 'alpha', url: 'https://settlement-b.invalid', name: 'B' }).returning('id').executeTakeFirstOrThrow();
    const b = await addSku(shop.id, 'settlement-b', '95.00');
    const c = await addSku(shop.id, 'settlement-c', '1.00');
    await database.updateTable('offers').set({ settlement_price: null, settlement_quantity: null, settlement_total_amount: null, settlement_verified_at: null, settlement_payment_method: null }).where('product_id', '=', c).execute();
    await database.updateTable('offers').set({ stock_available: false }).where('product_id', '=', productOne).execute();
    const now = new Date();
    await database.updateTable('offers').set({ settlement_price: '98.00', settlement_total_amount: '98.00', settlement_verified_at: now, settlement_payment_method: 'alipay', captured_at: now }).where('product_id', '=', a).execute();
    await database.updateTable('offers').set({ settlement_price: '95.00', settlement_total_amount: '95.00', settlement_verified_at: now, settlement_payment_method: 'alipay', captured_at: now }).where('product_id', '=', b).execute();
    const page = await readPublished({ standardProductId: String(standardOne), detailKind: 'offers', detailPageSize: 50, tags: [], limit: 20 });
    assert.equal(page.items[0]?.minPrice, '95.00');
    assert.deepEqual(page.items[0]?.offers.map(offer => offer.productId), [c, a].map(String));
    assert.deepEqual(detailOffers(page.items[0]!).map(offer => offer.productId).slice(0, 3), [c, b, a].map(String));
    assert.equal(detailOffers(page.items[0]!).find(offer => offer.productId === String(c))?.price, '1.00');
    const offerA = detailOffers(page.items[0]!).find(offer => offer.productId === String(a));
    assert.equal(offerA?.listedPrice, '90.00');
    assert.equal(offerA?.priceStatus, 'verified');
    assert.equal(offerA?.paymentMethod, 'alipay');
    {
      const filtered = await readPublished({ standardProductId: String(standardOne), detailKind: 'offers', detailPageSize: 50, priceMin: '96', priceMax: '99', tags: [], limit: 20 });
      assert.equal(filtered.offerTotal, 1);
      assert.equal(filtered.items[0]?.minPrice, '98.00');
      assert.deepEqual(filtered.items[0]?.offers.map(offer => offer.productId), [String(a)]);
    }
    for (const detailKind of ['offers', 'shops'] as const) {
      const filtered = await readPublished({ standardProductId: String(standardOne), detailKind, detailPageSize: 50, priceMin: '96', priceMax: '99', tags: [], limit: 20 });
      assert.equal(filtered.items[0]?.detail?.total, 1);
      const entry = filtered.items[0]?.detail?.entries[0];
      assert.equal(entry && ('offer' in entry ? entry.offer.price : entry.price), '98.00');
    }
    await database.insertInto('product_tags').values({ product_id: a, name: 'bulk_purchase', value: jsonb('bundle') }).execute();
    assert.ok((await repository.facets({ priceMin: '96', priceMax: '99', tags: [] })).tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'bundle'));
    assert.ok(!(await repository.facets({ priceMax: '94', tags: [] })).tagFacets.some(tag => tag.name === 'bulk_purchase'));
  });

  test('quote expiry is independent of crawler scheduling', () => {
    assert.equal(defaultQuotePolicy({ CRAWLER_TARGET_INTERVAL_MS: '2500' }).ttlMs, 8_100_000);
    assert.equal(defaultQuotePolicy({ CATALOG_QUOTE_TTL_MS: '900000' }).ttlMs, 900000);
  });

  test('old payment observations remain comparable across page, detail, search and facets', async context => {
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
    const captured = new Date(Date.now() - 7 * 86_400_000);
    await database.updateTable('offers').set({ captured_at: captured, settlement_verified_at: captured }).execute();
    for (const query of [{}, { search: 'Widget' }, { priceMin: '0' },
      { standardProductId: String(standardOne), detailKind: 'offers' },
      { standardProductId: String(standardOne), detailKind: 'shops' }] as const) {
      const page = await readPublished({ ...query, tags: [], limit: 20 });
      assert.equal(page.total, 'standardProductId' in query ? 1 : 2);
      assert.equal(page.items[0]?.offers[0]?.priceStatus, 'verified');
      assert.equal(page.items[0]?.minPrice, '10.00');
      assert.equal(Date.parse(page.items[0]!.offers[0]!.capturedAt), captured.getTime());
      assert.equal(page.nextExpiryAt, null);
      const entry = page.items[0]?.detail?.entries[0];
      if (entry) assert.equal('offer' in entry ? entry.offer.price : entry.price, '10.00');
    }
    assert.ok((await repository.facets({ tags: [] })).tagFacets.some(tag => tag.name === 'access_channel' && tag.value === 'web'));
    context.mock.timers.tick(7 * 86_400_000);
    assert.equal((await readPublished({ tags: [], limit: 20 })).total, 2);
  });

  test('missing payment prices use explicit listed-price estimates across catalog views, filters and cursors', async () => {
    await database.updateTable('offers').set({ settlement_price: null, settlement_quantity: null, settlement_total_amount: null, settlement_verified_at: null, settlement_payment_method: null }).execute();
    const newer = await addSku(shopOne, 'newer-unknown', '1.00');
    await database.updateTable('offers').set({ settlement_price: null, settlement_quantity: null, settlement_total_amount: null, settlement_verified_at: null, settlement_payment_method: null }).where('product_id', '=', newer).execute();
    const first = await readPublished({ sort: 'price', tags: [], limit: 1 });
    assert.equal(first.items[0]?.minPrice, null);
    assert.equal(first.items[0]?.offers[0]?.productId, String(newer));
    assert.equal(first.items[0]?.offers[0]?.priceStatus, 'estimated');
    assert.equal(first.items[0]?.offers[0]?.paymentMethod, '支付价（预估：售价）');
    assert.equal(first.items[0]?.offers[0]?.priceVerifiedAt, null);
    assert.equal(first.items[0]?.offers[0]?.priceExpiresAt, first.items[0]?.offers[0]?.inventoryExpiresAt);
    assert.equal(decodeCatalogCursor(first.nextCursor!).sortValue, 'Infinity');
    const next = await readPublished({ sort: 'price', tags: [], limit: 1, cursor: first.nextCursor });
    assert.equal(next.items[0]?.id, String(standardTwo));
    assert.equal(next.nextCursor, undefined);
    await database.updateTable('offers').set({ settlement_price: '99.00', settlement_quantity: 1, settlement_total_amount: '99.00', settlement_verified_at: new Date(), settlement_payment_method: 'alipay' }).where('product_id', '=', productTwo).execute();
    const verifiedFirst = await readPublished({ sort: 'price', tags: [], limit: 20 });
    assert.deepEqual(verifiedFirst.items.map(item => item.id), [standardTwo, standardOne].map(String));
    for (const query of [{}, { detailKind: 'offers' }, { detailKind: 'shops' }] as const) {
      const page = await readPublished({ ...query, standardProductId: String(standardOne), priceMax: '2', tags: [], limit: 20 });
      assert.equal(page.offerTotal, 1);
      assert.equal(page.items[0]?.minPrice, null);
      assert.equal(page.items[0]?.offers[0]?.priceStatus, 'estimated');
    }
    assert.equal((await database.selectFrom('offers').select('settlement_price').where('product_id', '=', newer).executeTakeFirstOrThrow()).settlement_price, null);
  });

  test('old estimated listings survive time but respect shop disable and explicit stock updates', async context => {
    await database.updateTable('offers').set({ captured_at: new Date(Date.now() - 7 * 86_400_000),
      settlement_price: null, settlement_quantity: null, settlement_total_amount: null, settlement_verified_at: null, settlement_payment_method: null }).execute();
    context.mock.timers.tick(7 * 86_400_000);
    const page = await readPublished({ tags: [], limit: 20 });
    assert.equal(page.total, 2);
    assert.ok(page.items.every(item => item.offers[0]?.priceStatus === 'estimated'));
    await database.updateTable('shops').set({ enabled: false }).where('id', '=', shopOne).execute();
    assert.equal((await readPublished({ tags: [], limit: 20 })).total, 0);
    await database.updateTable('shops').set({ enabled: true }).where('id', '=', shopOne).execute();
    await database.updateTable('offers').set({ stock_available: false }).where('product_id', '=', productTwo).execute();
    assert.deepEqual((await readPublished({ tags: [], limit: 20 })).items.map(item => item.id), [String(standardOne)]);
  });

  test('default CNY excludes cheaper foreign quotes while explicit currency preserves their verified price', async () => {
    const dollars = await addSku(shopOne, 'cheap-usd', '0.01', [{ name: 'bulk_purchase', value: 'bundle' }]);
    await database.updateTable('offers').set({ currency: 'USD' }).where('product_id', '=', dollars).execute();
    const cny = await readPublished({ tags: [], limit: 20 });
    assert.equal(cny.items[0]?.minPrice, '10.00');
    assert.ok(!cny.items[0]?.offers.some(offer => offer.productId === String(dollars)));
    assert.equal((await readPublished({ currency: 'USD', tags: [], limit: 20 })).items[0]?.minPrice, '0.01');
    assert.ok(!(await repository.facets({ tags: [] })).tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'bundle'));
    assert.ok((await repository.facets({ currency: 'USD', tags: [] })).tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'bundle'));
  });

  test('temporary shop failures retain the last observed quote without changing its capture time', async () => {
    const before = await readPublished({ tags: [], limit: 20 });
    await database.updateTable('shops').set({ last_error: 'temporary timeout', last_fetch_at: new Date() }).where('id', '=', shopOne).execute();
    assert.deepEqual(await readPublished({ tags: [], limit: 20 }), before);
  });



  test('searches retain observations and empty matches need no expiry retry', async () => {
    await database.updateTable('offers').set({
      captured_at: new Date(Date.now() - quotePolicy.ttlMs + 10),
      settlement_verified_at: new Date(Date.now() - quotePolicy.ttlMs + 5),
    }).where('product_id', '=', productTwo).execute();
    {
      const page = await readPublished({ search: 'Widget One', tags: [], limit: 20 });
      assert.deepEqual(page.items.map(item => item.id), [String(standardOne)]);
      assert.equal(page.nextExpiryAt!, null);
      const empty = await readPublished({ search: 'no-such-product', tags: [], limit: 20 });
      assert.equal(empty.total, 0);
      assert.equal(empty.nextExpiryAt, null);
    }
    const facets = await repository.facets({ search: 'Widget One', tags: [] });
    assert.equal(facets.nextExpiryAt!, null);
    assert.equal((await repository.facets({ search: 'no-such-product', tags: [] })).nextExpiryAt, null);
  });



  test('cursor lookahead prices cannot invalidate the current page in either catalog view', async () => {
    await database.updateTable('offers').set({
      settlement_verified_at: new Date(Date.now() - quotePolicy.ttlMs + 5),
    }).where('idempotency_key', '=', 'two-visible').execute();
    {
      const first = await readPublished({ tags: [], limit: 1 });
      assert.deepEqual(first.items.map(item => item.id), [String(standardOne)]);
      assert.equal(first.nextExpiryAt!, null);
      assert.ok(first.nextCursor, 'metadata lookahead must still preserve pagination');
      const second = await readPublished({ tags: [], limit: 1, cursor: first.nextCursor });
      assert.deepEqual(second.items.map(item => item.id), [String(standardTwo)]);
      assert.equal(second.nextExpiryAt!, null);
    }
  });

  test('platform navigation retains other matching platforms regardless of capture time', async () => {
    await database.updateTable('standard_products').set({ platform: 'openai' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ platform: 'anthropic' }).where('id', '=', standardTwo).execute();
    await database.updateTable('offers').set({
      captured_at: new Date(Date.now() - quotePolicy.ttlMs + 10),
      settlement_verified_at: new Date(Date.now() - quotePolicy.ttlMs + 5),
    }).where('product_id', '=', productTwo).execute();
    for (const search of [undefined, 'Widget']) {
      const page = await readPublished({ platform: 'openai', search, tags: [], limit: 20 });
      assert.deepEqual(page.items.map(item => item.id), [String(standardOne)]);
      assert.ok(page.platformFacets.includes('anthropic'));
      assert.equal(page.nextExpiryAt!, null);
      const facets = await repository.facets({ platform: 'openai', search, tags: [] });
      assert.equal(facets.nextExpiryAt!, null);
    }
  });

  test('new stock observations refresh page counts and facets within five seconds', async context => {
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
    const cache = createCache();
    const service = new CatalogService(repository, cache);
    try {
      assert.equal((await service.getCatalog({})).total, 2);
      assert.ok((await service.getFacets({})).tagFacets.some(tag => tag.value === 'web'));
      await database.updateTable('offers').set({ stock_available: false }).where('product_id', '=', productOne).execute();
      assert.equal((await service.getCatalog({})).total, 2);
      await publishChanges();
      context.mock.timers.tick(5000);
      assert.equal((await service.getCatalog({})).total, 1);
      assert.ok(!(await service.getFacets({})).tagFacets.some(tag => tag.value === 'web'));
    } finally { await cache.disconnect(); }
  });

  test('browsing uses one statement snapshot and classifies each standard only once', async () => {
    await addRankingChoices();
    for (const sort of ['default', 'price', 'updated'] as const) {
      statements.length = 0;
      const page = await readPublished({ sort, tags: [], limit: 1 });
      assert.equal(page.items.length, 1);
      assert.equal(statements.filter(statement => statement.startsWith('with catalog_groups')).length, 1);
      assert.ok(!statements.some(statement => statement.startsWith('fetch forward')));
    }
    const plan: any = await repository.explain({ tags: [], limit: 1 });
    const nodes: any[] = [];
    const visit = (node: any) => { nodes.push(node); for (const child of node.Plans ?? []) visit(child); };
    visit(plan[0].Plan);
    const standards = nodes.find(node => node['Subplan Name'] === 'CTE catalog_standards');
    assert.equal(standards?.['Actual Rows'], 2);
    assert.equal(standards?.['Actual Loops'], 1);
  });

  test('cold catalog searches and purchase filters read one prepared projection statement', async () => {
    for (const input of [
      {}, { search: 'Widget' },
      { tags: [{ name: 'supported_client', value: 'red' }] },
    ]) {
      statements.length = 0;
      const page = await readPublished({ tags: [], limit: 20, ...input });
      assert.equal(page.total, 2);
      const reads = statements.filter(statement => statement.startsWith('with catalog_groups'));
      assert.equal(reads.length, 1, 'all catalog data comes from one statement snapshot');
      assert.match(reads[0]!, /catalog_read_offers/u);
      assert.doesNotMatch(reads[0]!, /join products\b/u);
      assert.match(reads[0]!, /from offers o where o\.product_id = r\.product_id\s+order by o\.captured_at desc, o\.id desc limit 1/u);
    }
    statements.length = 0;
    await repository.facets({ search: 'Widget', tags: [] });
    const reads = statements.filter(statement => statement.startsWith('with catalog_groups'));
    assert.equal(reads.length, 1);
    assert.ok(statements.includes('set local jit = off'));
    assert.match(reads[0]!, /catalog_read_offers/u);
    assert.doesNotMatch(reads[0]!, /from offers\b|join products\b/u);
  });

  test('dedicated facet options match eligible readable offer facts without pages or counts', async () => {
    await addPurchaseChoices();
    const service = new CatalogService(repository, createCache({ ttl: 30_000 }));
    for (const input of [
      {}, { platform: 'openai' }, { platform: 'chatgpt' }, { platform: 'other' },
      { q: 'Plus' }, { q: 'Plus covered' }, { q: 'definitely-no-match' },
      { tags: [{ name: 'region', value: 'us' }, { name: 'sms_verification', value: 'verified' }] },
      { tags: [{ name: 'duration', value: 30 }] }, { tags: [{ name: 'region', value: 'jp' }] },
    ]) {
      const query = normalizeCatalogQuery(input);
      const eligible = await readPublished({ platform: query.platform, search: query.search, tags: [], limit: 100 });
      const details = await Promise.all(eligible.items.map(item => repository.search({
        platform: query.platform, search: query.search, tags: [], limit: 1, standardProductId: item.id,
        detailKind: 'offers', detailPageSize: 50,
      })));
      const facts = details.flatMap(page => page.items.flatMap(item =>
        item.detail!.entries.flatMap(entry => ('offer' in entry ? entry.offer : entry).tags)));
      const expected = [...facts.filter(isFilterableProductTag), ...query.tags];
      const keys = (tags: readonly PurchaseTag[]) => [...new Set(tags.map(tag => tag.name + ':' + tagValueKey(tag.value)))].sort();
      const result = await service.getFacets(input);
      assert.deepEqual(keys(result.tagFacets), keys(expected));
      assert.equal('tagFacets' in eligible, false);
      assert.ok(result.tagFacets.every(tag => Number.isInteger(tag.priority) && tag.priority >= 0 && !('count' in tag)));
      assert.deepEqual(Object.keys(result), ['tagFacets', 'nextExpiryAt']);
    }
  });

  test('multiword facet searches avoid JIT and restore the caller transaction setting', async () => {
    await database.transaction().execute(async tx => {
      await sql`set local jit = on`.execute(tx);
      await sql`set local jit_above_cost = 0`.execute(tx);
      const repo = new CatalogRepository(tx, quotePolicy);
      const plan = await repo.explainFacets({ search: 'widget source', tags: [] });
      assert.equal((plan as { JIT?: unknown }[])[0]?.JIT, undefined);
      assert.deepEqual((await sql<{ jit: string }>`show jit`.execute(tx)).rows[0], { jit: 'on' });
    });
  });

  test('stored facet projection preserves readable rules and updates inside the source transaction', async () => {
    const declared = PURCHASE_ATTRIBUTE_DEFINITIONS.flatMap(({ name, values }) => values.map(({ value }) => ({ name, value })));
    const numeric = [{ name: 'duration', value: 360 }, { name: 'duration', value: 31 }];
    const hidden = [{ name: 'warranty_detail', value: 'merchant-only text' }, { name: 'region', value: 'unsupported-region' },
      { name: 'access', value: 'unconfirmed' }, { name: 'duration', value: '0 days' }, { name: 'warranty_days', value: '0' }];
    const result = await sql<{ tags: PurchaseTag[] }>`
      select catalog_readable_facets(${JSON.stringify([...declared, ...numeric, ...hidden])}::jsonb) as tags
    `.execute(database);
    const keys = (tags: PurchaseTag[]) => tags.map(tag => tag.name + ':' + tagValueKey(tag.value)).sort();
    assert.deepEqual(keys(result.rows[0]!.tags), keys([...declared, ...numeric]));
    const before = await repository.facets({ tags: [] });
    await assert.rejects(database.transaction().execute(async tx => {
      await tx.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
      const changed = await new CatalogRepository(tx, quotePolicy).facets({ tags: [] });
      assert.ok(changed.tagFacets.some(tag => tag.name === 'access_channel' && tag.value === 'web'));
      throw new Error('rollback-facet-change');
    }), /rollback-facet-change/);
    assert.deepEqual(await repository.facets({ tags: [] }), before);
  });

  test('facet existence checks honor latest stock, visibility and shop health immediately', async () => {
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
    const hasDedicated = async (repo: CatalogRepository) => (await repo.facets({ tags: [] })).tagFacets
      .some(tag => tag.name === 'access_channel' && tag.value === 'web');
    assert.equal(await hasDedicated(repository), true);
    const changes = [
      (tx: Kysely<DatabaseSchema>) => tx.updateTable('offers').set({ stock_available: false }).where('idempotency_key', '=', 'one-new').execute(),
      (tx: Kysely<DatabaseSchema>) => tx.updateTable('offers').set({ is_stale: true }).where('idempotency_key', '=', 'one-new').execute(),
      (tx: Kysely<DatabaseSchema>) => tx.updateTable('products').set({ deleted_at: new Date() }).where('id', '=', productOne).execute(),
      (tx: Kysely<DatabaseSchema>) => tx.updateTable('standard_products').set({ hidden: true }).where('id', '=', standardOne).execute(),
      (tx: Kysely<DatabaseSchema>) => tx.updateTable('standard_products').set({ verification_state: 'quarantined' }).where('id', '=', standardOne).execute(),
      (tx: Kysely<DatabaseSchema>) => tx.updateTable('shops').set({ enabled: false }).where('id', '=', shopOne).execute(),
    ];
    for (const change of changes) {
      await assert.rejects(database.transaction().execute(async tx => {
        await change(tx);
        assert.equal(await hasDedicated(new CatalogRepository(tx, quotePolicy)), false);
        throw new Error('rollback-facet-eligibility');
      }), /rollback-facet-eligibility/);
      assert.equal(await hasDedicated(repository), true);
    }
    await addOfferHistory();
    const plan = await repository.explainFacets({ tags: [] });
    assertCatalogPlan(plan);
    assert.doesNotMatch(JSON.stringify(plan), /product_totals|ranked_shops|catalog_items|WindowAgg/);
  });

  async function addRankingChoices() {
    const shops = await database.insertInto('shops').values(['second', 'third'].map(name => ({
      platform: 'alpha', url: `https://${name}.invalid`, name, last_fetch_at: null, last_error: null, deleted_at: null,
    }))).returning('id').execute();
    const blue = await addSku(shopOne, 'blue', '2.00', [{ name: 'supported_client', value: 'blue' }]);
    const second = await addSku(shops[0]!.id, 'second-red', '9.00', [{ name: 'supported_client', value: 'red' }]);
    const tied = await addSku(shops[0]!.id, 'second-tied', '9.00', [{ name: 'supported_client', value: 'red' }]);
    const third = await addSku(shops[1]!.id, 'third-red', '10.00', [{ name: 'supported_client', value: 'red' }]);
    return { blue, second, tied, third };
  }

  test('pages quote and shop details before serialization with stable ties and exact totals', async () => {
    const { blue, second, tied, third } = await addRankingChoices();
    const extra: bigint[] = [];
    for (let index = 0; index < 4; index += 1) {
      const shop = await database.insertInto('shops').values({ platform: 'alpha', name: `Detail ${index}`, url: `https://detail-${index}.invalid` }).returning('id').executeTakeFirstOrThrow();
      extra.push(await addSku(shop.id, `detail-${index}-first`, '10.00', [{ name: 'supported_client', value: 'red' }]));
      extra.push(await addSku(shop.id, `detail-${index}-tied`, '10.00', [{ name: 'supported_client', value: 'red' }]));
    }
    const service = new CatalogService(repository, createCache({ ttl: 30_000 }));
    for (const detailKind of ['offers', 'shops'] as const) {
      const expected = (detailKind === 'offers' ? [blue, second, tied, productOne, third, ...extra] : [blue, second, third, extra[0]!, extra[2]!, extra[4]!, extra[6]!]).map(String);
      const actual: string[] = [];
      for (let detailPage = 0; detailPage <= Math.ceil(expected.length / 2); detailPage += 1) {
        const result = await service.getCatalog({ standardProductId: String(standardOne), detailKind, detailPage, detailPageSize: 2 });
        const item = result.items[0]!;
        assert.equal(result.items.length, 1);
        assert.equal(item.productCount, 13);
        assert.equal(item.shopCount, 7);
        assert.equal(item.offers.length, 4);
        assert.equal('allOffers' in item, false);
        assert.equal(item.detail?.kind, detailKind);
        assert.equal(item.detail?.page, detailPage);
        assert.equal(item.detail?.pageSize, 2);
        assert.equal(item.detail?.total, expected.length);
        const ids = item.detail!.entries.map(entry => 'offer' in entry ? entry.offer.productId : entry.productId);
        assert.deepEqual(ids, expected.slice(detailPage * 2, detailPage * 2 + 2));
        actual.push(...ids);
        if (item.detail?.kind === 'shops') for (const entry of item.detail.entries) {
          assert.equal(entry.key, entry.offer.shopId);
          assert.equal(entry.name, entry.offer.shop);
          assert.equal(entry.count, entry.offer.productId === String(third) ? 1 : 2);
        }
      }
      assert.deepEqual(actual, expected);
      assert.equal(new Set(actual).size, expected.length);
      const plan: any = await repository.explain({ standardProductId: String(standardOne), detailKind, detailPage: 1, detailPageSize: 2, tags: [], limit: 20 });
      const nodes: any[] = [];
      const visit = (node: any) => { nodes.push(node); for (const child of node.Plans ?? []) visit(child); };
      visit(plan[0].Plan);
      const details = nodes.find(node => node['Subplan Name'] === 'CTE detail_skus');
      assert.ok(details?.Plans?.some((node: any) => node['Node Type'] === 'Limit'),
        'each standard product detail must be limited before JSON aggregation');
      assert.equal(details?.['Actual Rows'], 2);
    }
    await publishChanges();
    const summary = await service.getCatalog({ standardProductId: String(standardOne) });
    assert.equal(summary.items[0]?.offers.length, 4);
    assert.equal(summary.items[0]?.productCount, 13);
    assert.equal(summary.items[0]?.detail, undefined);
  });

  test('detail pages apply purchase and search filters before totals and shop winners', async () => {
    const { second, tied, third } = await addRankingChoices();
    const service = new CatalogService(repository, createCache({ ttl: 30_000 }));
    for (const detailKind of ['offers', 'shops'] as const) {
      const input = { standardProductId: String(standardOne), detailKind, detailPageSize: 2,
        platform: 'alpha', q: 'widget', tag: { name: 'supported_client', value: 'red' } };
      const first = (await service.getCatalog(input)).items[0]!;
      const secondPage = (await service.getCatalog({ ...input, detailPage: 1 })).items[0]!;
      const entries = [...first.detail!.entries, ...secondPage.detail!.entries];
      assert.equal(first.productCount, 4);
      assert.equal(first.shopCount, 3);
      assert.deepEqual(entries.map(entry => 'offer' in entry ? entry.offer.productId : entry.productId),
        (detailKind === 'offers' ? [second, tied, productOne, third] : [second, productOne, third]).map(String));
      if (first.detail?.kind === 'shops') assert.equal(first.detail.entries[0]?.count, 2);
      const empty = await service.getCatalog({ ...input, tag: { name: 'supported_client', value: 'missing' } });
      assert.deepEqual(empty.items, []);
      assert.equal(empty.total, 0);
      assert.equal(empty.offerTotal, 0);
    }
  });

  test('friendly service names are consistent in navigation, details, search and facets', async () => {
    await database.updateTable('standard_products').set({
      name: 'openai / chatgpt_card_binding_service / standard', platform: 'openai',
      canonical_family: 'openai', canonical_product: 'chatgpt_card_binding_service', canonical_tier: 'standard',
    }).where('id', '=', standardOne).execute();
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'bulk_purchase', value: jsonb('supported') }).execute();
    const metadata = await repository.publicProduct(String(standardOne));
    assert.equal(metadata?.name, 'ChatGPT 绑卡服务');
    assert.equal(metadata?.kind, '其他');
    assert.equal((await repository.publicProducts()).items.find(item => item.id === String(standardOne))?.name, 'ChatGPT 绑卡服务');
    for (const search of ['ChatGPT 绑卡服务', 'chatgpt_card_binding_service']) {
      const page = await readPublished({ search, tags: [], limit: 20 });
      assert.deepEqual(page.items.map(item => [item.id, item.name]), [[String(standardOne), 'ChatGPT 绑卡服务']]);
      assert.ok((await repository.facets({ search, tags: [] })).tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'supported'));
    }
    assert.equal((await readPublished({ tags: [], limit: 20 })).items[0]?.name, 'ChatGPT 绑卡服务');
    assert.equal((await readPublished({ standardProductId: String(standardOne), detailKind: 'offers', tags: [], limit: 20 })).items[0]?.name, 'ChatGPT 绑卡服务');
    const stored = await database.selectFrom('standard_products').select(['name', 'canonical_product']).where('id', '=', standardOne).executeTakeFirstOrThrow();
    assert.deepEqual(stored, { name: 'openai / chatgpt_card_binding_service / standard', canonical_product: 'chatgpt_card_binding_service' });
  });

  test('humanized free, compound tier and SMS names remain searchable', async () => {
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'bulk_purchase', value: jsonb('supported') }).execute();
    for (const [family, product, tier, name] of [
      ['edu', 'email', 'free', '教育 邮箱 免费版'],
      ['apple', 'itunes_gift_card', 'us_10_usd', 'Apple iTunes 礼品卡 美区 10 USD'],
      ['telecom', 'roaming_data_sim', '40gb_365_days', '电信 漫游流量卡 40gb 365 天'],
      ['cursor', 'cursor_sms', 'standard', 'Cursor 手机接码'],
    ]) {
      await database.updateTable('standard_products').set({
        name: `${family} / ${product} / ${tier}`, canonical_family: family, canonical_product: product, canonical_tier: tier,
      }).where('id', '=', standardOne).execute();
      const page = await readPublished({ search: name, tags: [], limit: 20 });
      assert.deepEqual(page.items.map(item => [item.id, item.name]), [[String(standardOne), name]]);
      assert.ok((await repository.facets({ search: name, tags: [] })).tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'supported'));
    }
  });

  test('detail searches match quote titles, specs and visible descriptions', async () => {
    await database.updateTable('products').set({ source_description: '<p title="隐藏词">支持<b>离线</b>，不支持续费</p>' }).where('id', '=', productOne).execute();
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'bulk_purchase', value: jsonb('supported') }).execute();
    const other = await database.insertInto('shops').values({ name: '其他商铺', platform: 'alpha', url: 'https://other-shop.invalid', enabled: true }).returning('id').executeTakeFirstOrThrow();
    const matchingName = await addSku(other.id, 'name-match', '12');
    const specOnly = await addSku(other.id, 'spec-only', '13');
    await database.updateTable('products').set({ name: '星河账号', spec: '' }).where('id', '=', matchingName).execute();
    await database.updateTable('products').set({ name: '普通账号', spec: '星河' }).where('id', '=', specOnly).execute();
    for (const detailKind of ['offers', 'shops'] as const) {
      const page = await readPublished({ standardProductId: String(standardOne), detailKind, search: '星河', tags: [], limit: 20, detailPageSize: 50 });
      const item = page.items[0]!;
      const ids = item.detail!.entries.map(entry => 'offer' in entry ? entry.offer.productId : entry.productId);
      assert.ok(ids.includes(String(matchingName)), 'quote name must match');
      assert.equal(ids.includes(String(specOnly)), detailKind === 'offers');
      assert.equal(item.productCount, 2);
      assert.equal(item.shopCount, 1);
    }
    const service = new CatalogService(repository, createCache());
    const literal = { standardProductId: String(standardOne), q: 'ＬＡＲＧＥ 支持离线', searchMode: 'literal', currency: 'CNY' };
    const result = await service.getCatalog({ ...literal, detailKind: 'offers' });
    assert.deepEqual(detailOffers(result.items[0]!).map(offer => offer.productId), [String(productOne)]);
    assert.ok(!JSON.stringify(result).includes('隐藏词'));
    for (const q of ['支持续费', '隐藏词']) {
      assert.equal((await service.getCatalog({ ...literal, detailKind: 'offers', q })).total, 0);
    }
    const facets = await service.getFacets(literal);
    assert.ok(facets.tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'supported'));
  });

  test('shop and price filters precede detail totals, shop winners and every stable offer sort', async () => {
    const { second, tied, third } = await addRankingChoices();
    const secondShop = (await database.selectFrom('products').select('shop_id').where('id', '=', second).executeTakeFirstOrThrow()).shop_id;
    const thirdShop = (await database.selectFrom('products').select('shop_id').where('id', '=', third).executeTakeFirstOrThrow()).shop_id;
    await database.updateTable('shops').set({ name: 'ＳＨＯＰ％＿ first' }).where('id', '=', shopOne).execute();
    await database.updateTable('shops').set({ name: 'Shop%_ second' }).where('id', '=', secondShop).execute();
    await database.updateTable('shops').set({ name: 'ShopXX third' }).where('id', '=', thirdShop).execute();
    const middle = await addSku(shopOne, 'middle-red', '9.50', [{ name: 'supported_client', value: 'red' }]);
    const dollars = await addSku(shopOne, 'dollars-red', '9.25', [{ name: 'supported_client', value: 'red' }]);
    await database.updateTable('offers').set({ currency: 'USD' }).where('product_id', '=', dollars).execute();
    await database.updateTable('offers').set({ captured_at: new Date('2026-10-01T00:00:00Z') }).where('product_id', '=', middle).execute();
    await database.updateTable('offers').set({ captured_at: new Date('2026-09-10T00:30:00Z') }).where('product_id', 'in', [second, tied]).execute();
    const service = new CatalogService(repository, createCache({ ttl: 30_000 }));
    const input = { standardProductId: String(standardOne), platform: 'alpha', q: 'widget', tag: { name: 'supported_client', value: 'red' },
      shopQuery: '  ＳＨＯＰ％＿ ', priceMin: '9', priceMax: '10' };
    const expectations = {
      price: { offers: [second, tied, middle, productOne], shops: [second, middle] },
      priceDesc: { offers: [productOne, middle, second, tied], shops: [productOne, second] },
      updated: { offers: [middle, productOne, second, tied], shops: [middle, second] },
    };
    for (const detailKind of ['offers', 'shops'] as const) for (const offerSort of ['price', 'priceDesc', 'updated'] as const) {
      const expected = expectations[offerSort][detailKind].map(String);
      const actual: string[] = [];
      for (let detailPage = 0; detailPage <= expected.length; detailPage += 1) {
        const page = await service.getCatalog({ ...input, detailKind, offerSort, detailPage, detailPageSize: 1 });
        assert.equal(page.total, 1);
        assert.equal(page.offerTotal, 4);
        const item = page.items[0]!;
        assert.equal(item.productCount, 4);
        assert.equal(item.shopCount, 2);
        assert.equal(item.minPrice, '9.00');
        assert.deepEqual(item.offers.map(offer => offer.productId), expectations[offerSort].shops.map(String));
        assert.equal(item.detail?.total, expected.length);
        const ids = item.detail!.entries.map(entry => 'offer' in entry ? entry.offer.productId : entry.productId);
        assert.deepEqual(ids, expected.slice(detailPage, detailPage + 1));
        actual.push(...ids);
        if (item.detail?.kind === 'shops') for (const entry of item.detail.entries) assert.equal(entry.count, 2);
      }
      assert.deepEqual(actual, expected);
    }
    const oneShop = await service.getCatalog({ ...input, shopId: String(shopOne), detailKind: 'offers' });
    assert.equal(oneShop.offerTotal, 2);
    assert.equal(oneShop.items[0]?.shopCount, 1);
    const usd = await service.getCatalog({ ...input, currency: 'USD', detailKind: 'offers' });
    assert.deepEqual(usd.items[0]?.detail?.entries.map(entry => 'offer' in entry ? entry.offer.productId : entry.productId), [String(dollars)]);
    const summary = await service.getCatalog({ shopId: String(secondShop), priceMin: '9', priceMax: '9' });
    assert.equal(summary.offerTotal, 2);
    assert.deepEqual(summary.items[0]?.offers.map(offer => offer.productId), [String(second)]);
    assert.equal((await service.getCatalog({ ...input, shopQuery: 'ShopZZ' })).total, 0);
    assert.equal((await service.getCatalog({ ...input, priceMin: '10.01', priceMax: '11' })).total, 0);
  });

  test('facet options honor standard product, literal shop name, shop id, price and currency scope', async () => {
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
    await database.insertInto('product_tags').values({ product_id: productTwo, name: 'access_channel', value: jsonb('api') }).execute();
    await database.updateTable('shops').set({ name: 'ＳＨＯＰ％＿' }).where('id', '=', shopOne).execute();
    const dollars = await addSku(shopOne, 'redemption-usd', '10.00', [{ name: 'bulk_purchase', value: 'bundle' }]);
    await database.updateTable('offers').set({ currency: 'USD' }).where('product_id', '=', dollars).execute();
    const service = new CatalogService(repository, createCache({ ttl: 30_000 }));
    const input = { standardProductId: String(standardOne), shopQuery: ' Shop%_ ', shopId: String(shopOne), q: 'widget', priceMin: '0', priceMax: '10' };
    const facets = await service.getFacets(input);
    assert.ok(facets.tagFacets.some(tag => tag.name === 'access_channel' && tag.value === 'web'));
    assert.ok(!facets.tagFacets.some(tag => tag.name === 'access_channel' && tag.value === 'api'));
    assert.ok(!facets.tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'bundle'));
    const usd = await service.getFacets({ ...input, currency: 'USD' });
    assert.ok(usd.tagFacets.some(tag => tag.name === 'bulk_purchase' && tag.value === 'bundle'));
    for (const filter of [{ shopQuery: 'ShopXX' }, { shopId: '9223372036854775807' }, { priceMax: '9.99' }, { standardProductId: '9223372036854775807' }]) {
      assert.deepEqual((await service.getFacets({ ...input, ...filter })).tagFacets, []);
    }
  });

  test('groups unknown platforms into other before pagination without changing product identities', async () => {
    const first = await readPublished({ platform: 'other', tags: [], limit: 1 });
    assert.equal(first.total, 2);
    assert.deepEqual(first.platformFacets, ['other']);
    assert.equal(first.items[0]?.platform, 'Alpha');
    assert.ok(first.nextCursor);
    const next = await readPublished({ platform: 'other', tags: [], limit: 1, cursor: first.nextCursor });
    assert.deepEqual(next.items.map(item => item.id), [standardTwo.toString()]);
    assert.equal(next.nextCursor, undefined);
    const tagged = await readPublished({ platform: 'other', search: 'widget', tags: [{ name: 'usage_warranty', value: '首登' }], limit: 20 });
    assert.deepEqual(tagged.items.map(item => item.id), [standardOne.toString()]);
  });

  test('summary pages bound quote payloads while keeping exact counts and full detail access', async () => {
    for (let i = 0; i < 7; i += 1) {
      const shop = await database.insertInto('shops').values({ platform: 'alpha', name: `Preview ${i}`, url: `https://preview-${i}.invalid` }).returning('id').executeTakeFirstOrThrow();
      await addSku(shop.id, `preview-${i}`, String(i + 1));
    }
    const service = new CatalogService(repository, createCache({ ttl: 30_000 }));
    await publishChanges();
    const page = await service.getCatalog({ limit: 1 });
    assert.equal(page.total, 2);
    assert.equal(page.items[0]?.offers.length, 4);
    assert.equal(page.items[0]?.shopCount, 8);
    assert.equal(page.items[0]?.productCount, 8);
    assert.equal('allOffers' in page.items[0]!, false);
    assert.equal(page.items[0]?.minPrice, '1.00');
    assert.ok(page.nextCursor);
    const detail = await service.getCatalog({ standardProductId: String(standardOne), detailKind: 'offers', detailPageSize: 10 });
    assert.equal(detail.items.length, 1);
    assert.equal(detail.items[0]?.detail?.entries.length, 8);
    const filtered = await service.getCatalog({ standardProductId: String(standardOne), detailKind: 'offers', tag: { name: 'usage_warranty', value: '首登' } });
    assert.deepEqual(filtered.items[0]?.detail?.entries.map(entry => (entry as { productId: string }).productId), [String(productOne)]);
  });

  test('filter endpoint includes readable conditions and preserves selected raw filters', async () => {
    const { covered30 } = await addPurchaseChoices();
    await database.insertInto('product_tags').values([
      { product_id: covered30, name: 'delivery', value: jsonb('account_password_backup_email_2fa') },
      { product_id: covered30, name: 'duration', value: jsonb('100刀') },
      { product_id: covered30, name: 'access', value: jsonb('独享') },
    ]).execute();
    const full = await readPublished({ tags: [], limit: 20 });
    const summary = await readPublished({ tags: [], limit: 20 });
    assert.equal(summary.total, full.total);
    assert.equal(summary.offerTotal, full.offerTotal);
    assert.equal('tagFacets' in full, false);
    assert.equal('tagFacets' in summary, false);
    const options = await repository.facets({ tags: [] });
    assert.ok(options.tagFacets.some(tag => tag.name === 'region' && tag.value === 'us'));
    assert.ok(!options.tagFacets.some(tag => tag.value === '100刀' || tag.value === 'account_password_backup_email_2fa'));
    assert.ok(options.tagFacets.some(tag => tag.name === 'subscription_warranty' && tag.value === '质保 30 天'));
    const filtered = await readPublished({ tags: [{ name: 'region', value: 'us' }], limit: 20 });
    assert.equal(filtered.offerTotal, 2);
    const selectedOptions = await repository.facets({ tags: [{ name: 'region', value: 'us' }] });
    assert.ok(selectedOptions.tagFacets.some(tag => tag.name === 'region' && tag.value === 'us'));
    assert.ok(selectedOptions.tagFacets.some(tag => tag.name === 'region' && tag.value === 'ph'));
    assert.deepEqual(filtered.items[0]?.offers[0]?.tags.find(tag => tag.name === 'region'), { name: 'region', value: 'us' });
  });

  test('empty catalog searches avoid the alias lookup entirely', async () => {
    const plan = await repository.explain({ tags: [], limit: 20 });
    assert.ok(!JSON.stringify(plan).includes('standard_product_aliases'));
  });

  test('unscoped facets do not load unused membership features', async () => {
    const plan = await repository.explainFacets({ tags: [] });
    const relations = new Set<string>();
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (typeof node['Relation Name'] === 'string') relations.add(node['Relation Name']);
      for (const child of Object.values(node)) walk(child);
    };
    walk(plan);
    assert.ok(!relations.has('products'), 'facet options must not fetch per-SKU membership snapshots');
    assert.ok(!relations.has('ai_job_input_members'), 'unscoped facets must not inspect feature jobs');
  });

  test('catalog requests read prepared attributes instead of inferring every SKU again', async () => {
    await addPurchaseChoices();
    await addOfferHistory();
    for (const query of [
      { tags: [], limit: 1 },
      { tags: [{ name: 'subscription_warranty', value: '质保 30 天' }], limit: 1 },
      { search: 'verified', tags: [], limit: 1 },
    ]) {
      const plan: any = await repository.explain(query);
      const nodes: any[] = [];
      const walk = (node: any) => { nodes.push(node); for (const child of node.Plans ?? []) walk(child); };
      walk(plan[0].Plan);
      assert.ok(!nodes.some(node => node['Subplan Name'] === 'CTE raw_tags'),
        'interactive reads must not parse merchant text and expand raw tags again');
      assert.ok(nodes.some(node => node['Relation Name'] === 'catalog_read_offers'),
        'catalog reads must use transactionally maintained purchase attributes');
      assertCatalogPlan(plan);
    }
  });

  test('prepared attributes follow typed tag edits atomically without inferring raw text', async () => {
    const facts = async (id: bigint) => (await sql<{ tags: PurchaseTag[]; revision: string }>`select tags, xmin::text as revision from catalog_product_facts where product_id = ${id}`.execute(database)).rows[0]!;
    const tags = async (id: bigint) => (await facts(id)).tags.filter(tag => tag.name === 'access_channel');
    await database.updateTable('products').set({ spec: '独享 质保30天' }).where('id', '=', productOne).execute();
    assert.deepEqual(await tags(productOne), []);
    const before = await facts(productOne);
    await database.updateTable('offers').set({ price: '12' }).where('product_id', '=', productOne).execute();
    await database.updateTable('products').set({ url: 'https://catalog.invalid/new-link' }).where('id', '=', productOne).execute();
    assert.deepEqual(await facts(productOne), before);
    await assert.rejects(database.transaction().execute(async tx => {
      await tx.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
      const row = await tx.selectFrom('catalog_product_facts').select('tags').where('product_id', '=', productOne).executeTakeFirstOrThrow();
      assert.ok((row.tags as unknown as PurchaseTag[]).some(tag => tag.name === 'access_channel'));
      throw new Error('rollback attribute edit');
    }), /rollback attribute edit/);
    assert.deepEqual(await facts(productOne), before);
    const tag = await database.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).returning('id').executeTakeFirstOrThrow();
    assert.deepEqual(await tags(productOne), [{ name: 'access_channel', value: 'web' }]);
    await database.updateTable('product_tags').set({ value: jsonb('api') }).where('id', '=', tag.id).execute();
    assert.deepEqual(await tags(productOne), [{ name: 'access_channel', value: 'api' }]);
    await database.updateTable('product_tags').set({ product_id: productTwo }).where('id', '=', tag.id).execute();
    assert.deepEqual(await tags(productOne), []);
    assert.deepEqual(await tags(productTwo), [{ name: 'access_channel', value: 'api' }]);
    await database.deleteFrom('product_tags').where('id', '=', tag.id).execute();
    assert.deepEqual(await tags(productTwo), []);
  });


  test('concurrent evidence and tag writers cannot overwrite prepared facts with an older snapshot', async () => {
    let firstReady!: () => void;
    let releaseFirst!: () => void;
    let secondReady!: (pid: number) => void;
    const ready = new Promise<void>(resolve => { firstReady = resolve; });
    const release = new Promise<void>(resolve => { releaseFirst = resolve; });
    const secondPid = new Promise<number>(resolve => { secondReady = resolve; });
    const first = database.transaction().execute(async tx => {
      await tx.updateTable('products').set({ spec: '独享' }).where('id', '=', productOne).execute();
      await tx.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
      firstReady();
      await release;
    });
    void first.catch(() => firstReady());
    await ready;
    const second = database.transaction().execute(async tx => {
      const pid = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx);
      secondReady(pid.rows[0]!.pid);
      await tx.insertInto('product_tags').values({ product_id: productOne, name: 'bulk_purchase', value: jsonb('bundle') }).execute();
    });
    void second.catch(() => secondReady(-1));
    try {
      const pid = await secondPid;
      let blocked = false;
      for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
        const result = await adminPool.query<{ blocked: boolean }>('select cardinality(pg_blocking_pids($1)) > 0 as blocked', [pid]);
        blocked = result.rows[0]!.blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(blocked, 'exercise an actual overlapping writer before releasing the first transaction');
    } finally {
      releaseFirst();
      await Promise.all([first, second]);
    }
    const tags = (await sql<{ tags: PurchaseTag[] }>`
      select tags from catalog_product_facts where product_id = ${productOne}
    `.execute(database)).rows[0]!.tags;
    assert.ok(tags.some(tag => tag.name === 'access_channel' && tag.value === 'web'));
    assert.ok(tags.some(tag => tag.name === 'bulk_purchase' && tag.value === 'bundle'));
  });

  test('purchase filters avoid nested rescans of materialized SKU facts', async () => {
    await database.updateTable('standard_products').set({ platform: 'openai' }).execute();
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'bulk_purchase', value: jsonb('required') }).execute();
    const query = normalizeCatalogQuery({ q: '', platform: 'openai', tag: JSON.stringify({ name: 'bulk_purchase', value: 'required' }),
      limit: 20, sort: 'default' });
    const page = await readPublished(query);
    assert.deepEqual(page.items.map(item => item.id), [String(standardOne)]);
    assert.equal(page.offerTotal, 1);
    assert.deepEqual(page.items[0]!.offers.map(offer => offer.productId), [String(productOne)]);
    const plan = await repository.explain(query);
    const walk = (node: any): void => {
      if (node['Node Type'] === 'Nested Loop' && /\bproduct_id\b/.test(node['Join Filter'] ?? '')) {
        assert.ok(!node.Plans?.some((child: any) => child['Parent Relationship'] === 'Inner'
          && child['Node Type'] === 'CTE Scan' && child['Actual Loops'] > 1
          && child['Actual Rows'] + (child['Rows Removed by Filter'] ?? 0) > 1),
        'joining facts by product ID must not repeatedly scan a multi-row materialization for every SKU');
      }
      for (const child of node.Plans ?? []) walk(child);
    };
    walk((plan as any[])[0].Plan);
  });

  test('platform facets compute attributes only for that platform while retaining global navigation', async () => {
    await database.updateTable('standard_products').set({ platform: 'cursor' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ platform: 'openai' }).where('id', '=', standardTwo).execute();
    await database.insertInto('product_tags').values([
      { product_id: productOne, name: 'access_channel', value: jsonb('web') },
      { product_id: productTwo, name: 'access_channel', value: jsonb('api') },
    ]).execute();
    const query = { platform: 'cursor', tags: [], limit: 1 };
    const page = await readPublished(query);
    assert.deepEqual(page.items.map(item => item.id), [String(standardOne)]);
    assert.deepEqual(page.platformFacets, ['openai', 'xai']);
    const options = await repository.facets(query);
    assert.ok(options.tagFacets.some(tag => tag.name === 'access_channel' && tag.value === 'web'));
    assert.ok(!options.tagFacets.some(tag => tag.name === 'access_channel' && tag.value === 'api'));
    const filtered = await readPublished({ ...query, tags: [{ name: 'access_channel', value: 'web' }] });
    assert.deepEqual(filtered.items, page.items);
    assert.deepEqual(filtered.platformFacets, page.platformFacets);
    const searched = await readPublished({ ...query, search: 'Widget Two' });
    assert.deepEqual(searched.items, []);
    assert.deepEqual(searched.platformFacets, ['openai']);
    const plan: any = await repository.explain(query);
    const nodes: any[] = [];
    const walk = (node: any) => { nodes.push(node); for (const child of node.Plans ?? []) walk(child); };
    walk(plan[0].Plan);
    const attributes = nodes.find(node => node['Subplan Name'] === 'CTE preview_skus');
    assert.equal(attributes?.['Actual Rows'], 1, 'only the selected platform needs quote payloads');
  });

  test('browsing reads only visible quote facts and agrees with paginated detail ranking', async () => {
    await addPurchaseChoices();
    await addRankingChoices();
    const compare = async (query: Parameters<CatalogRepository['search']>[0]) => {
      const summary = await readPublished(query);
      for (const item of summary.items) {
        const { cursor: _cursor, ...filters } = query;
        const detail = (await readPublished({ ...filters, standardProductId: item.id, detailKind: 'shops', detailPageSize: 4 })).items[0]!;
        assert.equal(item.minPrice, detail.minPrice);
        assert.equal(item.productCount, detail.productCount);
        assert.equal(item.shopCount, detail.shopCount);
        assert.deepEqual(item.offers, detail.detail!.entries.map(entry => 'offer' in entry ? entry.offer : entry));
      }
      assert.equal('tagFacets' in summary, false);
      return summary.nextCursor;
    };
    for (const sort of ['default', 'price', 'updated'] as const) {
      const query = { sort, tags: [], limit: 1 };
      const cursor = await compare(query);
      if (cursor) await compare({ ...query, cursor });
    }
    await compare({ tags: [{ name: 'subscription_warranty', value: '质保 30 天' }], limit: 1 });
    await addOfferHistory();
    const plan: any = await repository.explain({ tags: [], limit: 1 });
    assertCatalogPlan(plan);
    assert.doesNotMatch(JSON.stringify(plan), /facet_counts|facet_sums|facet_options/);
    const nodes: any[] = [];
    const walk = (node: any) => { nodes.push(node); for (const child of node.Plans ?? []) walk(child); };
    walk(plan[0].Plan);
    const attributes = nodes.find(node => node['Subplan Name'] === 'CTE preview_skus');
    assert.ok(attributes && attributes['Actual Rows'] <= 8, 'only four shops per visible product plus cursor lookahead need attributes');
    for (const platform of ['openai', 'other', 'missing']) await compare({ platform, tags: [], limit: 1 });
    await database.updateTable('shops').set({ last_error: 'fetch failed' }).where('id', '=', shopOne).execute();
    await compare({ tags: [], limit: 1 });
  });

  test('sorts the whole catalog by price and newest SKU before cursor pagination', async () => {
    const low = await readPublished({ sort: 'price', tags: [], limit: 1 });
    assert.equal(low.items[0]?.id, String(standardTwo));
    const next = await readPublished({ sort: 'price', tags: [], limit: 1, cursor: low.nextCursor });
    assert.equal(next.items[0]?.id, String(standardOne));
    assert.equal(next.nextCursor, undefined);
    await assert.rejects(repository.search({ sort: 'updated', tags: [], limit: 1, cursor: low.nextCursor }), { code: 'INVALID_CURSOR' });
    const newest = await addSku(shopOne, 'newest-expensive', '100');
    await database.updateTable('offers').set({ captured_at: new Date('2026-09-25T12:00:00Z') }).where('product_id', '=', newest).execute();
    const recent = await readPublished({ sort: 'updated', tags: [], limit: 1 });
    assert.equal(recent.items[0]?.id, String(standardOne));
    assert.equal(recent.items[0]?.minPrice, '10.00');
    const older = await readPublished({ sort: 'updated', tags: [], limit: 1, cursor: recent.nextCursor });
    assert.equal(older.items[0]?.id, String(standardTwo));
  });

  test('keeps sorted cursors stable on tied prices and restores a caller transaction JIT setting', async () => {
    await database.updateTable('offers').set({ price: '6.00', settlement_price: '6.00', settlement_total_amount: '6.00' }).where('product_id', '=', productOne).execute();
    const first = await readPublished({ sort: 'price', tags: [], limit: 1 });
    const second = await readPublished({ sort: 'price', tags: [], limit: 1, cursor: first.nextCursor });
    assert.deepEqual([first.items[0]?.id, second.items[0]?.id], [String(standardOne), String(standardTwo)]);
    await database.transaction().execute(async transaction => {
      await sql`set local jit = on`.execute(transaction);
      const page = await new CatalogRepository(transaction, quotePolicy).search({ tags: [], limit: 1 });
      assert.equal(page.items.length, 1);
      const setting = await sql<{ jit: string }>`show jit`.execute(transaction);
      assert.equal(setting.rows[0]?.jit, 'on');
    });
  });

  test('combines known aliases and keeps platform choices available when a group is selected', async () => {
    await database.updateTable('standard_products').set({ platform: ' OpenAI ' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ platform: 'CODEX' }).where('id', '=', standardTwo).execute();
    const known = await readPublished({ platform: 'openai', tags: [], limit: 20 });
    assert.equal(known.total, 2);
    assert.deepEqual(known.platformFacets, ['openai']);
    assert.deepEqual(known.items.map(item => item.platform), [' OpenAI ', 'CODEX']);
    assert.equal((await readPublished({ platform: 'other', tags: [], limit: 20 })).total, 0);

    await database.updateTable('standard_products').set({ platform: 'small-vendor' }).where('id', '=', standardTwo).execute();
    const selected = await readPublished({ platform: 'openai', tags: [], limit: 20 });
    assert.equal(selected.total, 1);
    assert.deepEqual(selected.platformFacets, ['openai', 'other']);
    const other = await readPublished({ platform: 'other', tags: [], limit: 20 });
    assert.deepEqual(other.items.map(item => item.id), [standardTwo.toString()]);
    assert.deepEqual((await repository.facets({ platform: 'other', tags: [] })).tagFacets, [{ name: 'supported_client', value: 'red', priority: 1 }]);
    assert.deepEqual(other.platformFacets, ['openai', 'other']);
  });

  test('moves Google Ad Grant and YouTube to other without hiding catalog search or details', async () => {
    await database.updateTable('standard_products').set({
      platform: 'google', canonical_family: 'google', canonical_product: 'gemini', canonical_tier: 'pro',
    }).where('id', '=', standardOne).execute();
    for (const [platform, family, product, tier, name] of [
      ['google', 'google', 'ad', 'grant', 'Google ad grant'],
      ['youtube', 'youtube', 'youtube', 'individual', 'YouTube Individual'],
      ['youtube', 'youtube', 'youtube', 'family', 'YouTube Family'],
      ['youtube', 'youtube', 'youtube', 'tutorial', 'YouTube Tutorial'],
      ['google', 'youtube', 'youtube', 'individual', 'YouTube Google platform'],
    ]) {
      await database.updateTable('standard_products').set({
        platform: platform!, canonical_family: family!, canonical_product: product!,
        canonical_tier: tier!, name: name!,
      }).where('id', '=', standardTwo).execute();
      const google = await readPublished({ platform: 'google', tags: [], limit: 20 });
      assert.deepEqual(google.items.map(item => item.id), [String(standardOne)], name);
      assert.deepEqual(google.platformFacets, ['google', 'other']);
      const other = await readPublished({ platform: 'other', tags: [], limit: 20 });
      assert.deepEqual(other.items.map(item => item.id), [String(standardTwo)], name);
      assert.equal((await readPublished({ tags: [], limit: 20 })).total, 2);
      for (const selected of [undefined, 'other']) {
        const search = await readPublished({ platform: selected, search: name!, tags: [], limit: 20 });
        assert.deepEqual(search.items.map(item => item.id), [String(standardTwo)], name);
        const detail = await readPublished({
          platform: selected, standardProductId: String(standardTwo), detailKind: 'offers', tags: [], limit: 20,
        });
        assert.ok(detail.items[0]?.detail?.entries.length, name);
      }
      const metadata = await repository.publicProducts();
      assert.equal(metadata.items.find(item => item.id === String(standardTwo))?.platformGroup, 'other');
      assert.equal((await database.selectFrom('standard_products').select('hidden')
        .where('id', '=', standardTwo).executeTakeFirstOrThrow()).hidden, false);
    }
  });

  test('keeps mailbox products in email while preserving non-email vendor products', async () => {
    await database.updateTable('standard_products').set({ platform: 'google', canonical_product: 'gmail_account' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ platform: 'microsoft', canonical_product: 'office_365' }).where('id', '=', standardTwo).execute();
    const mail = await readPublished({ platform: 'email', tags: [], limit: 20 });
    assert.deepEqual(mail.items.map(item => item.id), [standardOne.toString()]);
    assert.deepEqual(mail.platformFacets, ['email', 'other']);
    assert.equal((await readPublished({ platform: 'google', tags: [], limit: 20 })).total, 0);
    assert.equal((await readPublished({ platform: 'microsoft', tags: [], limit: 20 })).total, 1);

    await database.updateTable('standard_products').set({ platform: 'microsoft', canonical_product: 'outlook_oauth2_account' }).where('id', '=', standardTwo).execute();
    assert.equal((await readPublished({ platform: 'email', tags: [], limit: 20 })).total, 2);
    await database.updateTable('standard_products').set({ platform: 'Gmail', canonical_product: null }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ platform: 'Outlook', canonical_product: null }).where('id', '=', standardTwo).execute();
    const aliases = await readPublished({ platform: 'email', tags: [], limit: 20 });
    assert.equal(aliases.total, 2);
    assert.deepEqual(aliases.platformFacets, ['email']);

    await database.updateTable('standard_products').set({ platform: 'openai', canonical_product: 'chatgpt' }).where('id', '=', standardOne).execute();
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'email_provider', value: jsonb('gmail') }).execute();
    assert.deepEqual((await readPublished({ platform: 'email', tags: [], limit: 20 })).items.map(item => item.id), [standardTwo.toString()]);
    assert.equal((await readPublished({ platform: 'openai', tags: [], limit: 20 })).total, 1);
  });

  test('keeps mailbox toolkits and subscription bundles in other across catalog views', async () => {
    await database.updateTable('standard_products').set({ platform: 'software', canonical_family: 'software', canonical_product: 'icloud_hidden_mail_toolkit' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ platform: 'bundle', canonical_family: 'bundle', canonical_product: 'gmail_and_subscription_bundle' }).where('id', '=', standardTwo).execute();
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
    {
      const other = await readPublished({ platform: 'other', tags: [], limit: 20 });
      assert.equal(other.total, 2);
      assert.deepEqual(other.platformFacets, ['other']);
      assert.equal((await readPublished({ platform: 'email', tags: [], limit: 20 })).total, 0);
    }
    assert.ok((await repository.facets({ platform: 'other', tags: [] })).tagFacets.some(tag => tag.name === 'access_channel'));
    assert.deepEqual((await repository.facets({ platform: 'email', tags: [] })).tagFacets, []);
  });

  test('groups IP identities and aliases without treating account IP tags as IP products', async () => {
    await database.updateTable('standard_products').set({ platform: '其它', canonical_family: 'network', canonical_product: 'ip', canonical_tier: 'standard' }).where('id', '=', standardOne).execute();
    await database.updateTable('standard_products').set({ platform: 'openai', canonical_product: 'chatgpt' }).where('id', '=', standardTwo).execute();
    await database.insertInto('product_tags').values([
      { product_id: productOne, name: 'access_channel', value: jsonb('web') },
      { product_id: productTwo, name: 'access_channel', value: jsonb('api') },
      { product_id: productTwo, name: 'ip_type', value: jsonb('residential') },
    ]).execute();
    const ip = await readPublished({ platform: 'ip', tags: [], limit: 20 });
    assert.deepEqual(ip.items.map(item => item.id), [standardOne.toString()]);
    assert.deepEqual(ip.platformFacets, ['openai', 'ip']);
    assert.equal(ip.items[0]?.platform, '其它');
    const browse = await readPublished({ platform: 'ip', tags: [], limit: 1 });
    assert.deepEqual(browse.items.map(item => item.id), [standardOne.toString()]);
    assert.deepEqual(browse.platformFacets, ['openai', 'ip']);
    assert.equal((await readPublished({ platform: 'other', tags: [], limit: 20 })).total, 0);
    assert.equal((await readPublished({ platform: 'openai', tags: [], limit: 20 })).total, 1);
    const facets = await repository.facets({ platform: 'ip', tags: [] });
    assert.ok(facets.tagFacets.some(tag => tag.name === 'access_channel' && tag.value === 'web'));
    assert.ok(!facets.tagFacets.some(tag => tag.name === 'access_channel' && tag.value === 'api'));

    await database.updateTable('standard_products').set({ platform: ' Proxy ', canonical_family: null, canonical_product: null, canonical_tier: null }).where('id', '=', standardOne).execute();
    assert.deepEqual((await readPublished({ platform: 'ip', tags: [], limit: 20 })).items.map(item => item.id), [standardOne.toString()]);
    assert.equal((await readPublished({ platform: 'other', tags: [], limit: 20 })).total, 0);
  });

  async function addPurchaseChoices() {
    await database.updateTable('standard_products').set({ name: 'ChatGPT Plus', platform: 'openai', canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: 'plus' }).where('id', '=', standardOne).execute();
    const noWarranty = await addSku(shopOne, 'no-warranty', '1.00', [{ name: 'sms_verification', value: 'unverified' }, { name: 'region', value: 'us' }]);
    const covered30 = await addSku(shopOne, 'covered-30', '30.00', [{ name: 'sms_verification', value: 'verified' }, { name: 'subscription_warranty', value: '质保 30 天' }, { name: 'region', value: 'us' }]);
    const covered7 = await addSku(shopOne, 'covered-7', '7.00', [{ name: 'sms_verification', value: 'verified' }, { name: 'usage_warranty', value: '质保 7 天' }, { name: 'region', value: 'ph' }]);
    const firstLogin = await addSku(shopOne, 'first-login', '2.00', [{ name: 'sms_verification', value: 'verified' }, { name: 'usage_warranty', value: '首登' }]);
    return { noWarranty, covered30, covered7, firstLogin };
  }

  test('purchase intent filters the same SKU before calculating prices and counts', async () => {
    const { covered30 } = await addPurchaseChoices();
    const service = new CatalogService(repository, createCache({ ttl: 30_000 }));
    const result = await service.getCatalog({ standardProductId: String(standardOne), detailKind: 'offers', detailPageSize: 50, q: 'ChatGPT Plus 已接码', tags: [{ name: 'subscription_warranty', value: '质保 30 天' }] });
    assert.equal(result.total, 1);
    assert.equal(result.offerTotal, 1);
    assert.equal(result.items[0]?.minPrice, '30.00');
    assert.deepEqual(detailOffers(result.items[0]!).map(offer => offer.productId), [String(covered30)]);
    assert.ok(result.items[0]?.offers[0]?.tags.some(tag => tag.name === 'subscription_warranty' && tag.value === '质保 30 天'));
    for (const detailKind of ['offers', 'shops'] as const) {
      const paged = await service.getCatalog({ standardProductId: String(standardOne), detailKind, detailPageSize: 50,
        q: 'ChatGPT Plus 已接码', tag: [{ name: 'region', value: 'us' }, { name: 'subscription_warranty', value: '质保 30 天' }] });
      assert.equal(paged.items[0]?.detail?.total, 1);
      assert.equal(paged.items[0]?.minPrice, '30.00');
      assert.deepEqual(paged.items[0]?.detail?.entries.map(entry => 'offer' in entry ? entry.offer.productId : entry.productId), [String(covered30)]);
    }
  });

  test('purchase filters use OR within a dimension and AND across dimensions', async () => {
    const { covered30, covered7 } = await addPurchaseChoices();
    const result = await readPublished({ standardProductId: String(standardOne), detailKind: 'offers', detailPageSize: 50, tags: [{ name: 'region', value: 'us' }, { name: 'region', value: 'ph' }, { name: 'sms_verification', value: 'verified' }], limit: 20 });
    assert.deepEqual(detailOffers(result.items[0]!).map(offer => offer.productId), [covered7, covered30].map(String));
    assert.equal(result.items[0]?.minPrice, '7.00');
    const impossible = await readPublished({ standardProductId: String(standardOne), detailKind: 'offers', detailPageSize: 50, tags: [{ name: 'sms_verification', value: 'unverified' }, { name: 'subscription_warranty', value: '质保 30 天' }], limit: 20 });
    assert.equal(impossible.total, 0);
  });

  test('retired warranty minimums reject requests instead of interpreting prose as days', async () => {
    await addPurchaseChoices();
    const service = new CatalogService(repository, createCache());
    await assert.rejects(service.getCatalog({ warrantyDaysMin: 30 } as never), { code: 'INVALID_FILTER' });
    assert.equal((await service.getCatalog({ q: 'ChatGPT 质保至少30天' })).total, 0);
  });

  test('normalized month and day searches match the same numeric duration', async () => {
    const month = await addSku(shopOne, 'month', '10', [{ name: 'duration', value: 30 }]);
    const days = await addSku(shopOne, 'days', '11', [{ name: 'duration', value: 30 }]);
    await addSku(shopOne, 'range', '12', [{ name: 'duration', value: { kind: 'range', min: 30, max: 90 } }]);
    const service = new CatalogService(repository, createCache());
    for (const q of ['1个月', '30天']) {
      const result = await service.getCatalog({ standardProductId: String(standardOne), detailKind: 'offers', detailPageSize: 50, q });
      assert.deepEqual(detailOffers(result.items[0]!).map(offer => offer.productId), [month, days].map(String));
    }
  });

  test('stale prepared tags cannot leak retired fields into pages, references or filter options', async () => {
    const tags = [{ name: 'usage_warranty', value: '首登' }, { name: 'warranty', value: '旧售后说明' },
      { name: 'delivery', value: 'account' }];
    await sql`update catalog_read_offers set tags = ${jsonb(tags)}, facet_tags = ${JSON.stringify(tags)}
      where product_id = ${productOne}`.execute(database);
    const input = { standardProductId: String(standardOne), tags: [], limit: 20 };
    const page = await readPublished(input);
    assert.deepEqual(page.items[0]?.offers.find(offer => offer.productId === String(productOne))?.tags,
      [{ name: 'usage_warranty', value: '首登' }]);
    assert.deepEqual((await repository.referenceOffers(input)).find(offer => offer.productId === String(productOne))?.tags,
      [{ name: 'usage_warranty', value: '首登' }]);
    assert.ok((await repository.facets(input)).tagFacets.every(tag => !['warranty', 'delivery'].includes(tag.name)));
    const stored = await sql<{ tags: unknown }>`select tags from catalog_read_offers where product_id = ${productOne}`.execute(database);
    assert.deepEqual(stored.rows[0]?.tags, tags);
  });

  test('catalog reads preserve canonical warranty values and omit absent or retired warranties', async () => {
    const { noWarranty, covered30, covered7, firstLogin } = await addPurchaseChoices();
    await database.insertInto('product_tags').values({
      product_id: noWarranty, name: 'warranty_terms', value: jsonb('无质保'),
    }).execute();
    const result = await readPublished({ standardProductId: String(standardOne), detailKind: 'offers', detailPageSize: 50, tags: [], limit: 20 });
    const offers = detailOffers(result.items[0]!);
    const warrantyTags = (id: bigint) => offers.find(offer => offer.productId === String(id))!.tags
      .filter(tag => ['subscription_warranty', 'usage_warranty', 'warranty_terms'].includes(tag.name));
    assert.deepEqual(warrantyTags(noWarranty), []);
    assert.deepEqual(warrantyTags(covered30), [{ name: 'subscription_warranty', value: '质保 30 天' }]);
    assert.deepEqual(warrantyTags(covered7), [{ name: 'usage_warranty', value: '质保 7 天' }]);
    assert.deepEqual(warrantyTags(firstLogin), [{ name: 'usage_warranty', value: '首登' }]);
  });

  test('quote titles stay searchable in details but never supply inferred purchase tags', async () => {
    const product = await addSku(shopOne, 'historical', '19.00');
    await database.updateTable('products').set({ name: '未接码 速刷 无质保', spec: '独享 兑换码' }).where('id', '=', product).execute();
    const result = await readPublished({ standardProductId: String(standardOne), detailKind: 'offers', search: '速刷', tags: [], limit: 20 });
    assert.equal(result.offerTotal, 1);
    assert.deepEqual(result.items[0]!.offers[0]!.tags, []);
    assert.equal((await readPublished({ tags: [{ name: 'sms_verification', value: 'unverified' }], limit: 20 })).total, 0);
  });

  test('conflicting delivery prose never creates a retired tag or unknown placeholder', async () => {
    await database.updateTable('products').set({ spec: '成品账号 兑换码' }).where('id', '=', productOne).execute();
    const page = await readPublished({ tags: [], limit: 20 });
    assert.ok(page.items[0]!.offers[0]!.tags.every(tag => tag.name !== 'delivery' && tag.value !== 'unknown'));
  });

  test('daily and rapid words in specs match only detail searches without creating retired facets', async () => {
    const daily = await addSku(shopOne, 'daily', '4');
    await database.updateTable('products').set({ spec: '日抛号' }).where('id', '=', daily).execute();
    const both = await addSku(shopOne, 'both', '6');
    await database.updateTable('products').set({ spec: '日抛 速刷' }).where('id', '=', both).execute();
    const service = new CatalogService(repository, createCache());
    for (const q of ['日抛', '速刷']) {
      assert.equal((await service.getCatalog({ q })).offerTotal, 0);
      const scope = { standardProductId: String(standardOne), q, searchMode: 'literal' };
      for (const detailKind of ['offers', 'shops']) assert.equal((await service.getCatalog({ ...scope, detailKind })).offerTotal, q === '日抛' ? 2 : 1);
      assert.ok(!(await service.getFacets(scope)).tagFacets.some(tag => tag.name === 'intended_use'));
    }
    assert.ok(!(await service.getFacets({})).tagFacets.some(tag => tag.name === 'intended_use'));
    await assert.rejects(service.getCatalog({ tags: [{ name: 'intended_use', value: 'rapid' }] }), { code: 'INVALID_FILTER' });
  });

  test('source edits never infer rapid facts or fill unknown tags', async () => {
    for (const spec of ['日抛号', '普通账号', '非日抛号', '禁止速刷', '日抛状态未知']) {
      await database.updateTable('products').set({ spec }).where('id', '=', productOne).execute();
      const facts = await database.selectFrom('catalog_product_facts').select('tags').where('product_id', '=', productOne).executeTakeFirstOrThrow();
      assert.ok((facts.tags as unknown as PurchaseTag[]).every(tag => tag.name !== 'intended_use' && tag.value !== 'unknown'));
    }
  });

  test('read models consume saved reviewed tags without reinterpreting raw prose', async () => {
    const product = await addSku(shopOne, 'saved', '0.50', [{ name: 'sms_verification', value: 'verified' }]);
    await database.updateTable('products').set({ name: '原文已修改 未接码', spec: '' }).where('id', '=', product).execute();
    const result = await readPublished({ tags: [{ name: 'sms_verification', value: 'verified' }], limit: 20 });
    assert.equal(result.items[0]!.offers[0]!.productId, String(product));
  });

  test('options remain selectable across purchase filters while the list filters matching offers', async () => {
    await addPurchaseChoices();
    const query = { platform: 'openai', tags: [{ name: 'sms_verification', value: 'verified' }, { name: 'region', value: 'us' }], limit: 20 };
    const page = await readPublished(query);
    const options = await repository.facets(query);
    assert.ok(options.tagFacets.some(tag => tag.name === 'sms_verification' && tag.value === 'unverified'));
    assert.ok(options.tagFacets.some(tag => tag.name === 'region' && tag.value === 'us'));
    assert.ok(options.tagFacets.some(tag => tag.name === 'region' && tag.value === 'ph'));
    assert.equal(page.offerTotal, 1);
  });

  test('global search matches separate words and literal wildcards in standard aliases', async () => {
    await database.updateTable('standard_products').set({ aliases: ['100%_literal'] }).where('id', '=', standardOne).execute();
    assert.deepEqual((await readPublished({ search: 'Widget 100%_literal', tags: [], limit: 20 })).items.map(item => item.id), [String(standardOne)]);
    assert.equal((await readPublished({ search: '100%_literal', tags: [], limit: 20 })).total, 1);
    assert.equal((await readPublished({ search: '100%xliteral', tags: [], limit: 20 })).total, 0);
    await database.updateTable('standard_products').set({ aliases: ['小众别名'] }).where('id', '=', standardOne).execute();
    assert.deepEqual((await readPublished({ search: '小众别名', tags: [], limit: 20 })).items.map(item => item.id), [String(standardOne)]);
  });

  test('ranks one cheapest SKU per shop numerically with stable ties', async () => {
    const { blue, second, third } = await addRankingChoices();
    const page = await readPublished({ tags: [], limit: 20 });
    assert.deepEqual(page.items[0]?.offers.map(offer => offer.productId), [blue, second, third].map(String));
    assert.equal(page.items[0]?.minPrice, '2.00');
  });

  test('filters SKU tags before shop minimum and keeps unmatched selected options removable', async () => {
    const { second, third } = await addRankingChoices();
    const page = await readPublished({ tags: [{ name: 'supported_client', value: 'red' }], limit: 20 });
    assert.deepEqual(page.items[0]?.offers.map(offer => offer.productId), [second, productOne, third].map(String));
    assert.equal(page.items[0]?.minPrice, '9.00');
    const selected = [{ name: 'supported_client', value: 'missing' }];
    const empty = await readPublished({ tags: selected, limit: 1 });
    assert.deepEqual(empty.items, []);
    const options = await repository.facets({ tags: selected });
    assert.deepEqual(options.tagFacets.find(tag => tag.value === 'missing'), { name: 'supported_client', value: 'missing', priority: 0 });
  });

  test('pages standard products without splitting or repeating a shop ranking', async () => {
    const { blue, second, third } = await addRankingChoices();
    const first = await readPublished({ tags: [], limit: 1 });
    assert.deepEqual(first.items.map(item => item.standardProductId), [standardOne.toString()]);
    assert.deepEqual(first.items[0]?.offers.map(offer => offer.productId), [blue, second, third].map(String));
    assert.ok(first.nextCursor);
    const next = await readPublished({ tags: [], cursor: first.nextCursor, limit: 1 });
    assert.deepEqual(next.items.map(item => item.standardProductId), [standardTwo.toString()]);
    assert.equal(next.nextCursor, undefined);
    assert.equal('tagFacets' in next, false);
  });

  test('reads indexed latest offers without scanning their full history', async () => {
    await addOfferHistory();
    await sql`update offers set settlement_quantity = 5, settlement_price = 2.002,
      settlement_total_amount = 10.01 where idempotency_key = 'one-new'`.execute(database);
    await publishChanges();
    assertCatalogPlan(await repository.explain({ tags: [], limit: 1 }));
  });

  test('excludes unpublished, deleted, disabled, stale, out-of-stock and nonfinite SKU choices before ranking and facets', async () => {
    const hidden = await addSku(shopOne, 'unpublished', '1.00', [{ name: 'access_channel', value: 'web' }]);
    await database.updateTable('standard_product_members').set({ publication_state: 'provisional' }).where('product_id', '=', hidden).execute();
    const deleted = await addSku(shopOne, 'deleted', '1.00', [{ name: 'access_channel', value: 'web' }]);
    await database.updateTable('products').set({ deleted_at: new Date() }).where('id', '=', deleted).execute();
    const stale = await addSku(shopOne, 'stale', '1.00', [{ name: 'access_channel', value: 'web' }]);
    await database.updateTable('offers').set({ is_stale: true }).where('product_id', '=', stale).execute();
    await database.insertInto('product_tags').values({ product_id: productThree, name: 'access_channel', value: jsonb('web') }).execute();
    await addSku(shopOne, 'nonfinite', 'NaN', [{ name: 'access_channel', value: 'web' }]);
    for (const state of ['disabled', 'deleted']) {
      const shop = await database.insertInto('shops').values({
        platform: 'alpha', url: `https://${state}.invalid`, name: state, enabled: state !== 'disabled',
        last_fetch_at: null, last_error: state === 'fetch-failed' ? 'catalog feed: HTTP 404' : null, deleted_at: state === 'deleted' ? new Date() : null,
      }).returning('id').executeTakeFirstOrThrow();
      await addSku(shop.id, state, '1.00', [{ name: 'access_channel', value: 'web' }]);
    }
    const page = await readPublished({ tags: [], limit: 20 });
    assert.deepEqual(page.items[0]?.offers.map(offer => offer.productId), [productOne.toString()]);
    assert.deepEqual((await repository.facets({ tags: [] })).tagFacets, [{ name: 'supported_client', value: 'red', priority: 2 }, { name: 'usage_warranty', value: '首登', priority: 1 }]);
    for (const detailKind of ['offers', 'shops'] as const) {
      const detail = await readPublished({ standardProductId: String(standardOne), detailKind, detailPage: 0, detailPageSize: 2, tags: [], limit: 20 });
      assert.equal(detail.items[0]?.productCount, 1);
      assert.equal(detail.items[0]?.shopCount, 1);
      assert.equal(detail.items[0]?.detail?.total, 1);
      assert.deepEqual(detail.items[0]?.detail?.entries.map(entry => 'offer' in entry ? entry.offer.productId : entry.productId), [String(productOne)]);
    }
  });

  test('quarantined standards contribute neither offers nor tag facets', async () => {
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
    await database.updateTable('standard_products').set({ verification_state: 'quarantined' }).where('id', '=', standardOne).execute();
    const page = await readPublished({ tags: [], limit: 20 });
    assert.deepEqual(page.items.map(item => item.standardProductId), [String(standardTwo)]);
    assert.deepEqual((await repository.facets({ tags: [] })).tagFacets, [{ name: 'supported_client', value: 'red', priority: 1 }]);
  });

  test('provisional standards with published memberships do not enter rankings pagination or tag facets', async () => {
    await database.insertInto('product_tags').values({ product_id: productOne, name: 'access_channel', value: jsonb('web') }).execute();
    await database.updateTable('standard_products').set({ verification_state: 'provisional' }).where('id', '=', standardOne).execute();
    const page = await readPublished({ tags: [], limit: 1 });
    assert.deepEqual(page.items.map(item => item.standardProductId), [String(standardTwo)]);
    assert.deepEqual(page.items[0]?.offers.map(offer => offer.productId), [String(productTwo)]);
    assert.equal(page.nextCursor, undefined);
    assert.deepEqual((await repository.facets({ tags: [] })).tagFacets, [{ name: 'supported_client', value: 'red', priority: 1 }]);
    const filtered = await readPublished({ tags: [{ name: 'usage_warranty', value: '首登' }], limit: 20 });
    assert.deepEqual(filtered.items, []);
    assert.deepEqual((await repository.facets({ tags: [{ name: 'usage_warranty', value: '首登' }] })).tagFacets, [{ name: 'supported_client', value: 'red', priority: 1 }, { name: 'usage_warranty', value: '首登', priority: 0 }]);
  });

  test('selects latest visible offer and excludes stale/out-of-stock products', async () => {
    const page = await readPublished({ tags: [], limit: 20 });
    assert.equal(page.items.length, 2);
    assert.equal(page.items[0]?.standardProductId, standardOne.toString());
    assert.deepEqual(page.items[0]?.offers.map((offer) => offer.price), ['10.00']);
  });

  test('requires every requested tag through SQL EXISTS intersection', async () => {
    const page = await readPublished({ tags: [{ name: 'supported_client', value: 'red' }, { name: 'usage_warranty', value: '首登' }], limit: 20 });
    assert.deepEqual(page.items.map((item) => item.name), ['Widget One']);
  });

  test('does not fall back to an older offer when the latest offer is stale', async () => {
    await database.updateTable('offers').set({ is_stale: true }).where('idempotency_key', '=', 'two-visible').execute();
    const page = await readPublished({ tags: [], limit: 20 });
    assert.deepEqual(page.items.map((item) => item.name), ['Widget One']);
  });

  test('does not fall back to an older offer when the latest offer is out of stock', async () => {
    const page = await readPublished({ tags: [], limit: 20 });
    const standard = page.items.find((item) => item.standardProductId === standardOne.toString());
    assert.deepEqual(standard?.offers.map((offer) => offer.productId), [productOne.toString()]);
  });

  test('applies platform/search filters and composite keyset cursor in SQL', async () => {
    const first = await readPublished({ platform: 'alpha', search: 'widget', tags: [], limit: 1 });
    assert.equal(first.items.length, 1);
    assert.ok(first.nextCursor);
    assert.deepEqual(decodeCatalogCursor(first.nextCursor!), { sortOrder: 1n, standardProductId: standardOne });
    const second = await readPublished({ platform: 'alpha', search: 'widget', tags: [], cursor: first.nextCursor, limit: 1 });
    assert.deepEqual(second.items.map((item) => item.name), ['Widget Two']);
  });

  test('cached projection reflects transactional product updates within five seconds', async context => {
    const cache = createCache({ ttl: 30_000 });
    const service = new CatalogService(repository, cache);
    try {
      const first = await service.getCatalog({ tags: [], limit: 20 });
      assert.equal(first.items.flatMap(item => item.offers).find(offer => offer.productId === String(productOne))?.spec, 'large');
      const queryCount = statements.filter(statement => statement.startsWith('with catalog_groups')).length;
      const second = await service.getCatalog({ tags: [], limit: 20 });
      assert.deepEqual(second, first);
      assert.equal(statements.filter(statement => statement.startsWith('with catalog_groups')).length, queryCount, 'identical reads reuse the bounded snapshot');
      const products = new ProductsRepository(database);
      await products.update(productOne, { url: 'https://catalog.invalid/updated-one' });
      context.mock.timers.tick(5000);
      const updated = await service.getCatalog({ tags: [], limit: 20 });
      const updatedOffer = updated.items.flatMap(item => item.offers).find(offer => offer.productId === String(productOne));
      assert.equal(updatedOffer?.productUrl, 'https://catalog.invalid/updated-one');
      assert.notDeepEqual(updated, first);
      await products.update(productOne, { spec: 'changed cached product' });
      context.mock.timers.tick(5000);
      const unpublished = await service.getCatalog({ tags: [], limit: 20 });
      assert.ok(!unpublished.items.some(item => item.offers.some(offer => offer.productId === String(productOne))),
        'evidence changes withdraw the old classification and cannot reuse cached offers');
    } finally { await cache.disconnect(); }
  });

  test('catalog version increments in the same write transaction', async () => {
    const before = await versions.current();
    await new ProductsRepository(database).update(productOne, { spec: 'changed' });
    assert.equal(await versions.current(), before + 1n);
  });

  test('catalog version bumps coalesce inside the throttle window', async () => {
    const previous = process.env.CATALOG_VERSION_BUMP_MIN_INTERVAL_MS;
    process.env.CATALOG_VERSION_BUMP_MIN_INTERVAL_MS = '30000';
    const backdate = () => database.updateTable('catalog_cache_versions').set({ updated_at: new Date(0) }).where('id', '=', 1).execute();
    try {
      await backdate();
      const first = await bumpCatalogVersion(database);
      assert.ok(first !== null);
      assert.equal(await bumpCatalogVersion(database), null, 'a bump inside the window is skipped');
      await backdate();
      assert.equal(await bumpCatalogVersion(database), first + 1n, 'a bump after the window passes increments');
    } finally {
      process.env.CATALOG_VERSION_BUMP_MIN_INTERVAL_MS = previous ?? '0';
    }
  });

  test('cursor encoding is strict and composite', () => {
    const cursor = encodeCatalogCursor({ sortOrder: 2n, standardProductId: 42n });
    assert.deepEqual(decodeCatalogCursor(cursor), { sortOrder: 2n, standardProductId: 42n });
    const ranked = Buffer.from(JSON.stringify({ v: 4, s: '-2', sp: '42', r: 107 })).toString('base64url');
    assert.throws(() => decodeCatalogCursor(ranked), { code: 'INVALID_CURSOR' });
    for (const rank of [null, '107', 99, 1000, 107.5]) {
      assert.throws(() => decodeCatalogCursor(Buffer.from(JSON.stringify({ v: 4, s: '2', sp: '42', r: rank })).toString('base64url')), { code: 'INVALID_CURSOR' });
    }
    assert.throws(() => decodeCatalogCursor('invalid'), { code: 'INVALID_CURSOR' });
  });
});
