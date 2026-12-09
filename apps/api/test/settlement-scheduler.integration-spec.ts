import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { enqueueDueSettlements, refreshQueuedSettlements } from '../src/crawler/settlement-scheduler.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { createCrawlerHandler, createCrawlerWorker } from '../src/workers/crawler.worker.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { runSettlementRetry } from '../src/crawler/settlement-retry.js';
import { CrawlRunMetrics } from '../src/crawler/run-metrics.js';
import { platformForUrl } from '../src/platforms/index.js';

describe('independent settlement expiry scheduling', () => {
  let db: Kysely<DatabaseSchema>, admin: Pool, schema: string;
  const now = new Date(), ttlMs = 8_100_000;
  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
    schema = `settlement_schedule_${Date.now()}`;
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    process.env.PG_SCHEMA = schema;
    db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
      connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path="${schema}",public`, max: 4,
    }) }) });
    await migrateToLatest(db);
  });
  after(async () => {
    await db?.destroy();
    await admin?.query(`drop schema if exists "${schema}" cascade`);
    await admin?.end();
    delete process.env.PG_SCHEMA;
  });
  beforeEach(async () => { await sql`truncate shops, standard_products restart identity cascade`.execute(db); });

  async function runAttempt(handler: ReturnType<typeof createCrawlerHandler>) {
    const settled = Promise.withResolvers<void>();
    const jobs = Object.assign(new JobsRepository(db), { onSettled: () => settled.resolve() });
    const worker = createCrawlerWorker(jobs, { handler, transientRetryBaseMs: 1, transientRetryMaxMs: 1 });
    try {
      assert.equal(await worker.runOnce(), 1);
      await settled.promise;
    } finally { await worker.stop(); }
  }

  async function fixture(count = 1) {
    const shop = await db.insertInto('shops').values({ url: 'https://www.16688.store/shop/expiry',
      platform: '16688', name: 'Expiry', enabled: true, next_fetch_at: new Date(now.getTime() + 3_600_000) }).returningAll().executeTakeFirstOrThrow();
    const standard = await db.insertInto('standard_products').values({ name: 'Plus', platform: 'openai', verification_state: 'verified' }).returning('id').executeTakeFirstOrThrow();
    for (let i = 0; i < count; i++) {
      const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: String(i),
        name: 'Plus', normalized_key: `plus-${i}`, url: shop.url, image_url: null,
        source_name: 'Plus', source_description: '',
        content_fingerprint: productContentFingerprint({ name: 'Plus', description: '', spec: '' }),
      }).returning('id').executeTakeFirstOrThrow();
      await db.insertInto('standard_product_members').values({
        product_id: product.id, standard_product_id: standard.id, publication_state: 'published',
      }).execute();
      await db.insertInto('offers').values({ product_id: product.id, idempotency_key: `${shop.id}:${i}`,
        price: '10.00', settlement_price: '10.30', settlement_verified_at: new Date(now.getTime() - ttlMs - 1000),
        settlement_quantity: 1, settlement_total_amount: '10.30',
        settlement_payment_method: 'Alipay', captured_at: now, settlement_refresh_at: now,
      }).execute();
    }
    return shop;
  }

  test('overdue verification takes precedence over shop ID and freshly reset refresh times', async () => {
    const recent = await fixture();
    await db.updateTable('shops').set({ url: `${recent.url}-recent` }).where('id', '=', recent.id).execute();
    const overdue = await fixture();
    await db.updateTable('offers').set({ settlement_verified_at: new Date(now.getTime() - ttlMs - 3_600_000) })
      .where('product_id', 'in', db.selectFrom('products').select('id').where('shop_id', '=', overdue.id)).execute();
    assert.equal(await enqueueDueSettlements(db, 1, now, ttlMs), 1);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(run.shop_id, overdue.id);
  });

  test('a bounded batch selects the oldest expired verification before recently expired lower product IDs', async () => {
    await fixture(101);
    const oldest = await db.selectFrom('products').select(['id', 'external_id']).orderBy('id', 'desc').executeTakeFirstOrThrow();
    await db.updateTable('offers').set({ settlement_verified_at: new Date(now.getTime() - ttlMs - 3_600_000) })
      .where('product_id', '=', oldest.id).execute();
    await enqueueDueSettlements(db, 1, now, ttlMs);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal((run.settlement_payload as any).products[0].productId, String(oldest.id));
    assert.equal((run.settlement_payload as any).products.length, 100);
    const quoted: string[] = [];
    await runAttempt(createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async (url, init) => {
      if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
      quoted.push(JSON.parse(init.body).goods_no);
      return Response.json({ code: 1, data: { total_amount: '11.30' } });
    } }));
    assert.equal(quoted.length, 31);
    assert.equal(quoted[0], oldest.external_id);
  });

  test('expiry creates a bounded independent task and re-verifies without list requests or inventory renewal', async () => {
    const shop = await fixture(125);
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 1);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(run.task_type, 'settlement');
    assert.equal(run.source_fetch_run_id, null);
    assert.equal((run.settlement_payload as any).products.length, 100);
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 0);
    const requests: string[] = [];
    const handler = createCrawlerHandler(db, new ProductsRepository(db), {
      fetchFactory: () => async (url, init) => {
        assert.doesNotMatch(String(url), /goods\/list/);
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        requests.push(JSON.parse(init.body).goods_no);
        return Response.json({ code: 1, data: { total_amount: '11.30' } });
      },
    });
    await handler((await new JobsRepository(db).claimNext('fetch_run', 'expiry', 120000))!);
    assert.equal(requests.length, 31);
    const offers = await db.selectFrom('offers').selectAll().execute();
    assert.equal(offers.filter(row => row.settlement_price === '11.30').length, 31);
    assert.ok(offers.every(row => row.captured_at.getTime() === now.getTime()));
    assert.ok(offers.filter(row => row.settlement_price === '11.30').every(row =>
      row.settlement_refresh_at!.getTime() === row.settlement_verified_at!.getTime() + ttlMs));
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 1, 'remaining due products get the next small task');
    assert.equal((await db.selectFrom('shops').select('next_fetch_at').where('id', '=', shop.id).executeTakeFirstOrThrow()).next_fetch_at.getTime(),
      shop.next_fetch_at.getTime());
  });

  test('large SaaS candidate batches yield within the request budget while custom storefront batches stay small', async () => {
    const shop = await fixture(125);
    await enqueueDueSettlements(db, 32, now, ttlMs);
    let run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal((run.settlement_payload as any).products.length, 100);
    let quotes = 0;
    await createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async url => {
      if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
      quotes++; return Response.json({ code: 1, data: { total_amount: '11.30' } });
    } })((await new JobsRepository(db).claimNext('fetch_run', 'large-shop', 120000))!);
    assert.equal(quotes, 31);
    assert.equal(await enqueueDueSettlements(db), 1);
    run = await db.selectFrom('fetch_runs').selectAll().where('status', '=', 'queued').executeTakeFirstOrThrow();
    assert.equal((run.settlement_payload as any).products.length, 94);
    await db.deleteFrom('fetch_runs').execute();
    await db.updateTable('shops').set({ protocol: 'public-products-v1', url: 'https://suqiai.cc/' }).where('id', '=', shop.id).execute();
    await db.updateTable('offers').set({ settlement_refresh_at: now }).where('settlement_verified_at', '<', now).execute();
    assert.equal(await enqueueDueSettlements(db), 1);
    run = await db.selectFrom('fetch_runs').selectAll().where('status', '=', 'queued').executeTakeFirstOrThrow();
    assert.equal((run.settlement_payload as any).products.length, 10);
  });

  test('older due verifications run before new missing prices and all candidates progress across bounded turns', async () => {
    await fixture(125);
    const offers = await db.selectFrom('offers').select(['id', 'product_id']).orderBy('id').execute();
    const missing = offers.slice(100, 110), estimated = offers.slice(110);
    await db.updateTable('offers').set({ settlement_refresh_at: new Date(now.getTime() - 60_000) }).execute();
    await db.updateTable('offers').set({
      settlement_price: null, settlement_verified_at: null, settlement_payment_method: null,
      settlement_quantity: null, settlement_total_amount: null, settlement_refresh_at: now,
    }).where('id', 'in', missing.map(row => row.id)).execute();
    await db.updateTable('offers').set({ settlement_kind: 'estimated', settlement_refresh_at: now })
      .where('id', 'in', estimated.map(row => row.id)).execute();

    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 1);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    const ids = (run.settlement_payload as any).products.map((row: { productId: string }) => row.productId);
    assert.equal(ids.length, 100);
    assert.deepEqual(ids, offers.slice(0, 100).map(row => String(row.product_id)));
    assert.equal((await db.selectFrom('offers').select('id').where('settlement_refresh_at', 'is not', null).execute()).length, 25);
    const quoted: string[] = [];
    const handler = createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async (url, init) => {
      if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
      quoted.push(JSON.parse(init.body).goods_no);
      return Response.json({ code: 1, data: { total_amount: '11.30' } });
    } });
    for (let turn = 0; turn < 5; turn++) {
      await runAttempt(handler);
      assert.equal(await enqueueDueSettlements(db), turn < 4 ? 1 : 0);
    }
    assert.equal(quoted.length, 125);
    assert.equal(new Set(quoted).size, 125);
    assert.deepEqual(quoted.slice(0, 31), Array.from({ length: 31 }, (_, index) => String(index)));
    assert.equal((await db.selectFrom('offers').select('id').where('settlement_price', '=', '11.30').execute()).length, 125);
  });

  for (const [protocol, url] of [
    ['public-products-v1', 'https://suqiai.cc/'],
    ['acg-faka', 'https://douyiner.cn/'],
  ]) test(`custom ${protocol} storefronts receive missing-price and expiry supplements`, async () => {
    const shop = await fixture();
    await db.updateTable('shops').set({ protocol, url, platform: '独立站' }).where('id', '=', shop.id).execute();
    await db.updateTable('offers').set({ settlement_price: null, settlement_quantity: null, settlement_total_amount: null, settlement_verified_at: null,
      settlement_payment_method: null }).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 1);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(run.task_type, 'settlement');
    assert.equal((run.settlement_payload as any).source.protocol, protocol);
    assert.equal((run.settlement_payload as any).products.length, 1);
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 0);
  });

  for (const protocol of ['orion-key', 'prism', 'dujiaoka']) test(`${protocol} estimate-only storefronts are excluded from native verification scheduling`, async () => {
    const shop = await fixture();
    await db.updateTable('shops').set({ protocol, url: 'https://chong.nerver.cc/', platform: '自研' })
      .where('id', '=', shop.id).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 0);
    assert.equal((await db.selectFrom('fetch_runs').select('id').execute()).length, 0);
  });

  test('capability downgrade replaces a legacy actual quote with an estimate on the next list', async () => {
    const shop = await fixture();
    await db.updateTable('shops').set({ protocol: 'dujiaoka', url: 'https://ouvg.top/', platform: '独立站' })
      .where('id', '=', shop.id).execute();
    await db.updateTable('products').set({ external_id: '1' }).execute();
    await db.updateTable('offers').set({ idempotency_key: `${shop.id}:1`, settlement_price: '10.00', settlement_total_amount: '10.00',
      settlement_verified_at: now, settlement_payment_method: '支付宝（无手续费）' }).execute();
    await db.insertInto('fetch_runs').values({ shop_id: shop.id, task_type: 'list', status: 'queued', started_at: now }).execute();
    const fetchImpl: typeof fetch = async url => {
      const path = new URL(String(url)).pathname;
      assert.ok(path === '/' || path === '/buy/1');
      return new Response(path === '/'
        ? '<html><link href="/assets/unicorn/app.css"><div id="goodsTabContent"><div id="group-all"><a href="/buy/1">Plus</a></div><div id="group-1"><a href="/buy/1">Plus</a></div></div></html>'
        : '<html><input name="gid" value="1"><h3 class="card-title">Plus</h3><div id="display_price">￥10.00</div><div id="stock_tips">库存：10</div></html>');
    };
    await createCrawlerHandler(db, new ProductsRepository(db), {
      publicFetchFactory: async () => ({ fetch: fetchImpl, dial: async () => { throw new Error('Unexpected socket dial in fetch fixture'); }, close: async () => {} }),
      fetchFactory: () => fetchImpl,
    })((await new JobsRepository(db).claimNext('fetch_run', 'downgraded', 120000))!);
    const offer = await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow();
    assert.equal(offer.settlement_price, '10.60');
    assert.match(offer.settlement_payment_method!, /预估/);
    assert.equal(offer.settlement_refresh_at, null);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal((run.settlement_report as any).verified, 0);
    assert.equal((run.settlement_report as any).estimated, 1);
    assert.equal(await enqueueDueSettlements(db), 0);
  });

  test('estimate-only list reuses its FX conversion and cancels obsolete supplements without another checkout', async () => {
    const shop = await fixture();
    await db.updateTable('shops').set({ protocol: 'prism', url: 'https://shop.558686.xyz/', platform: '独立站' })
      .where('id', '=', shop.id).execute();
    await db.updateTable('products').set({ external_id: '1' }).execute();
    await db.updateTable('offers').set({ idempotency_key: `${shop.id}:1` }).execute();
    await db.insertInto('fetch_runs').values({ shop_id: shop.id, task_type: 'list', status: 'queued', started_at: now }).execute();
    const job = (await new JobsRepository(db).claimNext('fetch_run', 'fx-list', 120000))!;
    const old = await db.insertInto('fetch_runs').values({
      shop_id: shop.id, task_type: 'settlement', status: 'queued', started_at: now,
    }).returning('id').executeTakeFirstOrThrow();
    let rates = 0;
    const fetchImpl: typeof fetch = async url => {
      if (new URL(String(url)).pathname === '/api/catalog') return Response.json({
        products: [{ id: 1, name: 'Plus', price: 1000000, stock: 10 }],
      });
      assert.match(String(url), /currencies\/cny\.json$/);
      if (++rates > 1) throw new Error('network unavailable');
      return Response.json({ cny: { usd: 0.1 } });
    };
    await createCrawlerHandler(db, new ProductsRepository(db), {
      publicFetchFactory: async () => ({ fetch: fetchImpl, dial: async () => { throw new Error('Unexpected socket dial in fetch fixture'); }, close: async () => {} }),
      fetchFactory: () => fetchImpl,
    })(job);
    const run = await db.selectFrom('fetch_runs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.equal(run.status, 'succeeded');
    assert.equal(rates, 1);
    assert.equal((run.settlement_report as any).failed, 0);
    assert.equal((run.settlement_report as any).retryable, 0);
    assert.equal((run.settlement_report as any).estimated, 1);
    assert.equal((run.settlement_report as any).reasons.not_selected, 1);
    assert.equal((await db.selectFrom('fetch_runs').select('status').where('id', '=', old.id).executeTakeFirstOrThrow()).status, 'cancelled');
    assert.equal((await db.selectFrom('fetch_runs').select('id').where('status', 'in', ['queued', 'running']).execute()).length, 0);
    assert.equal((await db.selectFrom('offers').select('settlement_refresh_at').executeTakeFirstOrThrow()).settlement_refresh_at, null);
  });

  test('verification is scheduled shortly before expiry while sufficiently fresh quotes wait', async () => {
    await fixture(2);
    const offers = await db.selectFrom('offers').selectAll().orderBy('id').execute();
    await db.updateTable('offers').set({
      settlement_verified_at: new Date(now.getTime() - ttlMs + 120_000),
      settlement_refresh_at: new Date(now.getTime() + 120_000),
    }).where('id', '=', offers[0]!.id).execute();
    await db.updateTable('offers').set({
      settlement_verified_at: new Date(now.getTime() - ttlMs + 600_000),
      settlement_refresh_at: new Date(now.getTime() + 600_000),
    }).where('id', '=', offers[1]!.id).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 1);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.deepEqual((run.settlement_payload as any).products.map((row: any) => row.productId), [String(offers[0]!.product_id)]);
  });

  test('same-domain backlog expands refresh lead time and aliases share the bounded window', async () => {
    const target = await fixture(2);
    const offers = await db.selectFrom('offers').selectAll().orderBy('id').execute();
    for (const [index, expiresIn] of [12 * 60_000, 31 * 60_000].entries()) {
      await db.updateTable('offers').set({
        settlement_verified_at: new Date(now.getTime() - ttlMs + expiresIn),
        settlement_refresh_at: new Date(now.getTime() + expiresIn),
      }).where('id', '=', offers[index]!.id).execute();
    }
    const busy = await db.insertInto('shops').values({
      url: 'https://www.16688.com.cn/shop/busy', platform: '16688', name: 'Busy', enabled: true,
    }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('fetch_runs').values({ shop_id: busy.id, task_type: 'settlement', status: 'queued',
      started_at: new Date(now.getTime() - 60 * 60_000), available_at: new Date(now.getTime() - 60 * 60_000) }).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 1);
    const run = await db.selectFrom('fetch_runs').selectAll().where('shop_id', '=', target.id).executeTakeFirstOrThrow();
    assert.deepEqual((run.settlement_payload as any).products.map((row: any) => row.productId), [String(offers[0]!.product_id)]);
    assert.equal((run.settlement_payload as any).refreshLeadMs, 30 * 60_000);
    assert.equal((run.settlement_payload as any).products[0].dueAt, new Date(now.getTime() + 12 * 60_000).toISOString());
    // 新列表重绑定不能因积压消退而取消已提前排队的商品。
    await db.deleteFrom('fetch_runs').where('shop_id', '=', busy.id).execute();
    await db.updateTable('offers').set({ captured_at: new Date(now.getTime() + 1000),
      settlement_refresh_at: new Date(now.getTime() + 12 * 60_000) }).where('id', '=', offers[0]!.id).execute();
    await db.transaction().execute(async tx => {
      await tx.selectFrom('shops').select('id').where('id', '=', target.id).forNoKeyUpdate().execute();
      await refreshQueuedSettlements(tx, target, now, ttlMs);
    });
    const retained = await db.selectFrom('fetch_runs').selectAll().where('id', '=', run.id).executeTakeFirstOrThrow();
    assert.equal(retained.status, 'queued');
    assert.deepEqual(retained.started_at, run.started_at);
    assert.deepEqual((retained.settlement_payload as any).products.map((row: any) => row.productId), [String(offers[0]!.product_id)]);
    assert.equal((retained.settlement_payload as any).products[0].capturedAt, new Date(now.getTime() + 1000).toISOString());
  });

  test('other-domain, deferred and disabled-shop queues do not refresh healthy quotes early', async () => {
    await fixture();
    await db.updateTable('offers').set({ settlement_verified_at: new Date(now.getTime() - ttlMs + 10 * 60_000),
      settlement_refresh_at: new Date(now.getTime() + 10 * 60_000) }).execute();
    for (const [url, enabled, availableAt] of [
      ['https://wzyp.cn/other', true, new Date(now.getTime() - 60 * 60_000)],
      ['https://www.16688.store/deferred', true, new Date(now.getTime() + 60_000)],
      ['https://www.16688.store/disabled', false, new Date(now.getTime() - 60 * 60_000)],
    ] as const) {
      const busy = await db.insertInto('shops').values({ url, platform: 'test', name: 'Busy', enabled }).returning('id').executeTakeFirstOrThrow();
      await db.insertInto('fetch_runs').values({ shop_id: busy.id, task_type: 'settlement', status: 'queued',
        started_at: new Date(now.getTime() - 60 * 60_000), available_at: availableAt }).execute();
    }
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 0);
  });

  test('refresh lead follows observed ready wait and returns to baseline after the backlog drains', async () => {
    const target = await fixture(2);
    const offers = await db.selectFrom('offers').selectAll().orderBy('id').execute();
    for (const [index, expiresIn] of [12 * 60_000, 14 * 60_000].entries()) {
      await db.updateTable('offers').set({ settlement_verified_at: new Date(now.getTime() - ttlMs + expiresIn),
        settlement_refresh_at: new Date(now.getTime() + expiresIn) }).where('id', '=', offers[index]!.id).execute();
    }
    const busy = await db.insertInto('shops').values({
      url: 'https://www.16688.store/shop/waiting', platform: '16688', name: 'Waiting', enabled: true,
    }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('fetch_runs').values({ shop_id: busy.id, task_type: 'settlement', status: 'queued',
      started_at: new Date(now.getTime() - 3600_000), available_at: new Date(now.getTime() - 8 * 60_000) }).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 1);
    const run = await db.selectFrom('fetch_runs').selectAll().where('shop_id', '=', target.id).executeTakeFirstOrThrow();
    assert.equal((run.settlement_payload as any).refreshLeadMs, 13 * 60_000);
    assert.deepEqual((run.settlement_payload as any).products.map((row: any) => row.productId), [String(offers[0]!.product_id)]);
    await db.updateTable('fetch_runs').set({ status: 'succeeded', finished_at: now }).execute();
    await db.updateTable('offers').set({ settlement_verified_at: now, settlement_refresh_at: new Date(now.getTime() + ttlMs) })
      .where('id', '=', offers[0]!.id).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 0);
  });

  test('backlog lead time is capped to a quarter of short TTLs and newly verified quotes are not rescheduled', async () => {
    const target = await fixture(2);
    const shortTtl = 20 * 60_000;
    const offers = await db.selectFrom('offers').selectAll().orderBy('id').execute();
    for (const [index, expiresIn] of [4 * 60_000, 6 * 60_000].entries()) {
      await db.updateTable('offers').set({ settlement_verified_at: new Date(now.getTime() - shortTtl + expiresIn),
        settlement_refresh_at: new Date(now.getTime() + expiresIn) }).where('id', '=', offers[index]!.id).execute();
    }
    const busy = await db.insertInto('shops').values({
      url: 'https://www.16688.store/shop/backlog', platform: '16688', name: 'Busy', enabled: true,
    }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('fetch_runs').values({ shop_id: busy.id, task_type: 'settlement', status: 'queued',
      started_at: new Date(now.getTime() - 3600_000), available_at: new Date(now.getTime() - 3600_000) }).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, shortTtl), 1);
    const run = await db.selectFrom('fetch_runs').selectAll().where('shop_id', '=', target.id).executeTakeFirstOrThrow();
    assert.equal((run.settlement_payload as any).refreshLeadMs, 5 * 60_000);
    assert.deepEqual((run.settlement_payload as any).products.map((row: any) => row.productId), [String(offers[0]!.product_id)]);
    await db.updateTable('fetch_runs').set({ status: 'succeeded', finished_at: now }).where('id', '=', run.id).execute();
    await db.updateTable('offers').set({ settlement_verified_at: now, settlement_refresh_at: new Date(now.getTime() + shortTtl) })
      .where('id', '=', offers[0]!.id).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, shortTtl), 0);
  });

  test('settlement HTTP budgets persist completed quotes and leave untouched work for another fair turn', async () => {
    await fixture(80);
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 1);
    let requests = 0;
    const handler = createCrawlerHandler(db, new ProductsRepository(db), {
      fetchFactory: () => async url => {
        requests++;
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        return Response.json({ code: 1, data: { total_amount: '11.30' } });
      },
    });
    await runAttempt(handler);
    assert.equal(requests, 32, 'channel and quote calls share one request budget');
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(run.status, 'succeeded');
    assert.equal((run.settlement_report as any).verified, 31);
    assert.equal((run.settlement_report as any).failed, 0);
    assert.equal((run.settlement_report as any).retryable, 0);
    assert.equal((run.settlement_report as any).reasons.deferred, 49);
    assert.equal(await enqueueDueSettlements(db), 1);
    const next = await db.selectFrom('fetch_runs').selectAll().where('status', '=', 'queued').executeTakeFirstOrThrow();
    assert.equal((next.settlement_payload as any).products.length, 49);
  });

  test('settlement time slices stop new requests and commit completed work without burning a retry', async context => {
    await fixture(20);
    await enqueueDueSettlements(db, 32, now, ttlMs);
    let clock = Date.now(), requests = 0;
    context.mock.method(Date, 'now', () => clock);
    const handler = createCrawlerHandler(db, new ProductsRepository(db), {
      fetchFactory: () => async url => {
        requests++;
        clock += 11_000;
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        return Response.json({ code: 1, data: { total_amount: '11.30' } });
      },
    });
    await runAttempt(handler);
    assert.equal(requests, 3);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(run.status, 'succeeded');
    assert.equal(run.attempts, 1n);
    assert.equal((run.settlement_report as any).verified, 2);
    assert.equal((run.settlement_report as any).failed, 0);
    assert.equal((run.settlement_report as any).reasons.deferred, 18);
  });

  test('future, fresh, stale, sold-out and unpublished quotes do not generate requests', async () => {
    await fixture(5);
    const rows = await db.selectFrom('offers').selectAll().orderBy('id').execute();
    await db.updateTable('offers').set({ settlement_refresh_at: new Date(now.getTime() + 600_000) }).where('id', '=', rows[0]!.id).execute();
    await db.updateTable('offers').set({ settlement_verified_at: now }).where('id', '=', rows[1]!.id).execute();
    await db.updateTable('offers').set({ captured_at: new Date(now.getTime() - ttlMs) }).where('id', '=', rows[2]!.id).execute();
    await db.updateTable('offers').set({ stock_available: false }).where('id', '=', rows[3]!.id).execute();
    await db.updateTable('standard_product_members').set({ publication_state: 'provisional' }).where('product_id', '=', rows[4]!.product_id).execute();
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 0);
  });

  test('a large list stores a complete snapshot and schedules all native verification independently', async () => {
    const shop = await fixture(25);
    await db.updateTable('offers').set({ settlement_price: null, settlement_quantity: null, settlement_total_amount: null, settlement_verified_at: null,
      settlement_payment_method: null }).execute();
    await db.insertInto('fetch_runs').values({ shop_id: shop.id, task_type: 'list', status: 'queued', started_at: now }).execute();
    let quotes = 0, observations = 0;
    await createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async url => {
      if (String(url).endsWith('/goods/list')) return Response.json({ code: 1, data: { list: Array.from({ length: 25 }, (_, i) => ({
        goods_no: String(i), name: 'Plus', price: 10, stock_available_quantity: 10,
      })) } });
      if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
      if (String(url).endsWith('/shop/detail')) {
        observations++;
        return Response.json({ code: 1, data: { merchant: {} } });
      }
      assert.ok(String(url).endsWith('/payment/quotePrice'));
      quotes++; return Response.json({ code: 1, data: { total_amount: '11.30' } });
    } })((await new JobsRepository(db).claimNext('fetch_run', 'bounded-list', 120000))!);
    assert.equal(quotes, 0);
    assert.equal(observations, 1);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(run.status, 'succeeded');
    assert.equal(run.item_count, 25n);
    assert.equal((run.settlement_report as any).verified, 0);
    assert.equal((run.settlement_report as any).estimated, 25);
    assert.equal((run.settlement_report as any).reasons.not_selected, 25);
    assert.equal((run.settlement_report as any).failed, 0);
    const rows = await db.selectFrom('offers').selectAll().execute();
    assert.equal(rows.filter(row => row.settlement_price === '11.30').length, 0);
    assert.equal(rows.filter(row => row.settlement_price === '10.60' && row.settlement_payment_method!.includes('预估')).length, 25);
    assert.equal(rows.filter(row => row.settlement_refresh_at! <= new Date()).length, 25);
    assert.equal(await enqueueDueSettlements(db), 1);
    const queued = await db.selectFrom('fetch_runs').selectAll().where('status', '=', 'queued').executeTakeFirstOrThrow();
    assert.equal((queued.settlement_payload as any).products.length, 25);
  });

  test('concurrent schedulers create one task per shop and queued lists do not prevent expiry admission', async () => {
    const shop = await fixture();
    await db.insertInto('fetch_runs').values({ shop_id: shop.id, task_type: 'list', status: 'queued', started_at: now }).execute();
    const counts = await Promise.all([enqueueDueSettlements(db, 32, now, ttlMs), enqueueDueSettlements(db, 32, now, ttlMs)]);
    assert.equal(counts.reduce((a, b) => a + b), 1);
    assert.equal((await db.selectFrom('fetch_runs').select('id').where('task_type', '=', 'settlement').execute()).length, 1);
  });

  test('an unavailable payment channel falls back to an estimate without retry amplification', async () => {
    await fixture();
    await enqueueDueSettlements(db, 32, now, ttlMs);
    const handler = createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async () => Response.json({ code: 1, data: { list: [] } }) });
    await handler((await new JobsRepository(db).claimNext('fetch_run', 'expiry', 120000))!);
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(run.status, 'failed');
    assert.equal((run.settlement_report as any).failed, 1);
    assert.equal((run.settlement_report as any).estimated, 1);
    assert.equal((run.settlement_report as any).verified, 0);
    assert.equal((run.settlement_report as any).reasons.no_payment_channel, 1);
    assert.equal((await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow()).settlement_price, '10.30');
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 0);
  });

  for (const [message, removed] of [['商品已售罄', false], ['商品不存在或已下架', true]] as const) {
    test(`supplemental 16688 ${message} updates only the affected listing`, async () => {
      await fixture(2);
      await db.updateTable('offers').set({ settlement_kind: 'estimated', stock_quantity: 10 }).execute();
      await enqueueDueSettlements(db, 32, now, ttlMs);
      const handler = createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async (url, init) => {
        if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
        return Response.json(JSON.parse(init.body).goods_no === '0'
          ? { code: 0, msg: message } : { code: 1, data: { total_amount: '11.30' } });
      } });
      await handler((await new JobsRepository(db).claimNext('fetch_run', 'availability', 120000))!);
      const products = await db.selectFrom('products').selectAll().orderBy('external_id').execute();
      assert.equal(products[0]!.deleted_at !== null, removed);
      assert.equal(products[1]!.deleted_at, null);
      const offers = await db.selectFrom('offers').selectAll().orderBy('product_id').execute();
      if (!removed) {
        assert.equal(offers[0]!.stock_available, false);
        assert.equal(offers[0]!.stock_quantity, null);
      }
      assert.equal(offers[1]!.settlement_price, '11.30');
      assert.equal(offers[1]!.settlement_kind, 'verified');
      assert.ok(offers.every(row => row.captured_at.getTime() === now.getTime()));
      const report = (await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow()).settlement_report as any;
      assert.equal(report.estimated, 0);
      assert.equal(report.verified, 1);
      assert.equal(report.reasons[removed ? 'product_unavailable' : 'out_of_stock'], 1);
    });
  }

  test('newly published estimates are scheduled for real quotes without waiting for another list', async () => {
    const shop = await fixture();
    await db.updateTable('standard_product_members').set({ publication_state: 'provisional' }).execute();
    await db.updateTable('offers').set({ settlement_price: null, settlement_quantity: null, settlement_total_amount: null, settlement_verified_at: null, settlement_payment_method: null,
      settlement_refresh_at: null }).execute();
    await db.insertInto('fetch_runs').values({ shop_id: shop.id, task_type: 'list', status: 'queued', started_at: now }).execute();
    await createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async url => {
      assert.ok(String(url).endsWith('/goods/list'));
      return Response.json({ code: 1, data: { list: [{ goods_no: '0', name: 'Plus', price: 10, stock_available_quantity: 5 }] } });
    } })((await new JobsRepository(db).claimNext('fetch_run', 'list', 120000))!);
    const offer = await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow();
    assert.equal(offer.settlement_price, '10.60');
    assert.equal(offer.settlement_kind, 'estimated');
    assert.equal(await enqueueDueSettlements(db), 0, 'unpublished products stay gated');
    await db.updateTable('standard_product_members').set({ publication_state: 'published' }).execute();
    assert.equal(await enqueueDueSettlements(db), 1, 'publishing makes real verification eligible immediately');
  });

  test('changed unpublished minimum immediately gets an estimate and schedules verification on publication', async () => {
    const shop = await fixture();
    await db.updateTable('standard_product_members').set({ publication_state: 'provisional' }).execute();
    await db.updateTable('offers').set({ settlement_verified_at: now }).execute();
    const member = await db.selectFrom('standard_product_members').selectAll().executeTakeFirstOrThrow();
    await db.insertInto('fetch_runs').values({ shop_id: shop.id, task_type: 'list', status: 'queued', started_at: now }).execute();
    await createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async url => {
      assert.ok(String(url).endsWith('/goods/list'));
      return Response.json({ code: 1, data: { list: [{ goods_no: '0', name: 'Plus', price: 10, stock_available_quantity: 5, limit_quantity: 5 }] } });
    } })((await new JobsRepository(db).claimNext('fetch_run', 'list', 120000))!);
    const offer = await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow();
    assert.equal(offer.settlement_price, '10.60');
    assert.equal(offer.settlement_quantity, 5);
    assert.equal(offer.settlement_total_amount, '53.00');
    assert.equal(offer.settlement_kind, 'estimated');
    await db.insertInto('standard_product_members').values({
      product_id: member.product_id, standard_product_id: member.standard_product_id, publication_state: 'published',
    }).onConflict(c => c.column('product_id').doUpdateSet({ publication_state: 'published' })).execute();
    assert.equal(await enqueueDueSettlements(db), 1);
  });

  test('losing publication before any request preserves scheduling eligibility when publication returns', async () => {
    await fixture();
    await enqueueDueSettlements(db, 32, now, ttlMs);
    await db.updateTable('standard_product_members').set({ publication_state: 'provisional' }).execute();
    await createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async () => {
      throw new Error('unpublished quote must not use network');
    } })((await new JobsRepository(db).claimNext('fetch_run', 'unpublished', 120000))!);
    assert.equal(await enqueueDueSettlements(db), 0);
    await db.updateTable('standard_product_members').set({ publication_state: 'published' }).execute();
    assert.equal(await enqueueDueSettlements(db), 1);
  });

  test('inventory that expires while queued is not renewed by an independent quote', async () => {
    await fixture();
    await enqueueDueSettlements(db, 32, now, ttlMs);
    await db.updateTable('offers').set({ captured_at: new Date(now.getTime() - ttlMs - 1000) }).execute();
    const handler = createCrawlerHandler(db, new ProductsRepository(db), {
      fetchFactory: () => async () => { throw new Error('stale inventory must not trigger requests'); },
    });
    await handler((await new JobsRepository(db).claimNext('fetch_run', 'expired-in-queue', 120000))!);
    const row = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(row.status, 'succeeded');
    assert.equal((row.settlement_report as any).reasons.superseded, 1);
    assert.equal(await enqueueDueSettlements(db, 32, now, ttlMs), 0);
  });

  for (const losePublication of [false, true]) test(`network fallbacks retain runtime retries and respect publication (lost: ${losePublication})`, async () => {
    await fixture();
    await enqueueDueSettlements(db, 32, now, ttlMs);
    const original = await db.selectFrom('fetch_runs').select('id').executeTakeFirstOrThrow();
    let requests = 0;
    const handler = createCrawlerHandler(db, new ProductsRepository(db), {
      fetchFactory: () => async () => { requests++; throw new Error('network unavailable'); },
    });
    if (losePublication) await db.updateTable('standard_product_members').set({ publication_state: 'provisional' }).execute();
    await runAttempt(handler);
    const row = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(row.id, original.id);
    assert.equal(row.attempts, 1n);
    assert.equal(row.status, losePublication ? 'succeeded' : 'queued');
    if (!losePublication) {
      assert.equal((row.settlement_report as any).retryable, 1);
      assert.equal((row.settlement_report as any).estimated, 1);
      assert.equal((row.settlement_report as any).reasons.request_failed, 1);
    }
    assert.equal(requests, losePublication ? 0 : 1);
    assert.equal(await enqueueDueSettlements(db, 32, new Date(), ttlMs), 0);
    if (losePublication) await db.updateTable('standard_product_members').set({ publication_state: 'published' }).execute();
    assert.equal(await enqueueDueSettlements(db, 32, new Date(), ttlMs), losePublication ? 1 : 0);
  });

  for (const baseline of ['actual', 'estimated', 'missing']) test(`transient fallback preserves ${baseline} baseline and the next attempt persists a real quote`, async () => {
    await fixture();
    if (baseline === 'estimated') await db.updateTable('offers').set({
      settlement_price: '10.00', settlement_total_amount: '10.00', settlement_payment_method: '支付价（预估：售价）', settlement_kind: 'estimated', settlement_verified_at: now,
    }).execute();
    if (baseline === 'missing') await db.updateTable('offers').set({
      settlement_price: null, settlement_quantity: null, settlement_total_amount: null, settlement_payment_method: null, settlement_verified_at: null,
    }).execute();
    const original = await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow();
    assert.equal(await enqueueDueSettlements(db), 1);
    let fail = true, requests = 0;
    const handler = createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async url => {
      assert.doesNotMatch(String(url), /goods\/list/);
      requests++;
      if (fail) throw new Error('network unavailable');
      if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
      return Response.json({ code: 1, data: { total_amount: '11.30' } });
    } });
    await runAttempt(handler);
    const retry = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(retry.status, 'queued');
    assert.equal((retry.settlement_report as any).estimated, 1);
    assert.equal((retry.settlement_report as any).verified, 0);
    assert.equal((retry.settlement_report as any).failed, 1);
    const unchanged = await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow();
    assert.deepEqual(unchanged.settlement_verified_at, original.settlement_verified_at);
    assert.equal(unchanged.settlement_price, original.settlement_price);
    assert.equal((retry.settlement_payload as any).products[0].verifiedAt, original.settlement_verified_at?.toISOString() ?? null);
    assert.equal(await enqueueDueSettlements(db), 0);
    fail = false;
    await db.updateTable('fetch_runs').set({ available_at: new Date(0) }).where('id', '=', retry.id).execute();
    await runAttempt(handler);
    const final = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(final.status, 'succeeded');
    assert.equal(final.attempts, 2n);
    assert.equal((final.settlement_report as any).verified, 1);
    assert.equal((final.settlement_report as any).estimated, 0);
    assert.equal((final.settlement_report as any).failed, 0);
    assert.equal((final.settlement_report as any).reasons.superseded, undefined);
    const offer = await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow();
    assert.equal(offer.settlement_price, '11.30');
    assert.equal(offer.settlement_payment_method, 'Alipay');
    assert.deepEqual(offer.captured_at, original.captured_at);
    assert.equal(requests, 3);
  });

  test('retry aggregation retains terminal estimates and counts recovered products only once', async () => {
    await fixture(4);
    await enqueueDueSettlements(db);
    let phase = 0;
    const requested: string[][] = [[], [], []];
    const handler = createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async (url, init) => {
      if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
      const id = JSON.parse(init.body).goods_no;
      requested[phase]!.push(id);
      if (id === '1') return Response.json({ code: 0 });
      if (id === '2' && phase < 1 || id === '3' && phase < 2) throw new Error('network unavailable');
      return Response.json({ code: 1, data: { total_amount: '11.30' } });
    } });
    for (phase = 0; phase < 3; phase++) {
      await db.updateTable('fetch_runs').set({ available_at: new Date(0) }).execute();
      await runAttempt(handler);
      const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
      const report = run.settlement_report as any;
      assert.equal(report.verified, phase + 1);
      assert.equal(report.estimated, 3 - phase);
      assert.equal(report.failed, 3 - phase);
      assert.equal(report.retryable, 2 - phase);
      assert.equal(report.reasons.invalid_quote, 1);
      assert.equal(report.terminalEstimated, 1);
      assert.equal(run.status, phase < 2 ? 'queued' : 'failed');
    }
    assert.deepEqual(requested, [['0', '1', '2', '3'], ['2', '3'], ['3']]);
    assert.equal(await enqueueDueSettlements(db), 0);
  });

  test('native estimated results finish once without scheduling another supplement', async () => {
    const shop = await fixture();
    await enqueueDueSettlements(db);
    await runAttempt(async (job, signal) => {
      const failure = await runSettlementRetry(db, job, shop, {
        ...platformForUrl(shop.url, shop.protocol),
        async settle(_shop, products, _fetch, options) {
          for (const product of products) {
            product.settlement = { price: '10.00', totalAmount: '10.00', quantity: 1,
              verifiedAt: new Date().toISOString(), paymentMethod: '店铺规则（预估）', kind: 'estimated' };
            options?.onSettlementResult?.({ externalId: String(product.externalId), status: 'estimated', reason: 'estimated', retryable: false });
          }
          return products;
        },
      }, async () => { throw new Error('native estimate must not request network'); },
      signal!, new CrawlRunMetrics(job.row.crawl_metrics), performance.now());
      assert.equal(failure, null);
    });
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    assert.equal(run.status, 'succeeded');
    assert.equal((run.settlement_report as any).estimated, 1);
    assert.equal((run.settlement_report as any).verified, 0);
    assert.equal((await db.selectFrom('offers').selectAll().executeTakeFirstOrThrow()).settlement_refresh_at, null);
    assert.equal(await enqueueDueSettlements(db), 0);
  });

  test('oversized supplement bounds real quotes and preserves untouched prices for later work', async () => {
    const shop = await fixture(125);
    await enqueueDueSettlements(db, 32, now, ttlMs);
    const candidates = await db.selectFrom('products as p').innerJoin('offers as o', 'o.product_id', 'p.id')
      .select(['p.id', 'p.content_version', 'p.content_fingerprint', 'o.price', 'o.captured_at', 'o.settlement_verified_at']).execute();
    const run = await db.selectFrom('fetch_runs').selectAll().executeTakeFirstOrThrow();
    await db.updateTable('offers').set({ settlement_refresh_at: null }).execute();
    await db.updateTable('fetch_runs').set({ settlement_payload: jsonb({
      source: { url: shop.url, platform: shop.platform, protocol: shop.protocol },
      products: candidates.map(row => ({ productId: String(row.id), contentVersion: String(row.content_version),
        fingerprint: row.content_fingerprint, price: row.price, capturedAt: row.captured_at.toISOString(),
        verifiedAt: row.settlement_verified_at!.toISOString() })),
    }) }).where('id', '=', run.id).execute();
    let quotes = 0;
    await createCrawlerHandler(db, new ProductsRepository(db), { fetchFactory: () => async url => {
      if (String(url).endsWith('/payment/list')) return Response.json({ code: 1, data: { list: [{ id: 1, show_name: 'Alipay' }] } });
      quotes++; return Response.json({ code: 1, data: { total_amount: '11.30' } });
    } })((await new JobsRepository(db).claimNext('fetch_run', 'oversized', 120000))!);
    assert.equal(quotes, 31);
    const due = await db.selectFrom('offers').select('id').where('settlement_refresh_at', '<=', new Date()).execute();
    assert.equal(due.length, 94);
    assert.equal((await db.selectFrom('offers').select('id').where('settlement_price', '=', '10.30').execute()).length, 94);
    assert.equal(await enqueueDueSettlements(db), 1);
  });
});
