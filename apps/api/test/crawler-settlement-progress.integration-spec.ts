import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import type { DatabaseSchema } from '../src/database/types.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { createCrawlerHandler } from '../src/workers/crawler.worker.js';
import { enqueueDueSettlements } from '../src/crawler/settlement-scheduler.js';

describe('independent settlement evidence and progress', () => {
  let db: Kysely<DatabaseSchema>, admin: Pool;
  const schema = `settlement_progress_${randomUUID().replaceAll('-', '')}`;

  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    process.env.PG_SCHEMA = schema;
    db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path="${schema}",public`, max: 3,
    }) }) });
    await migrateToLatest(db);
  });
  beforeEach(async () => { await sql`truncate shops, standard_products restart identity cascade`.execute(db); });
  after(async () => {
    await db?.destroy();
    await admin?.query(`drop schema if exists "${schema}" cascade`);
    await admin?.end();
    delete process.env.PG_SCHEMA;
  });

  async function listAndPublish(protocol: string, url: string, fetchImpl: typeof fetch) {
    const shop = await db.insertInto('shops').values({
      protocol, url, platform: 'test', name: 'Settlement regression',
    }).returningAll().executeTakeFirstOrThrow();
    const repository = new JobsRepository(db);
    const handler = createCrawlerHandler(db, new ProductsRepository(db), {
      fetchFactory: () => fetchImpl,
      publicFetchFactory: async () => ({
        fetch: fetchImpl, close: async () => {},
        dial: async () => { throw new Error('Unexpected network dial'); },
      }),
    });
    await db.insertInto('fetch_runs').values({
      shop_id: shop.id, task_type: 'list', status: 'queued', started_at: new Date(),
    }).execute();
    await handler((await repository.claimNext('fetch_run', 'progress-list', 120_000))!);
    const standard = await db.insertInto('standard_products').values({
      name: 'Review product', platform: 'openai', verification_state: 'verified',
    }).returning('id').executeTakeFirstOrThrow();
    const products = await db.selectFrom('products').selectAll().where('shop_id', '=', shop.id).execute();
    await db.insertInto('standard_product_members').values(products.map(product => ({
      product_id: product.id, standard_product_id: standard.id, publication_state: 'published',
    }))).execute();
    return { products, repository, handler };
  }

  test('Xingbao verifies an unchanged product with no description after database persistence', async () => {
    const calls: string[] = [];
    const network: typeof fetch = async input => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === '/sitemap.xml') return new Response('<urlset><url><loc>https://xingbao-ai.shop/products/review</loc></url></urlset>');
      if (path === '/products/review') return new Response(`<html><script type="application/ld+json">${JSON.stringify({
        '@type': 'Product', name: 'Review product', sku: 'review',
        offers: { price: '10.00', priceCurrency: 'CNY', availability: 'https://schema.org/InStock' },
      })}</script></html>`);
      assert.equal(path, '/checkout/review');
      return new Response(`<html><form method="POST" action="">
        <input type="hidden" name="$ACTION_REF_1">
        <input type="hidden" name="$ACTION_1:0" value="{&quot;id&quot;:&quot;review&quot;,&quot;bound&quot;:&quot;$@1&quot;}">
        <input type="hidden" name="$ACTION_1:1" value="[&quot;review&quot;]">
        <input type="hidden" name="quantity" value="1">
        <input type="hidden" name="couponCode" value="">
        <button type="submit" name="paymentIntent" value="online:alipay"><small>&#165;10.20 &#183; &#21547;&#25163;&#32493;&#36153; &#165;0.20</small></button>
        </form></html>`);
    };
    const { products, repository, handler } = await listAndPublish('xingbao', 'https://xingbao-ai.shop/', network);
    assert.equal((products[0]!.source_data as Record<string, unknown>).evidence, '');
    assert.equal(await enqueueDueSettlements(db), 1);
    const job = (await repository.claimNext('fetch_run', 'progress-settlement', 120_000))!;
    calls.length = 0;
    await handler(job);
    const run = await db.selectFrom('fetch_runs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.equal(run.status, 'succeeded');
    assert.deepEqual(calls, ['/products/review', '/checkout/review']);
    const offer = await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow();
    assert.equal(offer.settlement_kind, 'verified');
    assert.equal(offer.settlement_total_amount, '10.20');
    assert.equal(offer.settlement_quantity, 1);
    assert.equal(await enqueueDueSettlements(db), 0);
  });

  function acgNetwork(count: number, currency = 'CNY') {
    const state = { clock: Date.now(), requestMs: 0, calls: [] as string[] };
    const json = (data: unknown) => Response.json({ code: 200, data });
    const network: typeof fetch = async input => {
      const url = new URL(String(input));
      state.calls.push(url.pathname + url.search);
      state.clock += state.requestMs;
      if (url.hostname === 'latest.currency-api.pages.dev') return Response.json({ cny: { usd: 0.125 } });
      if (url.pathname === '/') return new Response(`<html><script>setVar("CURRENCY",{"code":"${currency}"});</script></html>`);
      if (url.pathname === '/user/api/index/data') return json([]);
      if (url.pathname === '/user/api/index/commodity') return Response.json({
        code: 200, total: count, data: Array.from({ length: count }, (_, index) => ({
          id: 17 + index, name: `Product ${17 + index}`, status: 1,
        })),
      });
      if (url.pathname === '/user/api/index/commodityDetail') {
        const id = Number(url.searchParams.get('commodityId'));
        return json({ id, name: `Product ${id}`, description: '', status: 1, inventory_hidden: 0,
          minimum: 0, maximum: 0, only_user: 0, purchase_count: 0, draft_status: 0,
          config: [], delivery_way: 0 });
      }
      if (url.pathname === '/user/api/index/stock') return json({ stock: 170, stock_state: 4 });
      if (url.pathname === '/user/api/index/valuation') return json({ price: '5.00' });
      if (url.pathname === '/user/api/index/pay') return json([{
        id: 1, name: '\u652f\u4ed8\u5b9d', handle: 'Epay', cost: '0', cost_type: 0,
      }]);
      throw new Error(`Unexpected mock endpoint ${url.pathname}`);
    };
    return { state, network };
  }

  test('slow successful ACG quotes finish one product and defer the next instead of restarting forever', async context => {
    const { state, network } = acgNetwork(2);
    const { repository, handler } = await listAndPublish('acg-faka', 'https://douyiner.cn/', network);
    state.requestMs = 6_001;
    for (const item of [17, 18]) {
      assert.equal(await enqueueDueSettlements(db), 1);
      const job = (await repository.claimNext('fetch_run', 'progress-slice', 120_000))!;
      state.calls.length = 0;
      state.clock = Date.now();
      const started = state.clock;
      context.mock.method(Date, 'now', () => state.clock);
      try { await handler(job); } finally { context.mock.restoreAll(); }
      assert.ok(state.clock - started > 30_000, 'one multi-request product must be allowed to finish');
      const run = await db.selectFrom('fetch_runs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
      const report = run.settlement_report as { verified: number; failed: number; retryable: number; reasons: Record<string, number> };
      assert.equal(report.verified, 1, 'each successful slow slice must verify one product');
      assert.equal(report.failed, 0);
      assert.equal(report.retryable, 0);
      assert.equal(report.reasons.deferred ?? 0, item === 17 ? 1 : 0);
      assert.equal(run.status, 'succeeded');
      assert.equal(run.attempts, 1n);
      assert.ok(state.calls.includes(`/user/api/index/pay?itemId=${item}`));
      assert.ok(!state.calls.includes(`/user/api/index/commodityDetail?commodityId=${item === 17 ? 18 : 17}`));
    }
    const offers = await db.selectFrom('offers').selectAll().execute();
    assert.equal(offers.length, 2);
    assert.ok(offers.every(offer => offer.settlement_kind === 'verified' && offer.settlement_total_amount === '5.00'));
    assert.equal(await enqueueDueSettlements(db), 0);
  });

  test('ACG hard item time exhaustion terminates without retry or deferred requeue', async context => {
    const { state, network } = acgNetwork(1);
    const { repository, handler } = await listAndPublish('acg-faka', 'https://douyiner.cn/', network);
    assert.equal(await enqueueDueSettlements(db), 1);
    const job = (await repository.claimNext('fetch_run', 'hard-item-slice', 120_000))!;
    state.requestMs = 40_001;
    state.clock = Date.now();
    state.calls.length = 0;
    context.mock.method(Date, 'now', () => state.clock);
    try { await handler(job); } finally { context.mock.restoreAll(); }
    const run = await db.selectFrom('fetch_runs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
    const report = run.settlement_report as { verified: number; failed: number; retryable: number; reasons: Record<string, number> };
    assert.equal(run.status, 'failed');
    assert.equal(run.attempts, 1n);
    assert.equal(report.verified, 0);
    assert.equal(report.failed, 1);
    assert.equal(report.retryable, 0);
    assert.equal(report.reasons.verification_budget_exceeded, 1);
    assert.equal(report.reasons.deferred, undefined);
    assert.equal(state.calls.length, 5);
    assert.ok(!state.calls.includes('/user/api/index/pay?itemId=17'));
    const offer = await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow();
    assert.equal(offer.settlement_refresh_at, null);
    assert.equal(await enqueueDueSettlements(db), 0);
    assert.equal((await db.selectFrom('fetch_runs').select('id').where('status', 'in', ['queued', 'running']).execute()).length, 0);
  });

  test('queued USD ACG quotes persist one slow estimate per turn and stop scheduling after completion', async context => {
    const { state, network } = acgNetwork(2, 'USD');
    const { repository, handler } = await listAndPublish('acg-faka', 'https://douyiner.cn/', network);
    await db.updateTable('offers').set({ settlement_refresh_at: new Date() }).execute();
    state.requestMs = 10_001;
    for (const expectedDeferred of [1, 0]) {
      assert.equal(await enqueueDueSettlements(db), 1);
      const job = (await repository.claimNext('fetch_run', 'usd-progress', 120_000))!;
      state.clock = Date.now();
      context.mock.method(Date, 'now', () => state.clock);
      try { await handler(job); } finally { context.mock.restoreAll(); }
      const run = await db.selectFrom('fetch_runs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
      const report = run.settlement_report as { failed: number; retryable: number; reasons: Record<string, number> };
      assert.equal(run.status, 'succeeded');
      assert.equal(run.attempts, 1n);
      assert.equal(report.failed, 0);
      assert.equal(report.retryable, 0);
      assert.equal(report.reasons.deferred ?? 0, expectedDeferred);
    }
    const offers = await db.selectFrom('offers').selectAll().execute();
    assert.ok(offers.every(offer => offer.price === '40.00' && offer.settlement_total_amount === '42.40'
      && offer.settlement_kind === 'estimated' && offer.settlement_refresh_at === null));
    assert.equal(await enqueueDueSettlements(db), 0);
  });
});
