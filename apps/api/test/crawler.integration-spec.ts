import { jsonObject } from './json-object.js';
import { tagRows } from './tag-fixtures.js';
import { publishNextCatalogChange } from '../src/catalog/catalog-projection.js';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { ColumnNode, Kysely, PostgresDialect, TableNode, ValueNode, sql, type QueryId } from 'kysely';
import { Pool } from 'pg';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { migrateToLatest } from '../scripts/migrate.js';
import { down as downgradeSettlementQuantity } from '../src/database/migrations/008_settlement_quantity_20261004.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { ShopsRepository } from '../src/shops/shops.repository.js';
import { JobsRepository, type ClaimedJob } from '../src/jobs/jobs.repository.js';
import { CatalogRepository } from '../src/catalog/catalog.repository.js';
import { CatalogService } from '../src/catalog/catalog.service.js';
import { CatalogVersionRepository } from '../src/catalog/catalog-version.repository.js';
import { createCache } from '../src/cache/cache.js';
import { Keyv } from 'keyv';
import { createHash } from 'node:crypto';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { createCrawlerHandler, createCrawlerWorker } from '../src/workers/crawler.worker.js';
import { StandardizationRepository } from '../src/standardization/standardization.repository.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { settlementPayload } from '../src/crawler/settlement-retry.js';
import { enqueueDueSettlements } from '../src/crawler/settlement-scheduler.js';
import { readShopRating } from '../src/shops/shop-rating.js';
import { defaultQuotePolicy } from '../src/catalog/quote-policy.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { createRunFetchFactory } from '../src/crawler/fetch-client.js';
import { ProxyPool } from '../src/crawler/proxy-pool.js';

describe('complete shop snapshot synchronization', () => {
  let database: Kysely<DatabaseSchema>, admin: Pool, schema: string, sequence = 0;
  const originalFetch = globalThis.fetch;
  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
    schema = `crawl_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    process.env.PG_SCHEMA = schema;
    database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path="${schema}",public`, max: 4 }) }) });
    await migrateToLatest(database);
  });
  after(async () => {
    globalThis.fetch = originalFetch;
    await database?.destroy();
    await admin?.query(`drop schema if exists "${schema}" cascade`);
    await admin?.end();
    delete process.env.PG_SCHEMA;
  });
  async function shop() {
    return database.insertInto('shops').values({ platform: '16688', url: `https://www.16688.store/shop/test-${++sequence}`, name: `shop-${sequence}`, enabled: true }).returning('id').executeTakeFirstOrThrow();
  }
  function listing(id: string, name = 'ChatGPT Plus', price = 10) {
    return { goods_no: id, name, spec: 'monthly', price, stock_available_quantity: 1 };
  }
  async function claim(shopId: bigint) {
    const row = await database.insertInto('fetch_runs').values({ shop_id: shopId, status: 'queued', started_at: new Date(), error: null }).returning('id').executeTakeFirstOrThrow();
    const job = await new JobsRepository(database).claimNext('fetch_run', `crawler-${row.id}`, 120000);
    assert.equal(job?.id, row.id);
    return job!;
  }
  async function legacyConcurrentClaim(shopId: bigint): Promise<ClaimedJob> {
    // Simulate claims issued by the pre-fairness worker; new admission forbids this overlap.
    const row = await database.insertInto('fetch_runs').values({
      shop_id: shopId, status: 'running', started_at: new Date(), attempts: 1n,
      claimed_by: 'legacy-worker', claim_token: 'legacy-token', lease_until: new Date(Date.now() + 120000),
    }).returningAll().executeTakeFirstOrThrow();
    return { kind: 'fetch_run', id: row.id, attempts: row.attempts, claimed_by: row.claimed_by!, lease_until: row.lease_until!, row };
  }
  async function queueSupplement(shopId: bigint) {
    const source = await database.selectFrom('shops').selectAll().where('id', '=', shopId).executeTakeFirstOrThrow();
    const rows = await database.selectFrom('products as p').innerJoin('offers as o', 'o.product_id', 'p.id')
      .select(['p.id', 'p.content_version', 'p.content_fingerprint', 'o.price', 'o.captured_at', 'o.settlement_verified_at'])
      .where('p.shop_id', '=', shopId).execute();
    return database.insertInto('fetch_runs').values({ shop_id: shopId, task_type: 'settlement', status: 'queued',
      started_at: new Date(), settlement_payload: jsonb(settlementPayload(source, rows)) }).returningAll().executeTakeFirstOrThrow();
  }
  async function runSupplement(handler: ReturnType<typeof createCrawlerHandler>, runId: bigint) {
    await database.updateTable('fetch_runs').set({ available_at: new Date(0) }).where('id', '=', runId).execute();
    const settled = Promise.withResolvers<void>();
    const jobs = Object.assign(new JobsRepository(database), { onSettled: () => settled.resolve() });
    const worker = createCrawlerWorker(jobs, { handler, transientRetryBaseMs: 1, transientRetryMaxMs: 1 });
    try {
      assert.equal(await worker.runOnce(), 1);
      await settled.promise;
    } finally { await worker.stop(); }
  }
  async function refresh(shopId: bigint, list: (ReturnType<typeof listing> & { image?: string; description?: string })[], job?: ClaimedJob) {
    const previous = globalThis.fetch;
    globalThis.fetch = async input => Response.json(String(input).includes('/goods/list')
      ? { code: 1, data: { list } } : { code: 0 });
    try {
      await createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => globalThis.fetch })(job ?? await claim(shopId), new AbortController().signal);
    } finally { globalThis.fetch = previous; }
  }
  async function publish(shopId: bigint, externalId: string, source: 'human' | 'ai' = 'ai') {
    const product = await database.selectFrom('products').selectAll().where('shop_id', '=', shopId).where('external_id', '=', externalId).executeTakeFirstOrThrow();
    const standard = await database.insertInto('standard_products').values({ name: `standard-${++sequence}`, platform: 'openai', verification_state: 'verified' }).returning('id').executeTakeFirstOrThrow();
    await database.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id, assignment_source: source, publication_state: 'published' }).execute();
    await database.insertInto('product_tags').values(tagRows({ product_id: product.id, name: 'duration', value: 30 })).execute();
    // A human assignment is a new decision revision. Crawler assertions must
    // start from the published state, not the row read before the review.
    return database.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
  }
  const publishChanges = async () => { while (await publishNextCatalogChange(database)) {} };
  const visibleProducts = async () => {
    await publishChanges();
    return (await new CatalogRepository(database).search({ tags: [], limit: 100 })).items.flatMap(item => item.offers.map(offer => offer.productId));
  };

  test('order warnings skip intake and retire only the affected listing until a clean crawl', async () => {
    const store = await shop();
    const description = '<p>不要下单，具体类型与库存以下方为准</p>';
    const valid = listing('valid');
    const other = { ...listing('other'), description: '已开通请勿下单' };
    await refresh(store.id, [{ ...listing('bait', valid.name, 0.02), description }, valid, other]);
    const products = () => database.selectFrom('products').selectAll().where('shop_id', '=', store.id).orderBy('external_id').execute();
    assert.deepEqual((await products()).map(row => row.external_id), ['other', 'valid']);
    const original = (await products())[1]!;
    const outbox = () => database.selectFrom('standardization_outbox').select('status').where('product_id', '=', original.id).execute();
    assert.deepEqual(await outbox(), [{ status: 'queued' }]);
    await refresh(store.id, [{ ...valid, description, price: 0.02 }, other]);
    const [unaffected, retired] = await products();
    assert.equal(unaffected!.deleted_at, null);
    assert.ok(retired!.deleted_at);
    assert.equal(retired!.content_version, original.content_version);
    assert.deepEqual(await outbox(), [{ status: 'cancelled' }]);
    const offers = await database.selectFrom('offers').select('price').where('product_id', '=', original.id).execute();
    assert.deepEqual(offers.map(row => Number(row.price)), [10]);
    await refresh(store.id, [valid, other]);
    assert.equal((await products())[1]!.deleted_at, null);
    assert.ok((await outbox()).some(row => row.status === 'queued'));
  });

  test('shared redirect transport preserves shop and product IDs across unknown public hosts and rejects private targets without changing offers', async () => {
    const s = await shop();
    await refresh(s.id, [listing('redirected')]);
    const product = await publish(s.id, 'redirected');
    const originalShop = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    const originalOffer = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    const requests: string[] = [], lookedUp: string[] = [];
    let target = 'third-storefront.example';
    const pool = new ProxyPool([]);
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: createRunFetchFactory({
        pool,
        limiter: { acquire: async () => {}, pause: async () => {} } as never,
        lookup: async host => {
          lookedUp.push(host);
          return [{ address: host === 'private-storefront.example' ? '127.0.0.1' : '8.8.8.8', family: 4 }];
        },
        fetchImpl: (async (input: string | URL, init?: RequestInit) => {
          const url = new URL(input);
          requests.push(url.href);
          assert.equal(init?.method, 'POST');
          assert.equal(init?.redirect, 'manual');
          const body = JSON.parse(String(init?.body)) as { shop_no: string; goods_no?: string };
          assert.equal(body.shop_no, new URL(originalShop.url).pathname.split('/').pop());
          if (url.hostname === 'www.16688.store') {
            return new Response(null, { status: 302, headers: { location: `https://${target}/moved${url.pathname}` } });
          }
          assert.equal(url.hostname, 'third-storefront.example');
          // Later runs reuse the public route; make that destination redirect to the private target.
          if (target === 'private-storefront.example') {
            return new Response(null, { status: 302, headers: { location: `https://${target}${url.pathname}` } });
          }
          if (url.pathname.endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [listing('redirected', 'ChatGPT Plus', 12)] } });
          if (url.pathname.endsWith('/shop/detail')) return Response.json({ code: 1, data: {
            shop_alias: body.shop_no, merchant: { deposit_money: '100.00', sales_count_text: '1000人付款' },
          } });
          if (url.pathname.endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
          if (url.pathname.endsWith('/payment/quotePrice')) {
            assert.equal(body.goods_no, 'redirected');
            return Response.json({ code: 1, data: { total_amount: '12.50' } });
          }
          throw new Error(`Unexpected mock request: ${url}`);
        }) as never,
      }),
    });
    const run = await claim(s.id);
    await handler(run);
    assert.ok(requests.every(url => !url.includes('/payment/')), 'redirected lists must not perform checkout');
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    const savedShop = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(savedShop.url, originalShop.url);
    assert.equal(readShopRating(savedShop.shop_rating, savedShop, Date.now()).score, '23.75');
    const savedProducts = await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).execute();
    assert.equal(savedProducts.length, 1);
    assert.equal(savedProducts[0].id, product.id);
    assert.equal(savedProducts[0].external_id, 'redirected');
    assert.equal(savedProducts[0].deleted_at, null);
    const offer = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(offer.id, originalOffer.id);
    assert.equal(offer.price, '12.00');
    assert.equal(offer.settlement_price, '12.50');
    assert.equal(offer.settlement_kind, 'verified');
    assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', run.id).executeTakeFirstOrThrow()).status, 'succeeded');
    for (const endpoint of ['/goods/list', '/shop/detail', '/payment/list', '/payment/quotePrice']) {
      assert.ok(requests.some(url => url === `https://third-storefront.example/moved/shopApi${endpoint}`), endpoint);
    }
    assert.ok(lookedUp.includes('third-storefront.example'));

    target = 'private-storefront.example';
    const failed = await claim(s.id);
    await assert.rejects(handler(failed), /公网/);
    assert.ok(lookedUp.includes('private-storefront.example'));
    assert.ok(requests.every(url => new URL(url).hostname !== 'private-storefront.example'));
    assert.deepEqual(await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow(), offer);
    assert.deepEqual(await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).execute(), savedProducts);
    const failedShop = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.deepEqual(failedShop.rating_manifest, savedShop.rating_manifest);
    assert.deepEqual(failedShop.shop_rating, savedShop.shop_rating);
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', failed.id).execute();
  });

  test('published list updates complete without payment calls and expose due work for independent settlement', async () => {
    const s = await shop();
    await refresh(s.id, [listing('deferred')]);
    const product = await publish(s.id, 'deferred');
    const requests: string[] = [];
    const listJob = await claim(s.id);
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async url => {
        const path = new URL(String(url)).pathname;
        requests.push(path);
        if (path.endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [listing('deferred', 'ChatGPT Plus', 12)] } });
        if (path.endsWith('/shop/detail')) return Response.json({ code: 1, data: { merchant: { deposit_money: '100.00', sales_count_text: '1000人付款' } } });
        assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', listJob.id).executeTakeFirstOrThrow()).status, 'succeeded',
          'the complete list must commit before any checkout request');
        if (path.endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        return Response.json({ code: 1, data: { total_amount: '12.50' } });
      },
    });
    await handler(listJob);
    assert.deepEqual(requests, ['/shopApi/goods/list', '/shopApi/shop/detail']);
    const listed = await database.selectFrom('fetch_runs').selectAll().where('id', '=', listJob.id).executeTakeFirstOrThrow();
    assert.equal(listed.status, 'succeeded');
    assert.equal(listed.item_count, 1n);
    assert.equal(listed.error, null);
    const offer = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(offer.price, '12.00');
    assert.equal(offer.settlement_kind, 'estimated');
    assert.equal(offer.settlement_price, '12.72');
    assert.ok(offer.settlement_refresh_at && offer.settlement_refresh_at.getTime() <= Date.now());
    const observed = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(readShopRating(observed.shop_rating, observed, Date.now()).score, '23.75');
    assert.deepEqual(await database.selectFrom('fetch_runs').select('id').where('shop_id', '=', s.id).where('task_type', '=', 'settlement').execute(), []);
    await enqueueDueSettlements(database);
    const settlement = await database.selectFrom('fetch_runs').selectAll().where('shop_id', '=', s.id).where('task_type', '=', 'settlement').executeTakeFirstOrThrow();
    assert.equal(settlement.source_fetch_run_id, null);
    await runSupplement(handler, settlement.id);
    const verified = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(verified.settlement_price, '12.50');
    assert.equal(verified.settlement_kind, 'verified');
    assert.deepEqual(requests.slice(2), ['/shopApi/payment/list', '/shopApi/payment/quotePrice']);
  });

  test('new and unpublished listings persist estimates across price changes without checkout requests', async () => {
    const s = await shop();
    const requests: string[] = [];
    let price = 10;
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async url => {
        const path = new URL(String(url)).pathname;
        requests.push(path);
        if (path.endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [
          { ...listing('unpublished', 'ChatGPT Plus', price), limit_quantity: 5, stock_available_quantity: 10 },
        ] } });
        if (path.endsWith('/shop/detail')) return Response.json({ code: 0 });
        throw new Error(`unexpected checkout request: ${path}`);
      },
    });
    for (const [listed, total] of [[10, '53.00'], [12, '63.60']] as const) {
      price = listed;
      await handler(await claim(s.id));
      const offer = await database.selectFrom('offers').selectAll().where('product_id', 'in',
        database.selectFrom('products').select('id').where('shop_id', '=', s.id)).executeTakeFirstOrThrow();
      assert.equal(offer.settlement_total_amount, total);
      assert.equal(offer.settlement_quantity, 5);
      assert.equal(offer.settlement_kind, 'estimated');
      assert.match(offer.settlement_payment_method!, /6%/);
      assert.ok(offer.settlement_verified_at);
    }
    assert.ok(requests.every(path => /\/(goods\/list|shop\/detail)$/.test(path)));
    assert.deepEqual(await database.selectFrom('standard_product_members').select('product_id').where('product_id', 'in',
      database.selectFrom('products').select('id').where('shop_id', '=', s.id)).execute(), []);
  });

  test('stock counts update without reclassifying products and reset when the source hides quantities', async () => {
    const s = await shop();
    await refresh(s.id, [{ ...listing('counted'), stock_available_quantity: 16 }]);
    const original = await publish(s.id, 'counted');
    for (const quantity of [16, 3, -1, 0]) {
      await refresh(s.id, [{ ...listing('counted'), stock_available_quantity: quantity }]);
      const product = await database.selectFrom('products').selectAll().where('id', '=', original.id).executeTakeFirstOrThrow();
      assert.equal(product.content_version, original.content_version);
      const saved = await database.selectFrom('offers').select('stock_quantity').where('product_id', '=', original.id).executeTakeFirstOrThrow();
      assert.equal(saved.stock_quantity, quantity < 0 ? null : BigInt(quantity));
      await publishChanges();
      const page = await new CatalogRepository(database).search({ shopId: String(s.id), tags: [], limit: 10 });
      if (quantity === 0) assert.equal(page.items.length, 0);
      else assert.equal(page.items[0]?.offers[0]?.stockQuantity, quantity < 0 ? null : quantity);
    }
  });

  test('16688 payment text becomes numeric sales through persistence and every quote view', async () => {
    const s = await shop();
    const first = [{ ...listing('sales-text'), sales_count_text: '29人付款' }];
    await refresh(s.id, first);
    const original = await publish(s.id, 'sales-text');
    for (const [text, expected] of [['29人付款', 29], ['2人付款', 2], ['0人付款', 0], ['', null]] as const) {
      const items = [{ ...listing('sales-text'), sales_count_text: text }];
      await refresh(s.id, items);
      const product = await database.selectFrom('products').selectAll().where('id', '=', original.id).executeTakeFirstOrThrow();
      assert.equal(product.content_version, original.content_version);
      assert.equal((await database.selectFrom('offers').select('sold_count')
        .where('product_id', '=', original.id).executeTakeFirstOrThrow()).sold_count, expected === null ? null : BigInt(expected));
      await publishChanges();
      const repository = new CatalogRepository(database);
      const standardProductId = (await repository.search({ shopId: String(s.id), tags: [], limit: 10 })).items[0]!.id;
      for (const detailKind of [undefined, 'offers', 'shops'] as const) {
        const page = await repository.search({ standardProductId, shopId: String(s.id), tags: [], limit: 10, detailKind });
        const item = page.items[0]!;
        assert.equal(item.offers[0]?.soldCount, expected);
        if (detailKind) assert.equal(item.detail?.kind, detailKind);
        if (item.detail?.kind === 'offers') assert.equal(item.detail.entries[0]?.soldCount, expected);
        if (item.detail?.kind === 'shops') assert.equal(item.detail.entries[0]?.offer.soldCount, expected);
      }
    }
  });

  test('product sales refresh with the quote without changing product identity and clear when absent', async () => {
    const s = await database.insertInto('shops').values({
      platform: 'orion-key', protocol: 'orion-key', url: 'https://gpt.ybkjs.top/', name: 'sales fixture', enabled: true,
    }).returning('id').executeTakeFirstOrThrow();
    let sales: number | undefined = 1234;
    let price = 10, empty = false, fail = false;
    const fetchImpl: typeof fetch = async input => {
      if (fail) throw new Error('sales source failed');
      const item = { id: 'sales-fixture', title: 'ChatGPT Plus', description: 'monthly', detail_md: '',
        base_price: price, currency: 'CNY', has_specs: false, spec_enabled: false, specs: [],
        stock_available: 10, sales_count: sales, initial_sales: 0 };
      return Response.json({ code: 0, data: new URL(String(input)).pathname === '/api/products'
        ? { list: empty ? [] : [item], pagination: { page: 1, page_size: 100, total: empty ? 0 : 1 } } : item });
    };
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => fetchImpl,
      publicFetchFactory: async () => ({ fetch: fetchImpl, dial: async () => { throw new Error('Unexpected socket dial'); }, close: async () => {} }),
    });
    await handler(await claim(s.id), new AbortController().signal);
    const original = await publish(s.id, 'sales-fixture');
    for (sales of [1234, 12, 0, undefined]) {
      await handler(await claim(s.id), new AbortController().signal);
      const product = await database.selectFrom('products').selectAll().where('id', '=', original.id).executeTakeFirstOrThrow();
      assert.equal(product.content_version, original.content_version);
      const offer = await database.selectFrom('offers').select('sold_count').where('product_id', '=', original.id).executeTakeFirstOrThrow();
      assert.equal(offer.sold_count, sales === undefined ? null : BigInt(sales));
      await publishChanges();
      const page = await new CatalogRepository(database).search({ shopId: String(s.id), tags: [], limit: 10 });
      assert.equal(page.items[0]?.offers[0]?.soldCount, sales ?? null);
      assert.equal(page.items[0]?.offers[0]?.shopScore, sales === 1234 ? '3.08' : sales === 12 ? '0.36' : '0.00');
      assert.equal(page.items[0]?.offers[0]?.shopScoreDetails?.productSales?.observed, sales === undefined ? 0 : 1);
    }
    sales = 100;
    price = 100;
    await handler(await claim(s.id), new AbortController().signal);
    const rated = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(readShopRating(rated.shop_rating, rated, Date.now()).score, '6.67');
    assert.equal((await database.selectFrom('products').select('content_version').where('id', '=', original.id).executeTakeFirstOrThrow()).content_version,
      original.content_version);
    fail = true;
    const failedRun = await claim(s.id);
    await assert.rejects(handler(failedRun, new AbortController().signal), /sales source failed/);
    assert(typeof failedRun.row.claim_token === 'string');
    await new JobsRepository(database).fail('fetch_run', failedRun.id, failedRun.claimed_by, 'sales source failed',
      { claimToken: failedRun.row.claim_token });
    assert.deepEqual((await database.selectFrom('shops').select('shop_rating').where('id', '=', s.id).executeTakeFirstOrThrow()).shop_rating,
      rated.shop_rating);
    fail = false;
    empty = true;
    await handler(await claim(s.id), new AbortController().signal);
    const cleared = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(readShopRating(cleared.shop_rating, cleared, Date.now()).score, null);
  });

  test('successful crawls atomically persist source-bound ratings and accept lower counts', async () => {
    const s = await shop();
    let volume = 1000;
    const fetchFactory = () => async (url: string) => Response.json({ code: 1, data: url.includes('/shop/detail')
      ? { merchant: { deposit_money: '100.00', sales_count_text: `${volume}人付款` } }
      : url.includes('/goods/list') ? { list: [listing('rated')] } : { list: [] } });
    const handler = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory });
    await handler(await claim(s.id));
    let saved = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(readShopRating(saved.shop_rating, saved, Date.now()).score, '23.75');
    await publish(s.id, 'rated');
    await publishChanges();
    assert.equal((await new CatalogRepository(database).search({ shopId: String(s.id), tags: [], limit: 10 })).items[0]?.offers[0]?.shopScore, '23.75');
    volume = 0;
    await handler(await claim(s.id));
    saved = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(readShopRating(saved.shop_rating, saved, Date.now()).score, '23.75');
    await database.updateTable('shops').set({ shop_rating: jsonb({
      ...jsonObject(saved.shop_rating), shopObservedAt: Date.now() - defaultQuotePolicy().ttlMs,
    }) }).where('id', '=', s.id).execute();
    await handler(await claim(s.id));
    saved = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(readShopRating(saved.shop_rating, saved, Date.now()).score, '18.75');
    assert.ok(JSON.stringify(saved.shop_rating).includes('public_display_unverified'));
    const previous = saved.shop_rating;
    const invalidList = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => async (url: string) =>
      Response.json({ code: 1, data: url.includes('/shop/detail')
        ? { merchant: { deposit_money: '500.00', sales_count_text: '99999人付款' } } : { invalid: true } }) });
    await assert.rejects(invalidList(await claim(s.id)));
    assert.deepEqual((await database.selectFrom('shops').select('shop_rating').where('id', '=', s.id).executeTakeFirstOrThrow()).shop_rating, previous);
  });

  for (const protocol of ['16688', 'liandong']) {
    test(`${protocol} reuses metadata across lists while price, stock and product sales refresh, then accepts lower metadata at expiry`, async () => {
      const s = await shop();
      if (protocol === 'liandong') await database.updateTable('shops').set({
        platform: 'liandong', url: `https://wzyp.cn/shop/metadata-${s.id}`,
      }).where('id', '=', s.id).execute();
      let lists = 0, metadata = 0, deposit = '100.00', volume = 1000;
      const handler = createCrawlerHandler(database, new ProductsRepository(database), {
        fetchFactory: () => async input => {
          const path = new URL(String(input)).pathname;
          if (path.endsWith('/goods/list') || path.endsWith('/Shop/goodsList')) {
            lists++;
            const item = protocol === '16688'
              ? { ...listing('metadata', 'ChatGPT Plus', lists * 10), stock_available_quantity: lists, sales_count_text: `${lists * 100}人付款` }
              : { goods_key: 'metadata', name: 'ChatGPT Plus', price: lists * 10,
                link: 'https://wzyp.cn/item/metadata', extend: { stock_count: lists } };
            return Response.json({ code: 1, data: { list: [item], total: 1 } });
          }
          assert.ok(path.endsWith('/shop/detail') || path.endsWith('/Shop/info'), path);
          metadata++;
          return Response.json({ code: 1, data: protocol === '16688'
            ? { merchant: { deposit_money: deposit, sales_count_text: `${volume}人付款` } }
            : { deposit_money: deposit, sell_count: volume } });
        },
      });
      let firstObservation: unknown;
      for (let run = 1; run <= 3; run++) {
        await handler(await claim(s.id));
        const saved = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
        const state = jsonObject(saved.shop_rating);
        if (run === 1) firstObservation = state.shopObservedAt;
        assert.equal(state.shopObservedAt, firstObservation);
        const offer = await database.selectFrom('offers').innerJoin('products', 'products.id', 'offers.product_id')
          .select(['offers.price', 'offers.stock_quantity', 'offers.sold_count']).where('products.shop_id', '=', s.id).executeTakeFirstOrThrow();
        assert.equal(offer.price, `${run * 10}.00`);
        assert.equal(offer.stock_quantity, BigInt(run));
        assert.equal(offer.sold_count, protocol === '16688' ? BigInt(run * 100) : null);
        const details = readShopRating(saved.shop_rating, saved, Date.now()).details!;
        assert.equal(details.productSales?.contribution, protocol === '16688' ? ['1.67', '3.81', '5.62'][run - 1] : '0.00');
        assert.equal(details.volume?.count, 1000);
        assert.equal(details.deposit?.amountMinor, 10000);
        deposit = '0.00';
        volume = 0;
      }
      assert.equal(lists, 3);
      assert.equal(metadata, 1, 'three fresh lists must require only one metadata request');
      const saved = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
      await database.updateTable('shops').set({ shop_rating: jsonb({
        ...jsonObject(saved.shop_rating), shopObservedAt: Date.now() - defaultQuotePolicy().ttlMs,
      }) }).where('id', '=', s.id).execute();
      await handler(await claim(s.id));
      assert.equal(lists, 4);
      assert.equal(metadata, 2);
      const refreshed = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
      const details = readShopRating(refreshed.shop_rating, refreshed, Date.now()).details!;
      assert.equal(details.volume?.count, 0);
      assert.equal(details.deposit?.amountMinor, 0);
      assert.ok(Number(jsonObject(refreshed.shop_rating).shopObservedAt) >= Number(firstObservation));
    });
  }

  test('failed metadata never renews the TTL and a later successful empty observation can be reused', async () => {
    const s = await shop();
    let mode = 'success', requests = 0, lists = 0;
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/goods/list')) {
          lists++;
          return Response.json({ code: 1, data: { list: [listing('metadata-failure', 'ChatGPT Plus', lists)] } });
        }
        assert.ok(path.endsWith('/shop/detail'), path);
        requests++;
        if (mode === 'network') throw new Error('metadata unavailable');
        if (mode === 'http') return new Response(null, { status: 503 });
        if (mode === 'json') return new Response('{');
        if (mode === 'payload') return Response.json({ code: 0 });
        if (mode === 'identity') return Response.json({ code: 1, data: { shop_alias: 'wrong-shop' } });
        return Response.json({ code: 1, data: mode === 'empty' ? {} : {
          merchant: { deposit_money: '100.00', sales_count_text: '1000人付款' },
        } });
      },
    });
    await handler(await claim(s.id));
    const saved = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    const expiredAt = Date.now() - defaultQuotePolicy().ttlMs;
    await database.updateTable('shops').set({ shop_rating: jsonb({
      ...jsonObject(saved.shop_rating), shopObservedAt: expiredAt,
    }) }).where('id', '=', s.id).execute();
    for (mode of ['network', 'http', 'json', 'payload', 'identity']) {
      await handler(await claim(s.id));
      const failed = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
      assert.equal(jsonObject(failed.shop_rating).shopObservedAt, expiredAt, mode);
      assert.equal(readShopRating(failed.shop_rating, failed, Date.now()).score, '23.75');
    }
    assert.equal(requests, 6);
    mode = 'empty';
    await handler(await claim(s.id));
    const empty = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.ok(Number(jsonObject(empty.shop_rating).shopObservedAt) > expiredAt);
    assert.equal(readShopRating(empty.shop_rating, empty, Date.now()).score, '23.75', 'unknown fields retain prior facts');
    await handler(await claim(s.id));
    assert.equal(requests, 7, 'empty successful metadata suppresses the next metadata request');
    assert.equal(lists, 8);
    const reused = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(jsonObject(reused.shop_rating).shopObservedAt, jsonObject(empty.shop_rating).shopObservedAt);
    const offer = await database.selectFrom('offers').innerJoin('products', 'products.id', 'offers.product_id')
      .select('offers.price').where('products.shop_id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(offer.price, '8.00');
  });

  test('crawler preserves complete raw rating title and body without normalization or truncation on repeated fetches', async () => {
    const s = await shop();
    const name = '  ＧＰＴ · original source title\n';
    const description = '  <p>Full\n\nsource Ａ body\t</p>\n'.repeat(1000) + '\nTAIL: warranty terms remain here  ';
    const input = [{ ...listing('raw-rating', name), description }];
    const expected = { unitId: 'raw-rating', name, description,
      hash: createHash('sha256').update(JSON.stringify([name, description])).digest('hex') };
    await refresh(s.id, input);
    const first = await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).executeTakeFirstOrThrow();
    assert.deepEqual((first.source_data as { ratingText?: unknown }).ratingText, expected);
    await refresh(s.id, input);
    const repeated = await database.selectFrom('products').selectAll().where('id', '=', first.id).executeTakeFirstOrThrow();
    assert.deepEqual((repeated.source_data as { ratingText?: unknown }).ratingText, expected);
    assert.equal(repeated.content_version, first.content_version);
    assert.equal(repeated.content_fingerprint, first.content_fingerprint);
    const saved = await database.selectFrom('shops').select('rating_manifest').where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.deepEqual((saved.rating_manifest as { units: unknown }).units, [{ unitId: 'raw-rating', hash: expected.hash }]);
  });

  for (const source of ['ai', 'human'] as const) {
    test(`rating capture and worker recreation preserve ${source} assignments without new LLM work`, async () => {
      const s = await shop();
      const input = { ...listing(`rating-upgrade-${source}`), description: 'Includes 100 credits.',
        sourceCategory: 'AI subscriptions', category_id: 1, usage_guide: 'Original login instructions.' };
      await refresh(s.id, [input]);
      const product = await publish(s.id, input.goods_no, source);
      const state = async () => ({
        product: await database.selectFrom('products').select(['content_version', 'standardization_revision', 'content_changed_at'])
          .where('id', '=', product.id).executeTakeFirstOrThrow(),
        members: await database.selectFrom('standard_product_members').selectAll().where('product_id', '=', product.id).execute(),
        tags: await database.selectFrom('product_tags').selectAll().where('product_id', '=', product.id).execute(),
        decisions: await database.selectFrom('product_standardization_decisions').selectAll().where('product_id', '=', product.id).execute(),
        events: await database.selectFrom('product_change_events').selectAll().where('product_id', '=', product.id).orderBy('id').execute(),
        outbox: await database.selectFrom('standardization_outbox').selectAll().where('product_id', '=', product.id).orderBy('id').execute(),
      });
      const before = await state();
      await refresh(s.id, [input]);
      assert.deepEqual(await state(), before);
      const captured = await database.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
      assert.ok((captured.source_data as { ratingText?: unknown }).ratingText);
      assert.equal(captured.content_fingerprint, productContentFingerprint(input));
      assert.equal(captured.source_name, input.name);
      assert.equal(captured.source_description, input.description);
      const metadataOnly = { ...input, sourceCategory: 'Changed category', category_id: 2,
        usage_guide: 'Updated login instructions.', price: 99, stock_available_quantity: 0 };
      await refresh(s.id, [metadataOnly]);
      await refresh(s.id, [metadataOnly]);
      assert.deepEqual(await state(), before);
      const repeated = await database.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
      assert.equal(repeated.content_fingerprint, captured.content_fingerprint);
      assert.equal(repeated.source_category, metadataOnly.sourceCategory);
      assert.equal((repeated.source_data as { category_id: number }).category_id, 2);
      assert.equal((repeated.source_data as { usage_guide: string }).usage_guide, metadataOnly.usage_guide);
      assert.equal((repeated.source_data as { ratingText: { description: string } }).ratingText.description, input.description);

      await refresh(s.id, [{ ...input, description: 'Includes 200 credits.' }]);
      const changed = await state();
      assert.equal(changed.product.content_version, before.product.content_version + 1n);
      assert.equal(changed.product.standardization_revision, before.product.standardization_revision + 1n);
      assert.deepEqual(changed.members, []);
      assert.deepEqual(changed.tags, []);
      assert.equal(changed.events.length, before.events.length + 1);
      assert.equal(changed.outbox.length, before.outbox.length + 1);
    });
  }

  test('rating manifest includes sold-out, unpublished and unknown listings in the complete source denominator', async () => {
    const s = await shop();
    const rows = [
      { ...listing('published'), description: 'Published body' },
      { ...listing('sold-out'), description: 'Sold-out body', stock_available_quantity: 0 },
      listing('unknown'),
      { ...listing('empty-body'), description: '' },
    ];
    await refresh(s.id, rows);
    const published = await publish(s.id, 'published');
    const before = Date.now();
    await refresh(s.id, rows);
    const saved = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    const manifest = saved.rating_manifest as { observedAt: number; units: { unitId: string; hash: string | null }[] };
    const hash = (description: string) => createHash('sha256').update(JSON.stringify(['ChatGPT Plus', description])).digest('hex');
    assert.deepEqual(manifest, { sourceUrl: saved.url, sourceProtocol: saved.protocol, sourcePlatform: saved.platform,
      observedAt: manifest.observedAt, units: [
        { unitId: 'empty-body', hash: hash('') },
        { unitId: 'published', hash: hash('Published body') },
        { unitId: 'sold-out', hash: hash('Sold-out body') },
        { unitId: 'unknown', hash: null },
      ] });
    assert.ok(manifest.observedAt >= before && manifest.observedAt <= Date.now());
    const products = await database.selectFrom('products').select(['id', 'external_id', 'text_review'])
      .where('shop_id', '=', s.id).where('deleted_at', 'is', null).execute();
    assert.equal(products.length, 4);
    assert.ok(products.every(product => product.text_review === null));
    const memberships = await database.selectFrom('standard_product_members').select('product_id')
      .where('product_id', 'in', products.map(product => product.id)).execute();
    assert.deepEqual(memberships, [{ product_id: published.id }]);
    const soldOut = products.find(product => product.external_id === 'sold-out')!;
    assert.equal((await database.selectFrom('offers').select('stock_available').where('product_id', '=', soldOut.id)
      .orderBy('id', 'desc').executeTakeFirstOrThrow()).stock_available, false);
  });

  for (const actor of ['ai', 'human'] as const) test(`changed evidence withdraws ${actor} assignment and queues review before new quotes are visible`, async () => {
    const s = await shop();
    await refresh(s.id, [listing('changing')]);
    const original = await publish(s.id, 'changing', actor);
    assert.ok((await visibleProducts()).includes(String(original.id)));
    await refresh(s.id, [listing('changing', 'ChatGPT Pro', 20)]);
    assert.equal((await visibleProducts()).includes(String(original.id)), false);
    assert.deepEqual(await database.selectFrom('standard_product_members').select('product_id').where('product_id', '=', original.id).execute(), []);
    assert.deepEqual(await database.selectFrom('product_tags').select('product_id').where('product_id', '=', original.id).execute(), []);
    const updated = await database.selectFrom('products').selectAll().where('id', '=', original.id).executeTakeFirstOrThrow();
    assert.equal(updated.content_version, 2n);
    assert.equal(updated.standardization_revision, original.standardization_revision + 1n);
    assert.equal((await database.selectFrom('standardization_outbox').select('id').where('product_id', '=', original.id).where('fingerprint', '=', updated.content_fingerprint).execute()).length, 1);
    await refresh(s.id, [listing('changing', 'ChatGPT Pro', 25)]);
    assert.equal((await visibleProducts()).includes(String(original.id)), false);
  });

  test('quote-only refresh preserves identity, tags and decision revision without requeueing', async () => {
    const s = await shop();
    await refresh(s.id, [listing('price')]);
    const original = await publish(s.id, 'price', 'human');
    await refresh(s.id, [{ ...listing('price', 'ChatGPT Plus', 15), stock_available_quantity: 0 }]);
    const updated = await database.selectFrom('products').selectAll().where('id', '=', original.id).executeTakeFirstOrThrow();
    assert.equal(updated.standardization_revision, original.standardization_revision);
    assert.equal(updated.content_version, original.content_version);
    assert.equal(updated.deleted_at, null);
    assert.equal((await database.selectFrom('standardization_outbox').select('id').where('product_id', '=', original.id).execute()).length, 1);
    assert.equal((await database.selectFrom('product_tags').select('product_id').where('product_id', '=', original.id).execute()).length, 1);
    assert.equal((await visibleProducts()).includes(String(original.id)), false);
    await refresh(s.id, [listing('price', 'ChatGPT Plus', 15)]);
    assert.ok((await visibleProducts()).includes(String(original.id)));
    const offers = await database.selectFrom('offers').select(['price', 'is_stale', 'stock_available'])
      .where('product_id', '=', original.id).execute();
    assert.deepEqual(offers, [{ price: '15.00', is_stale: false, stock_available: true }]);
  });

  test('independent settlement failure keeps expired real totals without renewing their age', async () => {
    const s = await shop();
    let quote: unknown = '98.00';
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async (url, _options) => {
        if (String(url).endsWith('/shopApi/goods/list')) return new Response(JSON.stringify({ code: 1, data: { list: [{ goods_no: 'settlement', name: 'Settlement', price: 90, stock_available_quantity: 1 }] } }));
        if (String(url).endsWith('/shopApi/payment/list')) return new Response(JSON.stringify({ code: 1, data: { list: [{ id: 11, show_name: '支付宝' }] } }));
        return new Response(JSON.stringify(quote === undefined ? { code: 0, data: null } : { code: 1, data: { total_amount: quote } }));
      },
    });
    await handler(await claim(s.id));
    await publish(s.id, 'settlement');
    await handler(await claim(s.id));
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    const product = await database.selectFrom('products').select('id').where('shop_id', '=', s.id).executeTakeFirstOrThrow();
    let offer = await database.selectFrom('offers').select(['price', 'settlement_price', 'settlement_payment_method']).where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.deepEqual(offer, { price: '90.00', settlement_price: '98.00', settlement_payment_method: '支付宝' });
    quote = undefined;
    await database.updateTable('offers').set({ settlement_verified_at: new Date(0) }).where('product_id', '=', product.id).execute();
    await handler(await claim(s.id));
    const supplement = await queueSupplement(s.id);
    await runSupplement(handler, supplement.id);
    assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', supplement.id).executeTakeFirstOrThrow()).status, 'failed');
    offer = await database.selectFrom('offers').select(['price', 'settlement_price', 'settlement_payment_method']).where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.deepEqual(offer, { price: '90.00', settlement_price: '98.00', settlement_payment_method: '支付宝' });
    assert.deepEqual((await database.selectFrom('offers').select('settlement_verified_at')
      .where('product_id', '=', product.id).executeTakeFirstOrThrow()).settlement_verified_at, new Date(0));
  });

  test('list refresh retains fresh verification and defers expired, changed-price and restocked quotes to settlement', async () => {
    const s = await shop();
    await refresh(s.id, [listing('selected')]);
    const product = await publish(s.id, 'selected');
    let price = 10, stock = 1, name = 'ChatGPT Plus', calls = 0;
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async (url) => {
        if (String(url).endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [{ ...listing('selected', name, price), stock_available_quantity: stock }] } });
        if (String(url).endsWith('/shop/detail')) return Response.json({ code: 0 });
        calls++;
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        return Response.json({ code: 1, data: { total_amount: '10.30' } });
      },
    });
    await handler(await claim(s.id));
    assert.equal(calls, 0);
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    assert.equal(calls, 2);
    const first = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    const skipped = await claim(s.id);
    await handler(skipped);
    assert.equal(calls, 2);
    const retained = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(retained.settlement_price, '10.30');
    assert.deepEqual(retained.settlement_verified_at, first.settlement_verified_at);
    assert.deepEqual(retained.settlement_refresh_at, first.settlement_refresh_at);
    assert.ok(retained.settlement_refresh_at && retained.settlement_refresh_at.getTime() > Date.now());
    await enqueueDueSettlements(database);
    assert.deepEqual(await database.selectFrom('fetch_runs').select('id').where('shop_id', '=', s.id)
      .where('task_type', '=', 'settlement').where('status', '=', 'queued').execute(), []);
    await database.updateTable('offers').set({ settlement_verified_at: new Date(0) }).where('product_id', '=', product.id).execute();
    await handler(await claim(s.id));
    assert.equal(calls, 2, 'expired quotes are deferred by the list');
    const expired = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(expired.settlement_price, '10.30');
    assert.deepEqual(expired.settlement_verified_at, new Date(0));
    assert.ok(expired.settlement_refresh_at && expired.settlement_refresh_at.getTime() <= Date.now());
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    assert.equal(calls, 4, 'expired quotes are refreshed');
    price = 12;
    await handler(await claim(s.id));
    assert.equal(calls, 4);
    assert.equal((await database.selectFrom('offers').select('settlement_kind').where('product_id', '=', product.id).executeTakeFirstOrThrow()).settlement_kind, 'estimated');
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    assert.equal(calls, 6, 'listed-price changes invalidate the cached settlement');
    stock = 0;
    await handler(await claim(s.id));
    assert.equal(calls, 6, 'sold-out listings need no payment request');
    stock = 1;
    await handler(await claim(s.id));
    assert.equal(calls, 6);
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    assert.equal(calls, 8, 'restocked listings require a fresh quote');
    const beforeEvidenceChange = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    name = 'ChatGPT Pro';
    await handler(await claim(s.id));
    assert.equal(calls, 8, 'ordinary evidence changes do not require a fresh quote');
    const changed = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(changed.settlement_price, '10.30', 'evidence changes must not clear the reused quote during persistence');
    assert.deepEqual(changed.settlement_verified_at, beforeEvidenceChange.settlement_verified_at);
    await handler(await claim(s.id));
    assert.equal(calls, 8, 'a product awaiting reclassification must not request settlement');
    const pending = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(pending.settlement_price, '10.30', 'an unpublished unchanged-price product retains its quote for later reuse');
    assert.deepEqual(pending.settlement_verified_at, beforeEvidenceChange.settlement_verified_at);
  });

  test('multi-unit quotes persist total and quantity, reuse unchanged prices, and invalidate changed purchase minimums', async () => {
    const s = await shop();
    const productData = () => ({ ...listing('bulk', 'ChatGPT Plus'), limit_quantity: quantity, stock_available_quantity: 100 });
    let quantity = 5, total = '51.50';
    await refresh(s.id, [productData()]);
    const product = await publish(s.id, 'bulk', 'human');
    const requested: number[] = [];
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async (url, init) => {
        if (String(url).endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [productData()] } });
        if (String(url).endsWith('/shop/detail')) return Response.json({ code: 0 });
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        requested.push(JSON.parse(init.body).quantity);
        return Response.json({ code: 1, data: { total_amount: total, quantity } });
      },
    });
    await handler(await claim(s.id));
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    const original = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(original.settlement_price, '10.30');
    assert.equal(original.settlement_total_amount, '51.50');
    assert.equal(original.settlement_quantity, 5);
    await handler(await claim(s.id));
    assert.deepEqual(requested, [5]);
    const reused = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.deepEqual(reused.settlement_verified_at, original.settlement_verified_at);
    assert.equal(reused.settlement_quantity, 5);
    quantity = 10; total = '100.00';
    await handler(await claim(s.id));
    assert.deepEqual(requested, [5], 'changed purchase minimums are listed before checkout');
    const estimate = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(estimate.settlement_kind, 'estimated');
    assert.equal(estimate.settlement_quantity, 10);
    assert.equal(estimate.settlement_total_amount, '106.00');
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    assert.deepEqual(requested, [5, 10]);
    const updated = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(updated.settlement_price, '10.00');
    assert.equal(updated.settlement_total_amount, '100.00');
    assert.equal(updated.settlement_quantity, 10);
  });

  test('a failed changed-quantity quote cannot retain the old unit price', async () => {
    const s = await shop();
    await refresh(s.id, [listing('bulk-failure')]);
    const product = await publish(s.id, 'bulk-failure');
    await database.updateTable('offers').set({
      settlement_price: '10.30', settlement_kind: 'verified', settlement_verified_at: new Date(), settlement_payment_method: 'Alipay',
      settlement_quantity: 1, settlement_total_amount: '10.30',
    }).where('product_id', '=', product.id).execute();
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async url => {
        if (String(url).endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [
          { ...listing('bulk-failure'), limit_quantity: 5, stock_available_quantity: 10 },
        ] } });
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        throw new Error('crawler request timed out');
      },
    });
    await handler(await claim(s.id));
    const supplement = await queueSupplement(s.id);
    await runSupplement(handler, supplement.id);
    assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', supplement.id).executeTakeFirstOrThrow()).status, 'queued');
    const offer = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(offer.settlement_price, '10.60');
    assert.equal(offer.settlement_quantity, 5);
    assert.equal(offer.settlement_total_amount, '53.00');
    assert.match(offer.settlement_payment_method!, /预估/);
  });

  test('independent settlement retries preserve expired actual quotes without changing successful list history', async () => {
    const s = await shop();
    await refresh(s.id, [listing('retry'), listing('private')]);
    const published = await publish(s.id, 'retry');
    let fail = false, price = 10;
    const quoted: string[] = [];
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async (url, options) => {
        if (String(url).endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [listing('retry', 'ChatGPT Plus', price), listing('private')] } });
        if (String(url).endsWith('/shop/detail')) return Response.json({ code: 0 });
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        quoted.push(JSON.parse(options.body).goods_no);
        if (fail) throw new Error('crawler request timed out');
        return Response.json({ code: 1, data: { total_amount: '10.30' } });
      },
    });
    const first = await claim(s.id);
    await handler(first);
    assert.deepEqual(quoted, []);
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    assert.deepEqual(quoted, ['retry']);
    await database.updateTable('offers').set({ settlement_verified_at: new Date(0) }).where('product_id', '=', published.id).execute();
    fail = true;
    const retry = await claim(s.id);
    await handler(retry);
    const retained = await database.selectFrom('offers').selectAll().where('product_id', '=', published.id).executeTakeFirstOrThrow();
    assert.equal(retained.settlement_price, '10.30');
    assert.equal(retained.settlement_verified_at!.getTime(), 0);
    assert.equal(retained.settlement_payment_method, 'Alipay');
    const row = await database.selectFrom('fetch_runs').selectAll().where('id', '=', retry.id).executeTakeFirstOrThrow();
    assert.equal(row.status, 'succeeded', 'settlement failure must not retry the shop list');
    assert.equal(row.item_count, 2n, 'the complete goods snapshot is already committed');
    const report = jsonObject(row.settlement_report);
    assert.equal(report.listStatus, 'succeeded');
    assert.equal(report.failed, 0);
    assert.equal(report.retryable, 0);
    assert.equal(report.estimated, 2);
    assert.equal(report.verified, 0);
    assert.equal(row.error, null);
    await enqueueDueSettlements(database);
    const supplement = await database.selectFrom('fetch_runs').selectAll().where('shop_id', '=', s.id)
      .where('task_type', '=', 'settlement').where('status', '=', 'queued').executeTakeFirstOrThrow();
    assert.equal(supplement.status, 'queued');
    assert.equal(supplement.source_fetch_run_id, null);
    assert.equal((supplement.settlement_payload as any).products.length, 1, 'unpublished products must not enter settlement');
    assert.equal((supplement.settlement_payload as any).products[0].verifiedAt, new Date(0).toISOString());
    await runSupplement(handler, supplement.id);
    const failedAttempt = await database.selectFrom('fetch_runs').selectAll().where('id', '=', supplement.id).executeTakeFirstOrThrow();
    assert.equal(failedAttempt.status, 'queued');
    const failureReport = jsonObject(failedAttempt.settlement_report);
    assert.equal(failureReport.listStatus, 'not_requested');
    assert.equal(failureReport.failed, 1);
    assert.equal(failureReport.retryable, 1);
    assert.equal(jsonObject(failureReport.reasons).request_failed, 1);
    assert.match(failedAttempt.error!, /settlement network failure/);
    assert.equal((failedAttempt.settlement_payload as any).products[0].verifiedAt, new Date(0).toISOString());
    fail = false;
    await runSupplement(handler, supplement.id);
    assert.equal((await database.selectFrom('fetch_runs').selectAll().where('id', '=', supplement.id).executeTakeFirstOrThrow()).status, 'succeeded');
    assert.deepEqual(await database.selectFrom('fetch_runs').selectAll().where('id', '=', retry.id).executeTakeFirstOrThrow(), row);
    fail = true;
    price = 12;
    const changed = await claim(s.id);
    await handler(changed);
    await runSupplement(handler, (await queueSupplement(s.id)).id);
    assert.equal((await database.selectFrom('offers').select('settlement_price').where('product_id', '=', published.id).executeTakeFirstOrThrow()).settlement_price, '12.72');
  });

  test('terminal settlement failures appear in independent history without retrying the successful list', async () => {
    const s = await shop();
    await refresh(s.id, [listing('no-channel')]);
    await publish(s.id, 'no-channel');
    const job = await claim(s.id);
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async url => Response.json({ code: 1, data: { list: String(url).endsWith('/goods/list') ? [listing('no-channel')] : [] } }),
    });
    await handler(job);
    const row = await database.selectFrom('fetch_runs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.equal(row.status, 'succeeded');
    assert.equal(row.error, null);
    const settlement = await queueSupplement(s.id);
    await runSupplement(handler, settlement.id);
    const failed = await database.selectFrom('fetch_runs').selectAll().where('id', '=', settlement.id).executeTakeFirstOrThrow();
    assert.equal(failed.status, 'failed');
    assert.equal(jsonObject(jsonObject(failed.settlement_report).reasons).no_payment_channel, 1);
    assert.equal(jsonObject(failed.settlement_report).estimated, 1);
    assert.match(failed.error!, /settlement failure/);
    const page = await new AdminRepository(database).listRunHistory({ shopId: s.id, limit: 100 });
    assert.equal(jsonObject(page.items.find(item => item.id === settlement.id)!.settlement_report).failed, 1);
    assert.equal(jsonObject(page.items.find(item => item.id === job.id)!.settlement_report).failed, 0);
    assert.deepEqual(await database.selectFrom('fetch_runs').select('id').where('shop_id', '=', s.id)
      .where('status', '=', 'queued').execute(), [], 'terminal failures must not enter the retry queue');
  });

  test('a still-valid prior price needs no scheduled recheck and is not renewed', async () => {
    const s = await shop();
    await refresh(s.id, [listing('fresh-failure')]);
    const product = await publish(s.id, 'fresh-failure');
    const verifiedAt = new Date(Date.now() - 2000);
    await database.updateTable('offers').set({ settlement_price: '10.30', settlement_kind: 'verified', settlement_quantity: 1, settlement_total_amount: '10.30', settlement_verified_at: verifiedAt, settlement_payment_method: 'Alipay' })
      .where('product_id', '=', product.id).execute();
    const requests: string[] = [];
    await createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async url => {
        requests.push(new URL(String(url)).pathname);
        if (String(url).endsWith('/shop/detail')) return Response.json({ code: 0 });
        return Response.json({ code: 1, data: { list: [listing('fresh-failure')] } });
      },
    })(await claim(s.id));
    assert.deepEqual(requests, ['/shopApi/goods/list', '/shopApi/shop/detail']);
    const retained = await database.selectFrom('offers').select(['settlement_price', 'settlement_verified_at']).where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(retained.settlement_price, '10.30');
    assert.deepEqual(retained.settlement_verified_at, verifiedAt);
  });

  test('proxy authentication failure terminates independent settlement and preserves the successful list', async () => {
    const s = await shop();
    await refresh(s.id, [listing('auth')]);
    await publish(s.id, 'auth');
    const auth = Object.assign(new Error('proxy authentication failed'), { name: 'ProxyAuthenticationError', retryClass: 'configuration', retryable: false });
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async url => {
        if (String(url).endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [listing('auth')] } });
        if (String(url).endsWith('/shop/detail')) return Response.json({ code: 0 });
        throw auth;
      },
    });
    const run = await claim(s.id);
    await handler(run);
    const completed = await database.selectFrom('fetch_runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow();
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.error, null);
    const settlement = await queueSupplement(s.id);
    await runSupplement(handler, settlement.id);
    const failed = await database.selectFrom('fetch_runs').selectAll().where('id', '=', settlement.id).executeTakeFirstOrThrow();
    assert.equal(failed.status, 'failed');
    assert.equal((failed.settlement_report as any).reasons.proxy_authentication, 1);
    assert.equal((failed.settlement_report as any).estimated, 1);
    assert.equal((failed.settlement_report as any).retryable, 0);
    assert.deepEqual(await database.selectFrom('fetch_runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow(), completed);
    assert.deepEqual(await database.selectFrom('fetch_runs').select('id').where('shop_id', '=', s.id)
      .where('status', '=', 'queued').execute(), []);
  });

  test('mixed actual and estimated prices retry only failures and replace estimates on recovery', async () => {
    const s = await shop();
    const listings = [listing('ok'), listing('retry-one'), listing('retry-two')];
    await refresh(s.id, listings);
    for (const item of listings) await publish(s.id, item.goods_no);
    let phase = 0, listCalls = 0;
    const quoted: string[][] = [[], [], []];
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async (url, init) => {
        if (String(url).endsWith('/goods/list')) { listCalls++; return Response.json({ code: 1, data: { list: listings } }); }
        if (String(url).endsWith('/shop/detail')) return Response.json({ code: 0 });
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        const id = JSON.parse(init.body).goods_no;
        quoted[phase]!.push(id);
        if ((phase === 0 && id !== 'ok') || (phase === 1 && id === 'retry-one')) throw new Error('network unavailable');
        return Response.json({ code: 1, data: { total_amount: '10.30' } });
      },
    });
    const listJob = await claim(s.id);
    await handler(listJob);
    assert.deepEqual(quoted, [[], [], []]);
    const queue = await queueSupplement(s.id);
    assert.equal((queue.settlement_payload as any).products.length, 3);
    await runSupplement(handler, queue.id);
    const firstAttempt = await database.selectFrom('fetch_runs').selectAll().where('id', '=', queue.id).executeTakeFirstOrThrow();
    assert.equal(firstAttempt.status, 'queued');
    assert.equal((firstAttempt.settlement_payload as any).products.length, 2);
    const initialOffers = await database.selectFrom('offers').selectAll().where('product_id', 'in',
      database.selectFrom('products').select('id').where('shop_id', '=', s.id)).execute();
    assert.equal(initialOffers.filter(row => row.settlement_payment_method!.includes('预估')).length, 2);
    phase = 1;
    await runSupplement(handler, queue.id);
    const intermediate = await database.selectFrom('fetch_runs').selectAll().where('id', '=', queue.id).executeTakeFirstOrThrow();
    assert.equal(intermediate.status, 'queued');
    assert.equal((intermediate.settlement_report as any).verified, 2);
    assert.equal((intermediate.settlement_report as any).estimated, 1);
    phase = 2;
    await runSupplement(handler, queue.id);
    assert.equal(listCalls, 1, 'supplements must never refetch the list');
    assert.deepEqual(quoted, [['ok', 'retry-one', 'retry-two'], ['retry-one', 'retry-two'], ['retry-one']]);
    const row = await database.selectFrom('fetch_runs').selectAll().where('id', '=', queue.id).executeTakeFirstOrThrow();
    assert.equal(row.status, 'succeeded');
    assert.equal((row.crawl_metrics as any).attempts, 3);
    assert.equal((row.crawl_metrics as any).listSucceeded, 0);
    assert.equal((row.settlement_report as any).verified, 3);
    assert.equal((row.settlement_report as any).estimated, 0);
    assert.deepEqual((row.settlement_payload as any).products, []);
    assert.ok((await database.selectFrom('offers').select('settlement_payment_method').where('product_id', 'in',
      database.selectFrom('products').select('id').where('shop_id', '=', s.id)).execute()).every(row => row.settlement_payment_method === 'Alipay'));
  });

  test('multi-unit settlement retry uses the original minimum and persists sub-cent unit prices atomically', async () => {
    const s = await shop();
    const item = { ...listing('bulk-retry'), limit_quantity: 5, stock_available_quantity: 100 };
    await refresh(s.id, [item]);
    const product = await publish(s.id, item.goods_no);
    let failing = true, listCalls = 0;
    const quantities: number[] = [];
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async (url, init) => {
        if (String(url).endsWith('/goods/list')) { listCalls++; return Response.json({ code: 1, data: { list: [item] } }); }
        if (String(url).endsWith('/shop/detail')) return Response.json({ code: 0 });
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        quantities.push(JSON.parse(init.body).quantity);
        if (failing) throw new Error('network unavailable');
        return Response.json({ code: 1, data: { total_amount: '0.01', quantity: 5 } });
      },
    });
    const initial = await claim(s.id);
    await handler(initial);
    const estimate = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(estimate.settlement_quantity, 5);
    assert.equal(estimate.settlement_total_amount, '53.00');
    const queued = await queueSupplement(s.id);
    await runSupplement(handler, queued.id);
    failing = false;
    await database.updateTable('fetch_runs').set({ available_at: new Date(0) }).where('id', '=', queued.id).execute();
    const retry = (await new JobsRepository(database).claimNext('fetch_run', 'bulk-retry', 120000))!;
    assert.equal(retry.id, queued.id);
    await handler(retry);
    assert.equal(listCalls, 1);
    assert.deepEqual(quantities, [5, 5]);
    const offer = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(offer.settlement_price, '0.002');
    assert.equal(offer.settlement_quantity, 5);
    assert.equal(offer.settlement_total_amount, '0.01');
    assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', queued.id).executeTakeFirstOrThrow()).status, 'succeeded');
  });

  test('ACG USD recrawls repair mislabeled CNY offers and never retain native verification', async () => {
    const s = await shop();
    await database.updateTable('shops').set({ url: 'https://ellaixshop.com/', protocol: 'acg-faka' }).where('id', '=', s.id).execute();
    let currency = 'CNY', rate = 0.125, failRate = false;
    const fetchImpl: typeof fetch = async input => {
      const url = new URL(String(input));
      const json = (data: unknown) => Response.json({ code: 200, data });
      if (url.hostname === 'latest.currency-api.pages.dev') {
        if (failRate) throw new Error('FX unavailable');
        return Response.json({ cny: { usd: rate } });
      }
      if (url.pathname === '/') return new Response(`<html><script>setVar("CURRENCY",{"code":"${currency}"});</script></html>`);
      if (url.pathname.endsWith('/data')) return json([]);
      if (url.pathname.endsWith('/commodity')) return Response.json({ code: 200, total: 1, data: [{ id: 110, name: 'Plus', status: 1 }] });
      if (url.pathname.endsWith('/commodityDetail')) return json({ id: 110, name: 'Plus', status: 1,
        description: 'Monthly subscription', inventory_hidden: 0, minimum: 1, maximum: 0,
        draft_status: 0, only_user: 0, purchase_count: 0, config: [] });
      if (url.pathname.endsWith('/stock')) return json({ stock: 1, stock_state: 1 });
      if (url.pathname.endsWith('/valuation')) return json({ price: '17.12' });
      if (url.pathname.endsWith('/pay')) return json([]);
      throw new Error(`unexpected endpoint ${url.pathname}`);
    };
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      publicFetchFactory: async () => ({ fetch: fetchImpl, dial: async () => { throw new Error('Unexpected socket dial'); }, close: async () => {} }),
      fetchFactory: () => fetchImpl,
    });
    await handler(await claim(s.id));
    const product = await publish(s.id, '110');
    const offer = () => database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal((await offer()).settlement_price, '18.15');
    currency = 'USD';
    await handler(await claim(s.id));
    let saved = await offer();
    assert.equal(saved.currency, 'CNY');
    assert.equal(saved.price, '136.96');
    assert.equal(saved.settlement_price, '145.18');
    assert.equal(saved.settlement_kind, 'estimated');
    assert.match(saved.settlement_payment_method!, /USD.*汇率/);
    assert.equal((await database.selectFrom('products').select('content_version')
      .where('id', '=', product.id).executeTakeFirstOrThrow()).content_version, product.content_version);
    const fakeVerification = () => database.updateTable('offers').set({ settlement_price: '200.00',
      settlement_total_amount: '200.00', settlement_kind: 'verified', settlement_verified_at: new Date(),
      settlement_payment_method: 'Old CNY checkout' }).where('id', '=', saved.id).execute();
    await fakeVerification();
    await handler(await claim(s.id));
    assert.equal((await offer()).settlement_kind, 'estimated', 'same numeric base cannot preserve a native quote');
    await fakeVerification();
    const queued = await queueSupplement(s.id);
    const retry = (await new JobsRepository(database).claimNext('fetch_run', 'usd-retry', 120000))!;
    assert.equal(retry.id, queued.id);
    await handler(retry);
    saved = await offer();
    assert.equal(saved.settlement_price, '145.18');
    assert.equal(saved.settlement_kind, 'estimated', 'supplement replaces incompatible native verification');
    await publishChanges();
    const catalog = await new CatalogRepository(database).search({ shopId: String(s.id), currency: 'CNY', tags: [], limit: 10 });
    assert.equal(catalog.items[0]?.offers[0]?.price, '145.18');
    assert.equal(catalog.items[0]?.offers[0]?.currency, 'CNY');
    failRate = true;
    const failed = await claim(s.id);
    await assert.rejects(handler(failed), /FX unavailable/);
    assert.deepEqual(await offer(), saved, 'FX failure cannot overwrite price or renew its timestamp');
    await database.updateTable('fetch_runs').set({ status: 'cancelled' }).where('id', '=', failed.id).execute();
    failRate = false;
    rate = 0.1;
    await handler(await claim(s.id));
    saved = await offer();
    assert.equal(saved.price, '171.20');
    assert.equal(saved.settlement_price, '181.47');
    assert.equal(saved.settlement_kind, 'estimated');
  });

  test('missing ACG goods are retired by supplemental quotes and restore only after a complete live snapshot', async () => {
    const s = await shop();
    await database.updateTable('shops').set({ url: 'https://apiciyuan.top/', protocol: 'acg-faka' }).where('id', '=', s.id).execute();
    let missing = false, missingAtPayment = false;
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async input => {
      const url = new URL(String(input));
      requests.push(url.pathname + url.search);
      const json = (data: unknown) => Response.json({ code: 200, data });
      if (url.pathname === '/') return new Response('<html><script>setVar("CURRENCY",{"code":"CNY"});</script></html>');
      if (url.pathname.endsWith('/data')) return json([]);
      if (url.pathname.endsWith('/commodity')) return Response.json({ code: 200, total: 1, data: [{ id: 220, name: 'Plus', status: 1 }] });
      if (url.pathname.endsWith('/commodityDetail')) return missing ? Response.json({ code: 0, msg: '商品不存在' })
        : json({ id: 220, name: 'Plus', status: 1, inventory_hidden: 0, minimum: 1, maximum: 0,
          draft_status: 0, only_user: 0, purchase_count: 0, config: [], order_sold: 100 });
      if (url.pathname.endsWith('/stock')) return json({ stock: 1, stock_state: 1 });
      if (url.pathname.endsWith('/valuation')) return json({ price: '10.00' });
      if (url.pathname.endsWith('/pay')) return missingAtPayment && url.searchParams.has('itemId')
        ? Response.json({ code: 0, msg: '商品已下架' }) : json([{ id: 1, name: '支付宝 5% 手续费', handle: 'Epay' }]);
      throw new Error('unexpected endpoint');
    };
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      publicFetchFactory: async () => ({ fetch: fetchImpl, dial: async () => { throw new Error('Unexpected socket dial in fetch fixture'); }, close: async () => {} }),
      fetchFactory: () => fetchImpl,
    });
    await handler(await claim(s.id));
    const product = await publish(s.id, '220');
    assert.ok((await visibleProducts()).includes(String(product.id)));
    const queued = await queueSupplement(s.id);
    missing = true;
    const retry = (await new JobsRepository(database).claimNext('fetch_run', 'missing-retry', 120000))!;
    assert.equal(retry.id, queued.id);
    await handler(retry);
    const retired = await database.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(retired.deletion_source, 'crawler_missing');
    assert.ok(retired.deleted_at);
    assert.ok(!(await visibleProducts()).includes(String(product.id)));
    await handler(await claim(s.id));
    assert.ok(!(await visibleProducts()).includes(String(product.id)));
    missing = false;
    await handler(await claim(s.id));
    assert.equal((await database.selectFrom('products').select('deleted_at').where('id', '=', product.id).executeTakeFirstOrThrow()).deleted_at, null);
    assert.ok((await visibleProducts()).includes(String(product.id)));
    const beforePayment = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    const salesEvidence = readShopRating(beforePayment.shop_rating, beforePayment, Date.now()).details?.productSales;
    assert.deepEqual(salesEvidence, { total: 1, observed: 1, contribution: '1.67' });
    missingAtPayment = true;
    await database.updateTable('offers').set({ settlement_price: '10.50', settlement_verified_at: new Date(0),
      settlement_payment_method: '支付宝 5% 手续费', settlement_quantity: 1, settlement_total_amount: '10.50' })
      .where('product_id', '=', product.id).execute();
    await handler(await claim(s.id));
    assert.equal((await database.selectFrom('products').select('deleted_at').where('id', '=', product.id).executeTakeFirstOrThrow()).deleted_at, null);
    requests.length = 0;
    const paymentRun = await queueSupplement(s.id);
    await runSupplement(handler, paymentRun.id);
    const paymentResult = await database.selectFrom('fetch_runs').selectAll().where('id', '=', paymentRun.id).executeTakeFirstOrThrow();
    assert.ok(requests.includes('/user/api/index/pay?itemId=220'), JSON.stringify({ requests, report: paymentResult.settlement_report }));
    assert.equal(jsonObject(jsonObject(paymentResult.settlement_report).reasons).product_unavailable, 1);
    const removedDuringPayment = await database.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
    assert.ok(removedDuringPayment.deleted_at);
    assert.equal(removedDuringPayment.deletion_source, 'crawler_missing');
    assert.ok(!(await visibleProducts()).includes(String(product.id)));
    const afterPayment = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.deepEqual(readShopRating(afterPayment.shop_rating, afterPayment, Date.now()).details?.productSales, salesEvidence,
      'settlement filtering must not remove a collected source unit from the sales denominator');
  });

  test('incomplete ACG category pages cannot retire products from a previous complete snapshot', async () => {
    const s = await shop();
    await database.updateTable('shops').set({ url: 'https://apiciyuan.top/', protocol: 'acg-faka' }).where('id', '=', s.id).execute();
    const listings = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: `Snapshot P${i + 1}`, status: 1 }));
    let incomplete = false;
    let reportTotal = false;
    const fetchImpl: typeof fetch = async input => {
      const url = new URL(String(input));
      const json = (data: unknown) => Response.json({ code: 200, data });
      if (url.pathname === '/') return new Response('<html><script>setVar("CURRENCY",{"code":"CNY"});</script></html>');
      if (url.pathname.endsWith('/data')) return json([{ id: 1, commodity_count: 30 }]);
      if (url.pathname.endsWith('/commodity')) {
        const page = Number(url.searchParams.get('page'));
        const limit = Number(url.searchParams.get('limit'));
        assert.equal(limit, 12);
        const data = incomplete && page === 2 ? [] : listings.slice((page - 1) * limit, page * limit);
        return reportTotal ? Response.json({ code: 200, data, total: 30 }) : json(data);
      }
      if (url.pathname.endsWith('/commodityDetail')) {
        const id = Number(url.searchParams.get('commodityId'));
        return json({ id, name: `Snapshot P${id}`, status: 1, inventory_hidden: 0, minimum: 1, maximum: 0,
          draft_status: 0, only_user: 0, purchase_count: 0, config: {}, description: incomplete && id === 1 ? '禁止购买' : '', order_sold: incomplete ? 100000 : 100 });
      }
      if (url.pathname.endsWith('/stock')) return json({ stock: 1, stock_state: 1 });
      if (url.pathname.endsWith('/valuation')) return json({ price: reportTotal ? '12.00' : '10.00' });
      if (url.pathname.endsWith('/pay')) return json([]);
      throw new Error('unexpected ACG endpoint');
    };
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      publicFetchFactory: async () => ({ fetch: fetchImpl, dial: async () => { throw new Error('Unexpected socket dial in fetch fixture'); }, close: async () => {} }),
      fetchFactory: () => fetchImpl,
    });
    await handler(await claim(s.id));
    const before = await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).orderBy('id').execute();
    assert.equal(before.length, 30);
    const ratingBefore = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.equal(readShopRating(ratingBefore.shop_rating, ratingBefore, Date.now()).score, '1.67');
    incomplete = true;
    reportTotal = true;
    const job = await claim(s.id);
    await handler(job);
    const run = await database.selectFrom('fetch_runs').select(['status', 'item_count', 'crawl_metrics']).where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.equal(run.status, 'succeeded');
    assert.equal(Number(run.item_count), 17);
    assert.equal((run.crawl_metrics as { list: { partial: boolean } }).list.partial, true);
    assert.deepEqual((await database.selectFrom('shops').select('shop_rating').where('id', '=', s.id).executeTakeFirstOrThrow()).shop_rating,
      ratingBefore.shop_rating);
    const offers = await database.selectFrom('products as p').innerJoin('offers as o', 'o.product_id', 'p.id')
      .select(['p.external_id', 'p.deleted_at', 'o.is_stale', 'o.price']).where('p.shop_id', '=', s.id).execute();
    assert.equal(offers.length, 30);
    for (const offer of offers) {
      if (Number(offer.external_id) === 1) {
        assert.ok(offer.deleted_at);
        assert.equal(Number(offer.price), 10);
        continue;
      }
      assert.equal(offer.deleted_at, null);
      assert.equal(offer.is_stale, false);
      assert.equal(Number(offer.price), Number(offer.external_id) >= 13 && Number(offer.external_id) <= 24 ? 10 : 12);
    }
    reportTotal = false;
    const afterPartial = await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).orderBy('id').execute();
    await assert.rejects(handler(await claim(s.id)), /incomplete category pagination/);
    assert.deepEqual(await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).orderBy('id').execute(), afterPartial);
  });

  test('settlement retry drops changed source and product snapshots without issuing quote requests', async () => {
    for (const change of ['source', 'product', 'newer-quote']) {
      const s = await shop();
      await refresh(s.id, [listing('retry')]);
      const product = await publish(s.id, 'retry');
      let phase = 'list', calls = 0;
      const handler = createCrawlerHandler(database, new ProductsRepository(database), {
        fetchFactory: () => async url => {
          if (String(url).endsWith('/shop/detail')) return Response.json({ code: 0 });
          calls++;
          assert.equal(phase, 'list', 'a superseded retry must not use the network');
          if (String(url).endsWith('/goods/list')) return Response.json({ code: 1, data: { list: [listing('retry')] } });
          throw new Error('network unavailable');
        },
      });
      const listJob = await claim(s.id);
      await handler(listJob);
      const queue = await queueSupplement(s.id);
      if (change === 'source') await database.updateTable('shops').set({ url: 'https://www.16688.store/shop/changed' }).where('id', '=', s.id).execute();
      if (change === 'product') await database.updateTable('products').set({ content_version: sql`content_version + 1` }).where('id', '=', product.id).execute();
      if (change === 'newer-quote') await database.updateTable('offers').set({ settlement_price: '9.99', settlement_kind: 'verified', settlement_total_amount: '9.99', settlement_verified_at: new Date(), settlement_payment_method: 'Alipay' }).where('product_id', '=', product.id).execute();
      phase = 'retry';
      await database.updateTable('fetch_runs').set({ available_at: new Date(0) }).where('id', '=', queue.id).execute();
      const retry = (await new JobsRepository(database).claimNext('fetch_run', 'retry-test', 120000))!;
      await handler(retry);
      assert.equal(calls, 1, 'superseded settlement must not make any network requests');
      assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', queue.id).executeTakeFirstOrThrow()).status, 'succeeded');
    }
  });

  test('a new complete list cancels attempted settlement baselines and exposes replacement due work', async () => {
    for (const status of ['queued', 'running'] as const) {
      const s = await shop();
      await refresh(s.id, [listing('superseded')]);
      const product = await publish(s.id, 'superseded');
      const listJob = await claim(s.id);
      const previous = await queueSupplement(s.id);
      await database.updateTable('fetch_runs').set({ attempts: 1n }).where('id', '=', previous.id).execute();
      if (status === 'running') await database.updateTable('fetch_runs').set({
        status, claimed_by: 'old-settlement', claim_token: 'old-token', lease_until: new Date(Date.now() + 120000),
      }).where('id', '=', previous.id).execute();
      await refresh(s.id, [listing('superseded', 'ChatGPT Plus', 12)], listJob);
      const cancelled = await database.selectFrom('fetch_runs').selectAll().where('id', '=', previous.id).executeTakeFirstOrThrow();
      assert.equal(cancelled.status, 'cancelled');
      assert.ok(cancelled.finished_at);
      assert.equal(cancelled.claimed_by, null);
      assert.equal(cancelled.claim_token, null);
      assert.equal(cancelled.lease_until, null);
      assert.deepEqual(cancelled.settlement_payload, previous.settlement_payload);
      const offer = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
      assert.equal(offer.price, '12.00');
      assert.equal(offer.settlement_kind, 'estimated');
      assert.ok(offer.settlement_refresh_at && offer.settlement_refresh_at.getTime() <= Date.now());
      await enqueueDueSettlements(database);
      const replacement = await database.selectFrom('fetch_runs').selectAll().where('shop_id', '=', s.id)
        .where('task_type', '=', 'settlement').where('status', '=', 'queued').executeTakeFirstOrThrow();
      assert.notEqual(replacement.id, previous.id);
      assert.equal((replacement.settlement_payload as any).products[0].price, '12.00');
      await database.updateTable('fetch_runs').set({ status: 'cancelled' }).where('id', '=', replacement.id).execute();
    }
  });

  test('repeated list snapshots retain unattempted settlement queue position and quote only the latest eligible products', async () => {
    const s = await shop();
    const initial = ['unchanged', 'changed', 'sold-out', 'removed', 'unpublished'].map(id => listing(id));
    await refresh(s.id, initial);
    for (const item of initial) await publish(s.id, item.goods_no);
    const listJob = await claim(s.id);
    const pending = await queueSupplement(s.id);
    const queuedAt = new Date(Date.now() - 600_000);
    await database.updateTable('fetch_runs').set({ started_at: queuedAt, available_at: queuedAt })
      .where('id', '=', pending.id).execute();
    const unpublished = await database.selectFrom('products').select('id')
      .where('shop_id', '=', s.id).where('external_id', '=', 'unpublished').executeTakeFirstOrThrow();
    await database.deleteFrom('standard_product_members').where('product_id', '=', unpublished.id).execute();
    const latest = [
      listing('unchanged'), listing('changed', 'ChatGPT Plus', 12),
      { ...listing('sold-out'), stock_available_quantity: 0 }, listing('unpublished'),
    ];
    for (let iteration = 0; iteration < 3; iteration++) {
      const refreshStartedAt = Date.now();
      await refresh(s.id, latest, iteration === 0 ? listJob : await legacyConcurrentClaim(s.id));
      const refreshFinishedAt = Date.now();
      const retained = await database.selectFrom('fetch_runs').selectAll().where('id', '=', pending.id).executeTakeFirstOrThrow();
      assert.equal(retained.status, 'queued');
      assert.equal(retained.attempts, 0n);
      assert.deepEqual(retained.started_at, queuedAt);
      assert.deepEqual(retained.available_at, queuedAt);
      const payload = retained.settlement_payload as any;
      assert.equal(payload.products.length, 2);
      const baselines = await database.selectFrom('products as p').innerJoin('offers as o', 'o.product_id', 'p.id')
        .select(['p.id', 'p.content_version', 'p.content_fingerprint', 'o.price', 'o.captured_at', 'o.settlement_verified_at'])
        .where('p.shop_id', '=', s.id).where('p.external_id', 'in', ['unchanged', 'changed']).orderBy('p.id').execute();
      const currentShop = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
      for (const product of payload.products) {
        assert.ok(Date.parse(product.dueAt) >= refreshStartedAt && Date.parse(product.dueAt) <= refreshFinishedAt);
      }
      assert.deepEqual([...payload.products].map(({ dueAt: _dueAt, ...baseline }: Record<string, unknown>) => baseline)
        .sort((a, b) => Number(a.productId) - Number(b.productId)), settlementPayload(currentShop, baselines).products);
      assert.equal(await database.selectFrom('fetch_runs').select('id').where('shop_id', '=', s.id)
        .where('task_type', '=', 'settlement').execute().then(rows => rows.length), 1);
    }
    const quoted: string[] = [];
    await runSupplement(createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async (url, init) => {
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        assert.ok(String(url).endsWith('/payment/quotePrice'));
        const id = JSON.parse(init.body).goods_no;
        quoted.push(id);
        return Response.json({ code: 1, data: { total_amount: id === 'changed' ? '12.36' : '10.30' } });
      },
    }), pending.id);
    assert.deepEqual(quoted.sort(), ['changed', 'unchanged']);
    assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', pending.id).executeTakeFirstOrThrow()).status, 'succeeded');
  });

  test('a refreshed queue with no eligible products is cancelled without a replacement', async () => {
    const s = await shop();
    await refresh(s.id, [listing('gone')]);
    await publish(s.id, 'gone');
    const listJob = await claim(s.id);
    const pending = await queueSupplement(s.id);
    await refresh(s.id, [], listJob);
    assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', pending.id).executeTakeFirstOrThrow()).status, 'cancelled');
    await enqueueDueSettlements(database);
    assert.equal((await database.selectFrom('fetch_runs').select('id').where('shop_id', '=', s.id)
      .where('status', 'in', ['queued', 'running']).execute()).length, 0);
  });

  test('terminal failures retain their reason while transient estimates recover within the same retry job', async () => {
    const s = await shop();
    const listings = [listing('invalid'), listing('recover')];
    await refresh(s.id, listings);
    for (const item of listings) await publish(s.id, item.goods_no);
    let phase = 0;
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async (url, init) => {
        if (String(url).endsWith('/goods/list')) return Response.json({ code: 1, data: { list: listings } });
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        if (phase === 0 || (phase === 1 && JSON.parse(init.body).goods_no === 'recover')) throw new Error('network unavailable');
        return Response.json({ code: 1, data: { total_amount: phase === 1 ? 'invalid' : '10.30' } });
      },
    });
    const initial = await claim(s.id);
    await handler(initial);
    const queued = await queueSupplement(s.id);
    await runSupplement(handler, queued.id);
    phase = 1;
    await runSupplement(handler, queued.id);
    const estimated = await database.selectFrom('fetch_runs').selectAll().where('id', '=', queued.id).executeTakeFirstOrThrow();
    assert.equal((estimated.settlement_report as any).estimated, 2);
    assert.equal((estimated.settlement_report as any).failed, 2);
    assert.equal((estimated.settlement_report as any).reasons.invalid_quote, 1);
    assert.equal((estimated.settlement_report as any).reasons.request_failed, 1);
    assert.equal(estimated.status, 'queued');
    phase = 2;
    await runSupplement(handler, queued.id);
    const final = await database.selectFrom('fetch_runs').selectAll().where('id', '=', queued.id).executeTakeFirstOrThrow();
    assert.equal(final.status, 'failed');
    assert.equal((final.settlement_report as any).failed, 1);
    assert.equal((final.settlement_report as any).verified, 1);
    assert.equal((final.settlement_report as any).estimated, 1);
    assert.equal((final.settlement_report as any).reasons.invalid_quote, 1);
    assert.equal((final.settlement_report as any).reasons.request_failed, undefined);
  });

  test('crawler transaction allows a concurrent heartbeat and fences a replacement claim before commit', async () => {
    for (const reclaim of [false, true]) {
      const s = await shop();
      const job = await claim(s.id);
      const repository = new ProductsRepository(database);
      const upsert = repository.upsertFetchedProducts.bind(repository);
      repository.upsertFetchedProducts = async (tx, rows) => {
        const result = await upsert(tx, rows);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            new JobsRepository(database).heartbeat('fetch_run', job.id, job.claimed_by, 120000, String(job.row.claim_token)),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('heartbeat blocked by crawler transaction')), 1000); }),
          ]);
        } finally { clearTimeout(timer); }
        if (reclaim) await database.updateTable('fetch_runs').set({ claim_token: 'replacement', attempts: job.attempts + 1n }).where('id', '=', job.id).execute();
        return result;
      };
      const handler = createCrawlerHandler(database, repository, {
        fetchFactory: () => async () => Response.json({ code: 1, data: { list: [listing('row')] } }),
      });
      if (reclaim) {
        await assert.rejects(handler(job), /lease expired/);
        assert.equal((await database.selectFrom('products').select('id').where('shop_id', '=', s.id).execute()).length, 0);
        await database.updateTable('fetch_runs').set({ status: 'cancelled' }).where('id', '=', job.id).execute();
      } else await handler(job);
    }
  });

  test('reclaiming an expired crawl lease persists a lease failure for the next worker', async () => {
    const s = await shop();
    const old = await claim(s.id);
    await database.updateTable('fetch_runs').set({ lease_until: new Date(0) }).where('id', '=', old.id).execute();
    const replacement = (await new JobsRepository(database).claimNext('fetch_run', 'replacement', 120000))!;
    assert.equal((replacement.row.crawl_metrics as any)?.leaseFailures, 1);
  });

  test('a reclaimed independent settlement cannot commit quotes, catalog changes or completion', async () => {
    const s = await shop();
    await refresh(s.id, [listing('settlement-lease')]);
    const product = await publish(s.id, 'settlement-lease');
    await publishChanges();
    const beforeOffer = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    const beforeVersion = await database.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow();
    const queued = await queueSupplement(s.id);
    const job = (await new JobsRepository(database).claimNext('fetch_run', 'settlement-lease', 120000))!;
    assert.equal(job.id, queued.id);
    const requests: string[] = [];
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async url => {
        requests.push(new URL(String(url)).pathname);
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        await database.updateTable('fetch_runs').set({ claimed_by: 'replacement', claim_token: 'replacement-token', attempts: job.attempts + 1n })
          .where('id', '=', job.id).execute();
        return Response.json({ code: 1, data: { total_amount: '10.30' } });
      },
    });
    await assert.rejects(handler(job), /lease expired/);
    assert.deepEqual(requests, ['/shopApi/payment/list', '/shopApi/payment/quotePrice']);
    assert.deepEqual(await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow(), beforeOffer);
    assert.deepEqual(await database.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow(), beforeVersion);
    const reclaimed = await database.selectFrom('fetch_runs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.equal(reclaimed.status, 'running');
    assert.equal(reclaimed.claim_token, 'replacement-token');
    assert.deepEqual(reclaimed.settlement_payload, queued.settlement_payload);
  });

  test('cancelled independent settlement retains elapsed phase time without changing the completed list', async () => {
    const s = await shop();
    await refresh(s.id, [listing('cancel-timing')]);
    await publish(s.id, 'cancel-timing');
    const listJob = await claim(s.id);
    await refresh(s.id, [listing('cancel-timing')], listJob);
    const completedList = await database.selectFrom('fetch_runs').selectAll().where('id', '=', listJob.id).executeTakeFirstOrThrow();
    const controller = new AbortController();
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async url => {
        assert.ok(String(url).includes('/payment/'), 'settlement cannot refetch the list');
        await new Promise(resolve => setTimeout(resolve, 25));
        controller.abort(new Error('cancelled during settlement'));
        throw controller.signal.reason;
      },
    });
    await queueSupplement(s.id);
    const job = (await new JobsRepository(database).claimNext('fetch_run', 'timing', 120000))!;
    await assert.rejects(handler(job, controller.signal), /cancelled during settlement/);
    const row = await database.selectFrom('fetch_runs').select('crawl_metrics').where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.ok((row.crawl_metrics as any).durations.settlement >= 20, 'failed settlement still consumed time');
    await database.updateTable('fetch_runs').set({ status: 'cancelled' }).where('id', '=', job.id).execute();
    assert.deepEqual(await database.selectFrom('fetch_runs').selectAll().where('id', '=', listJob.id).executeTakeFirstOrThrow(), completedList);
  });

  test('settlement schema rejects special numeric values and partial verification fields', async () => {
    const s = await shop();
    await refresh(s.id, [listing('settlement-schema')]);
    const product = await database.selectFrom('products').select('id').where('shop_id', '=', s.id).executeTakeFirstOrThrow();
    for (const price of ['NaN', 'Infinity', '-Infinity', '-1', '1000000000000']) {
      await assert.rejects(database.updateTable('offers').set({
        settlement_price: price, settlement_quantity: 1, settlement_total_amount: price, settlement_verified_at: new Date(), settlement_payment_method: 'Alipay',
      }).where('product_id', '=', product.id).execute(), error => ['23514', '22003'].includes((error as { code: string }).code));
    }
    await assert.rejects(database.updateTable('offers').set({ settlement_price: '98.00', settlement_quantity: 1,
      settlement_total_amount: '98.00', settlement_verified_at: null, settlement_payment_method: null })
      .where('product_id', '=', product.id).execute(), error => (error as { code: string }).code === '23514');
    await database.updateTable('offers').set({ settlement_price: '999999999999.99', settlement_quantity: 1, settlement_total_amount: '999999999999.99', settlement_verified_at: new Date(), settlement_payment_method: 'Alipay' })
      .where('product_id', '=', product.id).execute();
    assert.equal((await database.selectFrom('offers').select('settlement_price').where('product_id', '=', product.id).executeTakeFirstOrThrow()).settlement_price, '999999999999.99');
  });

  test('settlement quantity metadata rejects partial, inconsistent and nonfinite totals', async () => {
    const s = await shop();
    await refresh(s.id, [listing('bulk-schema')]);
    const product = await database.selectFrom('products').select('id').where('shop_id', '=', s.id).executeTakeFirstOrThrow();
    for (const [quantity, total, price] of [[null, '51.50', '10.30'], [5, null, '10.30'],
      [0, '0.00', '0.00'], [-1, '51.50', '10.30'], [5, '51.50', '51.50'],
      [5, 'NaN', '10.30'], [5, 'Infinity', '10.30']] as const) {
      await assert.rejects(database.updateTable('offers').set({
        settlement_price: price, settlement_quantity: quantity, settlement_total_amount: total,
        settlement_verified_at: new Date(), settlement_payment_method: 'Alipay',
      }).where('product_id', '=', product.id).execute());
    }
    await database.updateTable('offers').set({
      settlement_price: '0.002', settlement_quantity: 5, settlement_total_amount: '0.01',
      settlement_verified_at: new Date(), settlement_payment_method: 'Alipay',
    }).where('product_id', '=', product.id).execute();
    await assert.rejects(database.updateTable('offers').set({
      settlement_price: null, settlement_verified_at: null, settlement_payment_method: null,
    }).where('product_id', '=', product.id).execute(), 'clearing only part of a bulk quote must fail');
    await database.updateTable('offers').set({
      settlement_price: '142857142857.141428571429', settlement_quantity: 7, settlement_total_amount: '999999999999.99',
    }).where('product_id', '=', product.id).execute();
    assert.equal((await database.selectFrom('offers').select('settlement_price').where('product_id', '=', product.id).executeTakeFirstOrThrow()).settlement_price,
      '142857142857.141428571429');
    await database.updateTable('offers').set({
      settlement_price: '2427184466.019393203883', settlement_quantity: 412, settlement_total_amount: '999999999999.99',
    }).where('product_id', '=', product.id).execute();
  });

  test('migration rollback refuses to reinterpret bulk unit prices as single-purchase quotes', async () => {
    const s = await shop();
    await refresh(s.id, [listing('bulk-rollback')]);
    const product = await database.selectFrom('products').select('id').where('shop_id', '=', s.id).executeTakeFirstOrThrow();
    await database.updateTable('offers').set({
      settlement_price: '10.30', settlement_quantity: 5, settlement_total_amount: '51.50',
      settlement_verified_at: new Date(), settlement_payment_method: 'Alipay',
    }).where('product_id', '=', product.id).execute();
    // Roll back even an unexpectedly successful downgrade so other tests retain their schema.
    const probe = database.transaction().execute(async tx => {
      await downgradeSettlementQuantity(tx as unknown as Kysely<unknown>);
      throw new Error('unsafe downgrade succeeded');
    });
    await assert.rejects(probe, /multi-unit settlements prevent automatic downgrade/);
    const row = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(row.settlement_quantity, 5);
    assert.equal(row.settlement_total_amount, '51.50');
  });

  for (const scenario of [
    { platform: '16688', legacy: false },
    { platform: 'liandong', legacy: false },
  ]) test(`${scenario.platform}${scenario.legacy ? ' historical evidence' : ''} stock refresh hides cached quotes and restores restocked listings without reclassification`, async () => {
    const name = `Stock regression ${++sequence}`;
    const s = await database.insertInto('shops').values({
      platform: scenario.platform, name, enabled: true,
      url: scenario.platform === '16688' ? `https://www.16688.store/shop/stock-${sequence}` : `https://wzyp.cn/shop/stock-${sequence}`,
    }).returning('id').executeTakeFirstOrThrow();
    const refreshStock = async (quantity: number | string | undefined) => {
      const item = scenario.platform === '16688'
        ? { goods_no: 'stock', name, price: 10, stock_available_quantity: quantity, stock_available_status: Number(quantity) === 0 ? 'out' : '' }
        : { goods_key: 'stock', link: 'https://wzyp.cn/item/stock', name, price: 10, extend: { stock_count: quantity, show_stock_type: 0 } };
      const handler = createCrawlerHandler(database, new ProductsRepository(database), {
        fetchFactory: () => async (url, options) => {
          if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
          if (String(url).endsWith('/getUserChannel')) return Response.json({ code: 1, data: [{ id: 1, show_name: 'Alipay', status: 1, custom_status: 1 }] });
          if (/\/(quotePrice|getGoodsPrice)$/.test(String(url))) return Response.json({ code: 1, data: { total_amount: '10.00' } });
          return Response.json({ code: 1, data: { list: JSON.parse(options.body).current > 1 ? [] : [item] } });
        },
      });
      await handler(await claim(s.id));
      return handler;
    };
    await refreshStock(5);
    const original = await publish(s.id, 'stock', 'human');
    const initialHandler = await refreshStock(5);
    await runSupplement(initialHandler, (await queueSupplement(s.id)).id);
    await publishChanges();
    const values = new Map<string, unknown>();
    const service = new CatalogService(new CatalogRepository(database), createCache({ stores: [new Keyv({ store: values })], ttl: 30_000 }));
    const query = { shopId: String(s.id), tags: [], limit: 100 };
    const initial = await service.getCatalog(query);
    assert.deepEqual(initial.items.flatMap(item => item.offers.map(offer => offer.productId)), [String(original.id)]);
    assert.equal(initial.items[0]?.offers[0]?.priceStatus, 'verified');
    assert.deepEqual(await service.getCatalog(query), initial);
    assert.ok(values.size > 0, 'responses use a bounded five-second cache');

    await refreshStock('0');
    await publishChanges();
    values.clear();
    const offer = await database.selectFrom('offers').select(['stock_available', 'is_stale']).where('product_id', '=', original.id).executeTakeFirstOrThrow();
    assert.deepEqual(offer, { stock_available: false, is_stale: false });
    const unavailable = await service.getCatalog(query);
    assert.deepEqual(unavailable.items, []);
    assert.equal(unavailable.total, 0);
    assert.deepEqual(await service.getFacets(query), { tagFacets: [], nextExpiryAt: null });
    assert.deepEqual(unavailable.platformFacets, []);
    const unchanged = await database.selectFrom('products').selectAll().where('id', '=', original.id).executeTakeFirstOrThrow();
    assert.equal(unchanged.deleted_at, null);
    assert.equal(unchanged.content_version, original.content_version);
    assert.equal(unchanged.standardization_revision, original.standardization_revision);

    await refreshStock(undefined);
    assert.deepEqual((await service.getCatalog(query)).items, []);
    assert.equal((await database.selectFrom('offers').select('stock_available').where('product_id', '=', original.id).executeTakeFirstOrThrow()).stock_available, false);

    const restockedHandler = await refreshStock('7');
    await runSupplement(restockedHandler, (await queueSupplement(s.id)).id);
    await publishChanges();
    values.clear();
    const restocked = await service.getCatalog(query);
    assert.deepEqual(restocked.items.flatMap(item => item.offers.map(offer => offer.productId)), [String(original.id)]);
    assert.equal(restocked.items[0]?.offers[0]?.inStock, true);
    assert.equal(restocked.items[0]?.offers[0]?.priceStatus, 'verified');
    assert.deepEqual(restocked.items[0]?.offers[0]?.tags, initial.items[0]?.offers[0]?.tags);
    assert.deepEqual(restocked.items[0]?.offers[0]?.tags.filter(tag => tag.name === 'duration'), [{ name: 'duration', value: 30 }]);
    assert.equal((await database.selectFrom('standardization_outbox').select('id').where('product_id', '=', original.id).execute()).length, 1);
    assert.deepEqual((await database.selectFrom('product_change_events').select('event_type')
      .where('product_id', '=', original.id).orderBy('id').execute()).map(event => event.event_type), ['created']);
  });

  for (const previousQuote of ['missing', 'stale'] as const) {
    test(`${previousQuote} quote recovery preserves completed standardization without emitting restoration events`, async () => {
      const s = await shop();
      const input = listing('quote-recovery');
      await refresh(s.id, [input]);
      const original = await publish(s.id, input.goods_no);
      const tags = await new ProductsRepository(database).listTags(original.id);
      const members = await database.selectFrom('standard_product_members').selectAll().where('product_id', '=', original.id).execute();
      await database.updateTable('standardization_outbox').set({ status: 'succeeded' }).where('product_id', '=', original.id).execute();
      const outbox = await database.selectFrom('standardization_outbox').selectAll().where('product_id', '=', original.id).execute();
      if (previousQuote === 'missing') await database.deleteFrom('offers').where('product_id', '=', original.id).execute();
      else await database.updateTable('offers').set({ is_stale: true }).where('product_id', '=', original.id).execute();

      await refresh(s.id, [input]);

      assert.deepEqual((await database.selectFrom('product_change_events').select('event_type')
        .where('product_id', '=', original.id).orderBy('id').execute()).map(event => event.event_type), ['created']);
      assert.deepEqual(await database.selectFrom('standardization_outbox').selectAll().where('product_id', '=', original.id).execute(), outbox);
      const current = (await new ProductsRepository(database).findById(original.id))!;
      assert.equal(current.content_version, original.content_version);
      assert.equal(current.standardization_revision, original.standardization_revision);
      assert.deepEqual(await new ProductsRepository(database).listTags(original.id), tags);
      assert.deepEqual(await database.selectFrom('standard_product_members').selectAll().where('product_id', '=', original.id).execute(), members);
      assert.deepEqual(await database.selectFrom('offers').select(['stock_available', 'is_stale'])
        .where('product_id', '=', original.id).executeTakeFirstOrThrow(), { stock_available: true, is_stale: false });
    });
  }
  beforeEach(async () => {
    // Names such as ChatGPT Plus repeat across fixtures. Deletion is now global
    // by name, so each independent scenario needs its own product history.
    await sql`truncate shops, standard_products, ai_jobs, product_standardization_decisions restart identity cascade`.execute(database);
  });

  test('four sold-out leaders leave cached rankings, minimum prices, counts and facets before restocking', async () => {
    const name = `Stock ranking ${++sequence}`;
    const standard = await database.insertInto('standard_products').values({ name, platform: 'openai', verification_state: 'verified' }).returning('id').executeTakeFirstOrThrow();
    const refreshes: { shopId: bigint; refresh: (stock: number) => Promise<ReturnType<typeof createCrawlerHandler>> }[] = [];
    const productIds: string[] = [];
    const prices = [1, 1.4, 3.19, 3.19, 5, 6];
    for (const [index, price] of prices.entries()) {
      const s = await database.insertInto('shops').values({ platform: 'liandong', name: `${name}-${index}`, url: `https://wzyp.cn/shop/ranking-${sequence}-${index}`, enabled: true }).returning('id').executeTakeFirstOrThrow();
      const refresh = async (stock: number) => {
        const handler = createCrawlerHandler(database, new ProductsRepository(database), {
          fetchFactory: () => async (url, options) => new Response(JSON.stringify(String(url).endsWith('/getUserChannel')
            ? { code: 1, data: [{ id: 11, show_name: '支付宝', status: 1, custom_status: 1 }] }
            : String(url).endsWith('/getGoodsPrice') ? { code: 1, data: { total_amount: String(price) } }
              : { code: 1, data: { list: JSON.parse(options.body).current > 1 ? [] : [{ goods_key: 'stock', name, price, link: `https://wzyp.cn/item/ranking-${index}`, extend: { stock_count: stock } }] } })),
        });
        await handler(await claim(s.id));
        return handler;
      };
      refreshes.push({ shopId: s.id, refresh });
      await refresh(5);
      const product = await database.selectFrom('products').select('id').where('shop_id', '=', s.id).executeTakeFirstOrThrow();
      productIds.push(String(product.id));
      await database.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id, publication_state: 'published' }).execute();
      await database.insertInto('product_tags').values(tagRows({ product_id: product.id, name: 'region', value: index < 4 ? 'us' : 'ph' })).execute();
      const handler = await refresh(5);
      await runSupplement(handler, (await queueSupplement(s.id)).id);
    }
    await publishChanges();
    const values = new Map<string, unknown>();
    const service = new CatalogService(new CatalogRepository(database), createCache({ stores: [new Keyv({ store: values })], ttl: 30_000 }));
    const query = { search: name, tags: [], limit: 100 };
    const initial = await service.getCatalog(query);
    assert.deepEqual(initial.items[0]?.offers.slice(0, 4).map(offer => offer.productId), productIds.slice(0, 4));
    assert.equal(initial.items[0]?.minPrice, '1.00');

    for (const { refresh } of refreshes.slice(0, 4)) await refresh(0);
    await publishChanges();
    values.clear();
    const available = await service.getCatalog(query);
    assert.deepEqual(available.items[0]?.offers.map(offer => offer.productId), productIds.slice(4));
    assert.equal(available.items[0]?.minPrice, '5.00');
    assert.equal(available.items[0]?.shopCount, 2);
    assert.equal(available.items[0]?.productCount, 2);
    assert.deepEqual((await service.getFacets(query)).tagFacets.filter(tag => tag.name === 'region').map(({ name, value }) => ({ name, value })), [{ name: 'region', value: 'ph' }]);

    const restocking = refreshes[1]!;
    const handler = await restocking.refresh(2);
    await runSupplement(handler, (await queueSupplement(restocking.shopId)).id);
    await publishChanges();
    values.clear();
    const restocked = await service.getCatalog(query);
    assert.deepEqual(restocked.items[0]?.offers.map(offer => offer.productId), [productIds[1], ...productIds.slice(4)]);
    assert.equal(restocked.items[0]?.minPrice, '1.40');
    assert.equal(restocked.items[0]?.shopCount, 3);
  });

  test('image changes refresh display metadata without invalidating identity or scheduling AI', async () => {
    const s = await shop();
    await refresh(s.id, [{ ...listing('image'), image: 'https://example.test/old.png' }]);
    const original = await publish(s.id, 'image');
    await refresh(s.id, [{ ...listing('image'), image: 'https://example.test/new.png' }]);
    const updated = await database.selectFrom('products').selectAll().where('id', '=', original.id).executeTakeFirstOrThrow();
    assert.equal(updated.image_url, 'https://example.test/new.png');
    assert.equal(updated.standardization_revision, original.standardization_revision);
    assert.equal((await database.selectFrom('standardization_outbox').select('id').where('product_id', '=', original.id).execute()).length, 1);
    assert.ok((await visibleProducts()).includes(String(original.id)));
  });

  test('crawler restores missing listings but keeps manually linked deletions deleted', async () => {
    const s = await shop(), other = await shop();
    await refresh(s.id, [listing('keep', 'Crawler restore candidate'), listing('linked', 'Intentional linked deletion')]);
    await refresh(other.id, [listing('peer', 'Peer placeholder')]);
    const keep = await publish(s.id, 'keep');
    const linked = await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).where('external_id', '=', 'linked').executeTakeFirstOrThrow();
    const peer = await database.selectFrom('products').selectAll().where('shop_id', '=', other.id).where('external_id', '=', 'peer').executeTakeFirstOrThrow();
    await database.updateTable('products').set({ name: linked.name, normalized_key: linked.normalized_key }).where('id', '=', peer.id).execute();
    await new ProductsRepository(database).softDelete(linked.id);
    await refresh(s.id, []);
    assert.ok((await database.selectFrom('products').select('deleted_at').where('id', '=', keep.id).executeTakeFirstOrThrow()).deleted_at);
    await refresh(s.id, [listing('keep', 'Crawler restore candidate'), listing('linked', 'Intentional linked deletion')]);
    assert.equal((await database.selectFrom('products').select('deleted_at').where('id', '=', keep.id).executeTakeFirstOrThrow()).deleted_at, null);
    assert.ok((await database.selectFrom('products').select('deleted_at').where('id', '=', linked.id).executeTakeFirstOrThrow()).deleted_at);
    assert.ok((await database.selectFrom('products').select('deleted_at').where('id', '=', peer.id).executeTakeFirstOrThrow()).deleted_at);
    assert.ok((await visibleProducts()).includes(String(keep.id)));
    assert.equal((await visibleProducts()).includes(String(linked.id)), false);
  });

  for (const changed of [false, true]) {
    test(`sold-out crawler restoration ${changed ? 'queues changed fingerprints' : 'reuses unchanged identity and tags'}`, async () => {
      const s = await shop();
      const input = listing('restore-fingerprint', `ChatGPT Plus restore fingerprint ${changed}`);
      await refresh(s.id, [input]);
      const before = await publish(s.id, input.goods_no);
      const tags = await new ProductsRepository(database).listTags(before.id);
      const members = await database.selectFrom('standard_product_members').selectAll().where('product_id', '=', before.id).execute();
      await refresh(s.id, []);
      assert.equal(await new ProductsRepository(database).findById(before.id), undefined);
      await refresh(s.id, [{ ...input, spec: changed ? 'annual' : input.spec, stock_available_quantity: 0 }]);
      const restored = (await new ProductsRepository(database).findById(before.id))!;
      assert.equal(restored.content_version, before.content_version + (changed ? 1n : 0n));
      assert.equal(restored.standardization_revision, before.standardization_revision + (changed ? 1n : 0n));
      assert.equal(restored.content_fingerprint === before.content_fingerprint, !changed);
      assert.deepEqual(await new ProductsRepository(database).listTags(before.id), changed ? [] : tags);
      assert.deepEqual(await database.selectFrom('standard_product_members').selectAll().where('product_id', '=', before.id).execute(), changed ? [] : members);
      const events = await database.selectFrom('product_change_events').select(['event_type', 'fingerprint'])
        .where('product_id', '=', before.id).orderBy('id').execute();
      assert.deepEqual(events.map(event => event.event_type), changed ? ['created', 'evidence_changed'] : ['created', 'restored']);
      const pending = await database.selectFrom('standardization_outbox').select('fingerprint')
        .where('product_id', '=', before.id).where('status', '=', 'queued').execute();
      assert.deepEqual(pending, [{ fingerprint: restored.content_fingerprint }]);
      assert.equal((await database.selectFrom('offers').select('stock_available')
        .where('product_id', '=', before.id).executeTakeFirstOrThrow()).stock_available, false);
    });
  }

  for (const state of ['sold-out', 'missing', 'closed'] as const) {
    test(`${state} listings never retire or hide same-name products in another shop`, async () => {
      const firstShop = await shop(), peerShop = await shop();
      const name = `ChatGPT Plus 跨店库存 ${state}`;
      await refresh(firstShop.id, [listing('first', name)]);
      await refresh(peerShop.id, [listing('peer', name)]);
      const first = await publish(firstShop.id, 'first');
      const peer = await publish(peerShop.id, 'peer');
      if (state === 'missing') await refresh(firstShop.id, []);
      else if (state === 'sold-out') await refresh(firstShop.id, [{ ...listing('first', name), stock_available_quantity: 0 }]);
      else {
        const handler = createCrawlerHandler(database, new ProductsRepository(database), {
          fetchFactory: () => async () => new Response(JSON.stringify({ code: 0, msg: '商家已注销，有疑问请联系平台客服' })),
        });
        await assert.rejects(handler(await claim(firstShop.id)), /商家已注销/);
        assert.equal((await database.selectFrom('shops').select('enabled').where('id', '=', firstShop.id).executeTakeFirstOrThrow()).enabled, false);
      }
      const saved = await database.selectFrom('products').selectAll().where('id', '=', peer.id).executeTakeFirstOrThrow();
      assert.equal(saved.deleted_at, null);
      assert.equal(saved.standardization_revision, peer.standardization_revision);
      assert.ok((await visibleProducts()).includes(String(peer.id)));
      assert.equal((await visibleProducts()).includes(String(first.id)), false);
      await refresh(peerShop.id, [listing('peer', name)]);
      assert.ok((await visibleProducts()).includes(String(peer.id)), 'a later peer crawl must not inherit a crawler tombstone');
      if (state !== 'closed') {
        await refresh(firstShop.id, [listing('first', name)]);
        const restored = await database.selectFrom('products').select('deleted_at').where('id', '=', first.id).executeTakeFirstOrThrow();
        assert.equal(restored.deleted_at, null);
        assert.ok((await visibleProducts()).includes(String(first.id)));
        assert.ok((await visibleProducts()).includes(String(peer.id)));
      }
    });
  }

  test('successful empty snapshot soft-deletes all shop products and invalidates catalog cache', async () => {
    const s = await shop();
    await refresh(s.id, [listing('empty')]);
    const product = await publish(s.id, 'empty');
    const beforeVersion = await database.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow();
    await refresh(s.id, []);
    assert.equal((await visibleProducts()).includes(String(product.id)), false);
    assert.ok((await database.selectFrom('products').select('deleted_at').where('id', '=', product.id).executeTakeFirstOrThrow()).deleted_at);
    assert.ok((await database.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow()).version > beforeVersion.version);
  });

  test('failed or invalid snapshots preserve stored quotes and their public merchant entries', async () => {
    const s = await shop();
    await refresh(s.id, [listing('existing')]);
    const product = await publish(s.id, 'existing');
    const revision = product.standardization_revision;
    const beforeManifest = (await database.selectFrom('shops').select('rating_manifest').where('id', '=', s.id).executeTakeFirstOrThrow()).rating_manifest;
    await assert.rejects(refresh(s.id, [listing('existing', 'ChatGPT Pro'), listing('invalid', 'Invalid', -1)]));
    assert.deepEqual((await database.selectFrom('shops').select('rating_manifest').where('id', '=', s.id).executeTakeFirstOrThrow()).rating_manifest, beforeManifest);
    const current = await database.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(current.name, 'ChatGPT Plus');
    assert.equal(current.standardization_revision, revision);
    assert.equal(current.deleted_at, null);
    assert.equal((await visibleProducts()).includes(String(product.id)), true);
    assert.deepEqual(await database.selectFrom('offers').select(['price', 'is_stale']).where('product_id', '=', product.id).execute(), [{ price: '10.00', is_stale: false }]);
    assert.equal((await database.selectFrom('products').select('id').where('shop_id', '=', s.id).execute()).length, 1);
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('shop_id', '=', s.id).where('status', '=', 'running').execute();
    await refresh(s.id, [listing('existing')]);
    assert.ok((await visibleProducts()).includes(String(product.id)));
  });

  for (const failure of ['HTTP 520', 'incomplete snapshot']) {
    test(`liandong updates only validated pages on ${failure} and retires missing products only after recovery`, async () => {
      const store = await shop();
      await refresh(store.id, [listing('seen'), listing('existing'), listing('missing')]);
      const product = await publish(store.id, 'existing');
      await database.updateTable('shops').set({ platform: 'liandong', url: `https://wzyp.cn/shop/total-${store.id}` }).where('id', '=', store.id).execute();
      const health = () => database.selectFrom('shops').select(['last_success_at', 'last_error', 'fetch_backoff_level', 'enabled', 'rating_manifest'])
        .where('id', '=', store.id).executeTakeFirstOrThrow();
      const offers = () => database.selectFrom('offers').selectAll().where('product_id', '=', product.id).execute();
      const initial = await health(), beforeOffers = await offers();
      const item = (id: string) => ({ goods_key: id, link: `https://wzyp.cn/item/${id}`, name: 'ChatGPT Plus', price: 12, stock_num: 1, category: { name: 'Subscription' } });
      let recovered = false;
      const handler = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => async (url, options) => {
        if (!String(url).endsWith('/goodsList')) return Response.json({ code: 0 });
        const current = JSON.parse(String(options?.body)).current;
        if (current === 2 && !recovered && failure === 'HTTP 520') return new Response('', { status: 520 });
        return Response.json({ code: 1, data: { total: 2, list: current === 1 ? [item('seen')] : recovered ? [item('existing')] : [] } });
      } });
      const job = await claim(store.id);
      await assert.rejects(handler(job), new RegExp(failure));
      const seen = await database.selectFrom('products as p').innerJoin('offers as o', 'o.product_id', 'p.id')
        .select(['o.price', 'o.is_stale']).where('p.shop_id', '=', store.id).where('p.external_id', '=', 'seen').executeTakeFirstOrThrow();
      assert.deepEqual(seen, { price: '12.00', is_stale: false });
      assert.deepEqual(await offers(), beforeOffers);
      const preserved = await database.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
      assert.equal(preserved.deleted_at, null);
      assert.equal(preserved.standardization_revision, product.standardization_revision);
      assert.ok((await visibleProducts()).includes(String(product.id)));
      const partial = await health();
      assert.equal(partial.enabled, true);
      assert.deepEqual(partial.last_success_at, initial.last_success_at);
      assert.deepEqual(partial.rating_manifest, initial.rating_manifest);
      assert.match(partial.last_error!, new RegExp(failure));
      assert.equal(Number(partial.fetch_backoff_level), 1);
      const run = await database.selectFrom('fetch_runs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
      assert.equal(Number(run.item_count), 1);
      assert.equal(jsonObject(run.settlement_report).listStatus, 'partial');
      assert.equal(jsonObject(run.crawl_metrics).listFailed, 1);
      await new JobsRepository(database).fail('fetch_run', job.id, job.claimed_by, run.error!, { retry: false, claimToken: String(job.row.claim_token) });
      recovered = true;
      await handler(await claim(store.id));
      assert.equal((await health()).last_error, null);
      assert.equal((await database.selectFrom('products').select('source_category').where('id', '=', product.id).executeTakeFirstOrThrow()).source_category, 'Subscription');
      assert.equal((await offers())[0]!.price, '12.00');
      assert.ok((await database.selectFrom('products').select('deleted_at').where('shop_id', '=', store.id).where('external_id', '=', 'missing').executeTakeFirstOrThrow()).deleted_at);
    });
  }

  for (const message of ['店铺链接不存在', '商家已被关闭交易，有疑问请联系平台客服', '该商家已被封禁，有疑问请联系平台客服', '商家已注销，有疑问请联系平台客服']) {
    test(`explicitly unavailable shops stop scheduling: ${message}`, async () => {
      const s = await shop();
      await database.updateTable('shops').set({ platform: 'liandong', url: `https://wzyp.cn/shop/invalid-${s.id}` }).where('id', '=', s.id).execute();
      const shops = new ShopsRepository(database);
      const job = await claim(s.id);
      const handler = createCrawlerHandler(database, new ProductsRepository(database), { shops, fetchFactory: () => async () => new Response(JSON.stringify({ code: 0, msg: message })) });
      await assert.rejects(handler(job), /liandong goods API/);
      const row = await database.selectFrom('shops').selectAll().where('id', '=', s.id).executeTakeFirstOrThrow();
      assert.equal(row.enabled, false);
      assert.match(row.last_error ?? '', /liandong goods API/);
      await database.updateTable('shops').set({ next_fetch_at: new Date(0), scheduler_lease_until: null }).where('id', '=', s.id).execute();
      assert.equal((await shops.claimDueShops('regression-scheduler', 10000)).some(candidate => candidate.id === s.id), false);
      assert.equal(await shops.enqueueFetchRun(s.id, 'scheduler'), null);
      await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', job.id).execute();
    });
  }

  test('failed list retains the cached quote and changed-price recovery exposes a labeled estimate', async () => {
    const s = await shop();
    await refresh(s.id, [listing('cached-failure')]);
    const product = await publish(s.id, 'cached-failure');
    await database.updateTable('offers').set({ settlement_price: '10.00', settlement_kind: 'verified', settlement_quantity: 1, settlement_total_amount: '10.00', settlement_verified_at: new Date(), settlement_payment_method: 'alipay' }).where('product_id', '=', product.id).execute();
    const values = new Map<string, unknown>();
    const service = new CatalogService(new CatalogRepository(database), createCache({ stores: [new Keyv({ store: values })], ttl: 30_000 }));
    const query = { search: `standard-${sequence}`, limit: 100 };
    const initial = await service.getCatalog(query);
    assert.equal(initial.items.length, 1);
    assert.equal(initial.items[0]?.minPrice, '10.00');
    const job = await claim(s.id);
    const handler = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => async () => new Response('temporary', { status: 500 }) });
    await assert.rejects(handler(job), /HTTP 500/);
    const retained = await service.getCatalog(query);
    assert.deepEqual(retained, initial);
    assert.equal(retained.items[0]?.offers[0]?.priceStatus, 'verified');
    assert.equal((await database.selectFrom('shops').select('enabled').where('id', '=', s.id).executeTakeFirstOrThrow()).enabled, true);
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', job.id).execute();
    await refresh(s.id, [listing('cached-failure', 'ChatGPT Plus', 12)]);
    await publishChanges();
    values.clear();
    const recovered = await service.getCatalog(query);
    assert.equal(recovered.items[0]?.offers[0]?.productId, String(product.id));
    assert.equal(recovered.items[0]?.offers[0]?.price, '12.72');
    assert.equal(recovered.items[0]?.offers[0]?.listedPrice, '12.00');
    assert.equal(recovered.items[0]?.offers[0]?.priceStatus, 'estimated');
    assert.match(recovered.items[0]?.offers[0]?.paymentMethod!, /预估/);
  });

  test('queued runs for disabled shops never contact the upstream', async () => {
    const s = await shop();
    const job = await claim(s.id);
    await database.updateTable('shops').set({ enabled: false }).where('id', '=', s.id).execute();
    let requests = 0;
    const handler = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => async () => { requests += 1; return new Response(JSON.stringify({ code: 1, data: { list: [] } })); } });
    await assert.rejects(handler(job), /shop is unavailable/);
    assert.equal(requests, 0);
    const attempt = await database.selectFrom('fetch_runs').select('crawl_metrics').where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.equal((attempt.crawl_metrics as any)?.attempts, 1);
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', job.id).execute();
  });

  for (const obsolete of ['newer-success', 'changed-source', 'expired-lease', 'reclaimed']) {
    test(`obsolete upstream failures cannot disable shops or hide current quotes: ${obsolete}`, async () => {
      const s = await shop();
      await refresh(s.id, [listing('healthy')]);
      const product = await publish(s.id, 'healthy');
      const old = await claim(s.id);
      const handler = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => async () => {
        if (obsolete === 'newer-success') await refresh(s.id, [listing('healthy', 'ChatGPT Plus', 25)], await legacyConcurrentClaim(s.id));
        if (obsolete === 'changed-source') await database.updateTable('shops').set({ url: `https://www.16688.store/shop/changed-${s.id}` }).where('id', '=', s.id).execute();
        if (obsolete === 'expired-lease') await database.updateTable('fetch_runs').set({ lease_until: new Date(0) }).where('id', '=', old.id).execute();
        if (obsolete === 'reclaimed') await database.updateTable('fetch_runs').set({ claim_token: 'replacement', attempts: old.attempts + 1n }).where('id', '=', old.id).execute();
        return new Response(JSON.stringify({ code: 0, msg: '店铺链接不存在' }));
      } });
      await assert.rejects(handler(old), /店铺链接不存在/);
      const row = await database.selectFrom('shops').select(['enabled', 'last_error', 'fetch_backoff_level']).where('id', '=', s.id).executeTakeFirstOrThrow();
      assert.deepEqual(row, { enabled: true, last_error: null, fetch_backoff_level: 0 });
      assert.ok((await visibleProducts()).includes(String(product.id)));
      await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', old.id).execute();
    });
  }

  test('an older success cannot clear a newer failed fetch before its runtime transition', async () => {
    const s = await shop();
    await refresh(s.id, [listing('newer-failure')]);
    const product = await publish(s.id, 'newer-failure');
    const older = await claim(s.id);
    const newer = await legacyConcurrentClaim(s.id);
    const handler = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => async () => new Response('temporary failure', { status: 500 }) });
    await assert.rejects(handler(newer), /HTTP 500/);
    await assert.rejects(refresh(s.id, [listing('newer-failure', 'ChatGPT Plus', 25)], older), /superseded/);
    assert.match((await database.selectFrom('shops').select('last_error').where('id', '=', s.id).executeTakeFirstOrThrow()).last_error ?? '', /HTTP 500/);
    assert.equal((await visibleProducts()).includes(String(product.id)), true);
    assert.equal(Number((await database.selectFrom('offers').select('price').where('product_id', '=', product.id).executeTakeFirstOrThrow()).price), 10);
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('shop_id', '=', s.id).where('status', '=', 'running').execute();
  });

  test('failure persistence rolls back shop health and cache version if the lease expires before commit', async () => {
    const s = await shop();
    const job = await claim(s.id);
    const version = await new CatalogVersionRepository(database).current();
    class ExpiringFailureRepository extends ShopsRepository {
      override async markFetchFailed(...args: Parameters<ShopsRepository['markFetchFailed']>) {
        await super.markFetchFailed(...args);
        await args[4]!.updateTable('fetch_runs').set({ lease_until: new Date(0) }).where('id', '=', job.id).execute();
      }
    }
    const handler = createCrawlerHandler(database, new ProductsRepository(database), { shops: new ExpiringFailureRepository(database), fetchFactory: () => async () => new Response(JSON.stringify({ code: 0, msg: '店铺链接不存在' })) });
    await assert.rejects(handler(job), /店铺链接不存在/);
    const row = await database.selectFrom('shops').select(['enabled', 'last_error', 'fetch_backoff_level']).where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.deepEqual(row, { enabled: true, last_error: null, fetch_backoff_level: 0 });
    assert.equal(await new CatalogVersionRepository(database).current(), version);
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', job.id).execute();
  });


  test('reclaimed crawler responses cannot expire or overwrite quotes', async () => {
    const s = await shop();
    await refresh(s.id, [listing('current')]);
    const product = await publish(s.id, 'current');
    const old = await claim(s.id);
    await database.updateTable('fetch_runs').set({ claim_token: 'new-claim', attempts: old.attempts + 1n, claimed_by: 'replacement' }).where('id', '=', old.id).execute();
    await assert.rejects(refresh(s.id, [listing('current', 'ChatGPT Pro', 20)], old), /lease|claim|expired/i);
    assert.equal((await database.selectFrom('products').select('name').where('id', '=', product.id).executeTakeFirstOrThrow()).name, 'ChatGPT Plus');
    assert.ok((await visibleProducts()).includes(String(product.id)));
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', old.id).execute();
  });

  test('a response from a changed shop URL cannot replace the current snapshot', async () => {
    const s = await shop();
    await refresh(s.id, [listing('url')]);
    const product = await publish(s.id, 'url');
    const job = await claim(s.id);
    globalThis.fetch = async () => {
      await database.updateTable('shops').set({ url: `https://www.16688.store/shop/replaced-${s.id}` }).where('id', '=', s.id).execute();
      return new Response(JSON.stringify({ code: 1, data: { list: [] } }));
    };
    try {
      await assert.rejects(createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => globalThis.fetch })(job), /shop.*changed/i);
      assert.ok((await visibleProducts()).includes(String(product.id)));
    } finally {
      globalThis.fetch = originalFetch;
      await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', job.id).execute();
    }
  });

  test('an older completed response cannot supersede a newer successful snapshot', async () => {
    const s = await shop();
    await refresh(s.id, [listing('order')]);
    const product = await publish(s.id, 'order');
    const old = await claim(s.id);
    const newer = await legacyConcurrentClaim(s.id);
    await refresh(s.id, [listing('order', 'ChatGPT Plus', 25)], newer);
    await assert.rejects(refresh(s.id, [], old), /superseded/i);
    assert.equal(Number((await database.selectFrom('offers').select('price').where('product_id', '=', product.id).executeTakeFirstOrThrow()).price), 25);
    assert.ok((await visibleProducts()).includes(String(product.id)));
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', old.id).execute();
  });

  test('cancellation during the transaction rolls back products, events and quotes', async () => {
    const s = await shop();
    await refresh(s.id, [listing('cancel')]);
    const product = await publish(s.id, 'cancel');
    const job = await claim(s.id), controller = new AbortController();
    class CancellingProducts extends ProductsRepository {
      override async upsertFetchedProducts(...args: Parameters<ProductsRepository['upsertFetchedProducts']>) {
        const changes = await super.upsertFetchedProducts(...args);
        controller.abort(new Error('cancelled before commit'));
        return changes;
      }
    }
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 1, data: { list: [listing('cancel', 'ChatGPT Pro', 30)] } }));
    try {
      await assert.rejects(createCrawlerHandler(database, new CancellingProducts(database), { fetchFactory: () => globalThis.fetch })(job, controller.signal), /cancelled/);
      assert.equal((await database.selectFrom('products').select('name').where('id', '=', product.id).executeTakeFirstOrThrow()).name, 'ChatGPT Plus');
      assert.ok((await visibleProducts()).includes(String(product.id)));
      assert.equal((await database.selectFrom('product_change_events').select('id').where('product_id', '=', product.id).execute()).length, 1);
    } finally {
      globalThis.fetch = originalFetch;
      await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', job.id).execute();
    }
  });

  test('cancellation while completing the fetch run rolls back the entire snapshot', async () => {
    const s = await shop();
    await refresh(s.id, [listing('cancel-completion'), listing('delist-on-cancel')]);
    const product = await publish(s.id, 'cancel-completion');
    const missing = await publish(s.id, 'delist-on-cancel');
    const beforeShop = await database.selectFrom('shops').select(['rating_manifest', 'shop_rating']).where('id', '=', s.id).executeTakeFirstOrThrow();
    const job = await claim(s.id), controller = new AbortController();
    const supplement = await queueSupplement(s.id);
    const beforeOffers = await database.selectFrom('offers').selectAll().where('product_id', 'in', [product.id, missing.id]).orderBy('id').execute();
    const completionQueries = new Set<QueryId>();
    const cancellingDatabase = database.withPlugin({
      transformQuery({ node, queryId }) {
        if (node.kind === 'UpdateQueryNode' && node.table && TableNode.is(node.table)
          && node.table.table.identifier.name === 'fetch_runs'
          && node.updates?.some(update => ColumnNode.is(update.column) && update.column.column.name === 'status'
            && ValueNode.is(update.value) && update.value.value === 'succeeded')) completionQueries.add(queryId);
        return node;
      },
      async transformResult({ queryId, result }) {
        if (completionQueries.delete(queryId)) controller.abort(new Error('cancelled during completion'));
        return result;
      },
    });
    let metadataRequests = 0;
    globalThis.fetch = async input => {
      if (String(input).includes('/shop/detail')) {
        metadataRequests++;
        return Response.json({ code: 1, data: { merchant: { deposit_money: '100.00', sales_count_text: '1000人付款' } } });
      }
      return Response.json({ code: 1, data: { list: [listing('cancel-completion', 'ChatGPT Pro', 30)] } });
    };
    try {
      await assert.rejects(createCrawlerHandler(cancellingDatabase, new ProductsRepository(database), { fetchFactory: () => globalThis.fetch })(job, controller.signal), /cancelled during completion/);
      assert.equal(metadataRequests, 1);
      assert.deepEqual(await database.selectFrom('shops').select(['rating_manifest', 'shop_rating']).where('id', '=', s.id).executeTakeFirstOrThrow(), beforeShop);
      const current = await database.selectFrom('products').selectAll().where('id', '=', product.id).executeTakeFirstOrThrow();
      assert.equal(current.name, 'ChatGPT Plus');
      assert.equal(current.standardization_revision, product.standardization_revision);
      assert.equal((await database.selectFrom('products').select('deleted_at').where('id', '=', missing.id).executeTakeFirstOrThrow()).deleted_at, null);
      assert.ok((await visibleProducts()).includes(String(missing.id)));
      assert.equal(Number((await database.selectFrom('offers').select('price').where('product_id', '=', product.id).executeTakeFirstOrThrow()).price), 10);
      assert.ok((await visibleProducts()).includes(String(product.id)));
      assert.equal((await database.selectFrom('product_change_events').select('id').where('product_id', '=', product.id).execute()).length, 1);
      assert.equal((await database.selectFrom('standardization_outbox').select('id').where('product_id', '=', product.id).execute()).length, 1);
      assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', job.id).executeTakeFirstOrThrow()).status, 'running');
      assert.deepEqual(await database.selectFrom('offers').selectAll().where('product_id', 'in', [product.id, missing.id]).orderBy('id').execute(), beforeOffers);
      assert.deepEqual(await database.selectFrom('fetch_runs').selectAll().where('id', '=', supplement.id).executeTakeFirstOrThrow(), supplement,
        'rollback must restore the previous settlement baseline as well as offers');
    } finally {
      globalThis.fetch = originalFetch;
      await database.updateTable('fetch_runs').set({ status: 'failed' }).where('id', '=', job.id).execute();
    }
  });

  test('crawler updates remain compatible with AI input foreign key locks', async () => {
    const s = await shop();
    await refresh(s.id, [listing('foreign-key')]);
    const product = await publish(s.id, 'foreign-key');
    let unlock!: () => void, locked!: () => void;
    const release = new Promise<void>(resolve => { unlock = resolve; });
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    const snapshot = database.transaction().execute(async tx => {
      await tx.selectFrom('products').select('id').where('id', '=', product.id).forKeyShare().execute();
      locked();
      await release;
    });
    await acquired;
    const crawl = refresh(s.id, [listing('foreign-key', 'ChatGPT Pro')]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([crawl, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('crawler blocked on AI input foreign key lock')), 3000); })]);
    } finally {
      clearTimeout(timer);
      unlock();
      await snapshot;
      await crawl;
    }
    assert.equal((await database.selectFrom('products').select('name').where('id', '=', product.id).executeTakeFirstOrThrow()).name, 'ChatGPT Pro');
  });

  test('concurrent crawler and API first imports share one product and one creation event', async () => {
    const s = await shop();
    const source = await database.selectFrom('shops').select('url').where('id', '=', s.id).executeTakeFirstOrThrow();
    const repository = new ProductsRepository(database);
    await Promise.all([
      refresh(s.id, [listing('first-import')]),
      repository.upsertBatch([{ shopId: s.id, externalId: 'first-import', name: 'ChatGPT Plus', spec: 'monthly', normalizedKey: 'chatgpt plus', url: source.url }]),
    ]);
    const products = await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).where('external_id', '=', 'first-import').execute();
    assert.equal(products.length, 1);
    assert.equal(products[0]!.content_version, 1n);
    const events = await database.selectFrom('product_change_events').select(['event_type', 'fingerprint'])
      .where('product_id', '=', products[0]!.id).orderBy('id').execute();
    assert.equal(events.filter(event => event.event_type === 'created').length, 1);
    assert.equal(events.length, 1);
    assert.ok(events.every(event => event.fingerprint === products[0]!.content_fingerprint));
    assert.equal((await database.selectFrom('standardization_outbox').select('id').where('product_id', '=', products[0]!.id).execute()).length, 1);
    assert.equal((await database.selectFrom('offers').select('is_stale').where('product_id', '=', products[0]!.id).executeTakeFirstOrThrow()).is_stale, false);
  });

  test('one crawl creates one normalization job even when more than 32 products change', async () => {
    const previousModel = process.env.AI_MODEL;
    process.env.AI_MODEL = 'integration-mock';
    await database.updateTable('standardization_outbox').set({ status: 'succeeded' }).where('status', 'in', ['queued', 'running']).execute();
    try {
      const firstShop = await shop();
      const firstRun = await claim(firstShop.id);
      await refresh(firstShop.id, Array.from({ length: 97 }, (_, index) => listing(`batch-${index}`, `Product ${index}`)), firstRun);
      const secondShop = await shop();
      const secondRun = await claim(secondShop.id);
      await refresh(secondShop.id, [listing('separate-crawl')], secondRun);
      const repository = new StandardizationRepository(database, new AiRepository(database));
      const claimed = await repository.claimOutbox('batch-worker');
      assert.equal(claimed.length, 97, 'one complete crawl must remain one user-visible job before AI batching');
      const concurrent = await repository.claimOutbox('other-worker');
      assert.equal(concurrent.length, 1, 'another worker must claim the other crawl, not split the first');
      assert.ok(!concurrent.some(row => claimed.some(first => first.id === row.id)));
      const created = await repository.createIncrementalJob({ outbox: claimed, workerId: 'batch-worker', priority: 50 });
      assert.ok(created);
      const job = await database.selectFrom('ai_jobs').selectAll().where('id', '=', created.id).executeTakeFirstOrThrow();
      assert.equal(job.total, 97n);
      assert.equal(job.scope_shop_id, firstShop.id);
      assert.equal(job.source_fetch_run_id, firstRun.id);
      assert.ok((await database.selectFrom('ai_job_batches').select('id').where('job_id', '=', created.id).execute()).length > 1);
      const other = await repository.createIncrementalJob({ outbox: concurrent, workerId: 'other-worker', priority: 50 });
      assert.ok(other && other.id !== created.id);
      assert.deepEqual(await repository.claimOutbox('third-worker'), []);
    } finally {
      if (previousModel === undefined) delete process.env.AI_MODEL; else process.env.AI_MODEL = previousModel;
    }
  });

  test('a partially leased or delayed crawl cannot block another shop or be split between workers', async () => {
    for (const blocked of ['leased', 'delayed']) {
      await database.updateTable('standardization_outbox').set({ status: 'succeeded' }).where('status', 'in', ['queued', 'running']).execute();
      const first = await shop();
      await refresh(first.id, [listing('a'), listing('b'), listing('c')]);
      const second = await shop();
      await refresh(second.id, [listing('other')]);
      const firstRow = await database.selectFrom('standardization_outbox as o').innerJoin('products as p', 'p.id', 'o.product_id')
        .select('o.id').where('p.shop_id', '=', first.id).orderBy('o.id').executeTakeFirstOrThrow();
      await database.updateTable('standardization_outbox').set(blocked === 'leased'
        ? { status: 'running', claimed_by: 'old-worker', lease_until: new Date(Date.now() + 60000) }
        : { available_at: new Date(Date.now() + 60000) }).where('id', '=', firstRow.id).execute();
      const repository = new StandardizationRepository(database, new AiRepository(database));
      const other = await repository.claimOutbox('new-worker');
      assert.equal(other.length, 1, blocked + ': an incomplete group must not starve another shop');
      await database.updateTable('standardization_outbox').set({ available_at: new Date(0), lease_until: new Date(0) }).where('id', '=', firstRow.id).execute();
      const claims = await Promise.all([repository.claimOutbox('concurrent-a'), repository.claimOutbox('concurrent-b')]);
      assert.deepEqual(claims.map(rows => rows.length).sort(), [0, 3]);
    }
  });

  test('crawler content versions remain traceable through outbox events and terminal executions', async () => {
    const previousModel = process.env.AI_MODEL;
    process.env.AI_MODEL = 'integration-mock';
    await database.updateTable('standardization_outbox').set({ status: 'succeeded' }).where('status', 'in', ['queued', 'running']).execute();
    const standardization = new StandardizationRepository(database, new AiRepository(database));
    const consume = async (owner: string) => {
      const rows = await standardization.claimOutbox(owner);
      assert.ok(rows.length > 0);
      return standardization.createIncrementalJob({ outbox: rows, workerId: owner, priority: 50 });
    };
    try {
      const s = await shop();
      await refresh(s.id, [listing('trace')]);
      const product = await database.selectFrom('products').selectAll().where('shop_id', '=', s.id).where('external_id', '=', 'trace').executeTakeFirstOrThrow();
      const firstEvent = await database.selectFrom('product_change_events').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
      const firstJob = await consume('trace-v1');
      assert.ok(firstJob);
      assert.deepEqual(await database.selectFrom('ai_standardization_executions')
        .select(['product_id', 'content_version', 'fingerprint', 'event_id', 'status']).where('job_id', '=', firstJob.id).executeTakeFirstOrThrow(), {
        product_id: product.id, content_version: 1n, fingerprint: firstEvent.fingerprint, event_id: firstEvent.id, status: 'registered',
      });

      await refresh(s.id, [listing('trace', 'ChatGPT Plus', 20)]);
      assert.equal((await database.selectFrom('product_change_events').select('id').where('product_id', '=', product.id).execute()).length, 1);

      await refresh(s.id, [listing('trace', 'ChatGPT Pro', 20)]);
      const secondEvent = await database.selectFrom('product_change_events').selectAll().where('product_id', '=', product.id).where('content_version', '=', 2n).executeTakeFirstOrThrow();
      const secondJob = await consume('trace-v2');
      assert.ok(secondJob);
      const executions = await database.selectFrom('ai_standardization_executions')
        .select(['content_version', 'fingerprint', 'event_id', 'status']).where('product_id', '=', product.id).orderBy('content_version').execute();
      assert.deepEqual(executions, [
        { content_version: 1n, fingerprint: firstEvent.fingerprint, event_id: firstEvent.id, status: 'superseded' },
        { content_version: 2n, fingerprint: secondEvent.fingerprint, event_id: secondEvent.id, status: 'registered' },
      ]);
      await new AiRepository(database).cancelJob(secondJob.id);
      assert.equal((await database.selectFrom('ai_standardization_executions').select('status')
        .where('job_id', '=', secondJob.id).executeTakeFirstOrThrow()).status, 'cancelled');

      await refresh(s.id, []);
      assert.equal((await database.selectFrom('product_change_events').select('id').where('product_id', '=', product.id).execute()).length, 2);
      assert.equal((await database.selectFrom('ai_standardization_executions').select('id').where('product_id', '=', product.id).execute()).length, 2);

      const nonSaleShop = await shop();
      await refresh(nonSaleShop.id, [{ ...listing('not-for-sale'), stock_available_quantity: 0 }]);
      const nonSale = await database.selectFrom('products').select('id').where('shop_id', '=', nonSaleShop.id).executeTakeFirstOrThrow();
      const nonSaleJob = await consume('trace-non-sale');
      assert.ok(nonSaleJob);
      assert.equal((await database.selectFrom('standardization_outbox').select('status')
        .where('product_id', '=', nonSale.id).executeTakeFirstOrThrow()).status, 'succeeded');
      assert.deepEqual(await database.selectFrom('ai_standardization_executions').select(['job_id', 'status'])
        .where('product_id', '=', nonSale.id).execute(), [{ job_id: nonSaleJob.id, status: 'registered' }]);
    } finally {
      if (previousModel === undefined) delete process.env.AI_MODEL;
      else process.env.AI_MODEL = previousModel;
    }
  });


  for (const { label, bounds, delays } of [
    { label: 'default one-hour target', bounds: {}, delays: [3_240_000, 3_600_000, 3_960_000] },
    { label: 'configured 45-minute target', bounds: { targetIntervalMs: 2_700_000 }, delays: [2_430_000, 2_700_000, 2_970_000] },
    { label: 'one-second floor', bounds: { targetIntervalMs: 1_000 }, delays: [1_000, 1_050, 1_100] },
  ]) test('successful crawl redraws an interval with ' + label + ' bounds', async (context) => {
    const s = await shop();
    const shops = new ShopsRepository(database);
    await database.updateTable('shops').set({ fetch_backoff_level: 2 }).where('id', '=', s.id).execute();
    const random = context.mock.method(Math, 'random', () => 0);
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      shops,
      ...bounds,
      fetchFactory: () => async () => new Response(JSON.stringify({ code: 1, data: { list: [listing('schedule')] } })),
    });
    for (const [index, sample] of [0, 0.5, 1 - Number.EPSILON].entries()) {
      const expectedDelayMs = delays[index]!;
      random.mock.mockImplementation(() => sample);
      const job = await claim(s.id);
      await handler(job, new AbortController().signal);
      const completedAt = Date.now();
      const row = await database.selectFrom('shops').select(['next_fetch_at', 'last_success_at', 'fetch_backoff_level', 'last_error']).where('id', '=', s.id).executeTakeFirstOrThrow();
      assert.ok(row.last_success_at);
      assert.ok(row.next_fetch_at.getTime() >= row.last_success_at.getTime() + expectedDelayMs);
      assert.ok(row.next_fetch_at.getTime() <= completedAt + expectedDelayMs);
      assert.equal(row.fetch_backoff_level, 0);
      assert.equal(row.last_error, null);
    }
  });

  test('failing crawl records backoff and last_error', async () => {
    const s = await shop();
    const shops = new ShopsRepository(database);
    const previous = globalThis.fetch;
    globalThis.fetch = async () => new Response('oops', { status: 500 });
    try {
      await assert.rejects(createCrawlerHandler(database, new ProductsRepository(database), { shops, fetchFactory: () => globalThis.fetch })(await claim(s.id), new AbortController().signal), /HTTP 500/);
    } finally { globalThis.fetch = previous; }
    const row = await database.selectFrom('shops').select(['next_fetch_at', 'fetch_backoff_level', 'last_error']).where('id', '=', s.id).executeTakeFirstOrThrow();
    assert.ok(row.next_fetch_at.getTime() - Date.now() >= 29_000, 'expected >= 30s backoff');
    assert.equal(row.fetch_backoff_level, 1);
    assert.match(row.last_error ?? '', /16688 goods API HTTP 500/);
    await database.updateTable('fetch_runs').set({ status: 'failed' }).where('shop_id', '=', s.id).where('status', '=', 'running').execute();
  });
});
