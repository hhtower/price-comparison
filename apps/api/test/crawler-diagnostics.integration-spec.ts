import { jsonb } from '../src/database/types.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { DiagnosticsRepository } from '../src/crawler/diagnostics.repository.js';
import type { DatabaseSchema } from '../src/database/types.js';

describe('crawler diagnostics over PostgreSQL', () => {
  let admin: Pool;
  let database: Kysely<DatabaseSchema>;
  let schema: string;

  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
    schema = `crawler_diagnostics_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
    process.env.PG_SCHEMA = schema;
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({
      pool: new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path="${schema}",public`, max: 4 }),
    }) });
    await migrateToLatest(database);
  });

  after(async () => {
    await database?.destroy();
    if (admin && schema) {
      await admin.query(`drop schema if exists "${schema}" cascade`);
      await admin.end();
    }
    delete process.env.PG_SCHEMA;
  });

  test('empty history reports unknown metrics and no sampled budget', async () => {
    await database.insertInto('shops').values({ platform: 'unknown', url: 'https://unknown.example', name: 'Unknown', last_error: null }).execute();
    const diagnostics = await new DiagnosticsRepository(database).snapshot();
    assert.equal(diagnostics.windowRuns, 0);
    assert.deepEqual(diagnostics.instances, { queued: 0, running: 0, failedRecent: 0 });
    assert.deepEqual(diagnostics.coverage, { eligible: 0, verified: 0, priced: 0, estimated: 0, expired: 0, missing: 0, supported: 0, supportedVerified: 0, unsupported: 0 });
    assert.deepEqual(diagnostics.verification.hosts, [{
      host: 'unknown.example', supported: 0, fresh: 0, recentlyVerified: 0,
      requiredPerMinute: 0, observedPerMinute: 0, estimatedCycleMs: null, status: 'no_demand',
    }]);
    assert.deepEqual(diagnostics.budgets, [{
      host: 'unknown.example', shops: 1, sampledShops: 0, requests: 0, retries: 0,
      list: 0, channel: 0, settlement: 0, estimatedMs: null, recommendedIntervalMs: null,
    }]);
    assert.deepEqual(diagnostics.health, [{
      host: 'unknown.example', activeShops: 1, lastSuccessAt: null, oldestSuccessAt: null,
      staleShops: 0, neverSucceededShops: 1, listSucceeded: 0, listFailed: 0, settlementFailed: 0,
      publicOffers: 0, staleOffers: 0, topErrors: [], status: 'no_history',
    }]);
  });

  test('separates runnable queue and deferred work, counts only recent list outcomes', async () => {
    const shop = await database.insertInto('shops').values({ platform: 'test', url: 'https://example.com', name: 'Test', last_error: null }).returning('id').executeTakeFirstOrThrow();
    const now = new Date();
    const old = new Date(now.getTime() - 90 * 60_000);
    const fresh = new Date(now.getTime() - 10 * 60_000);
    const later = new Date(now.getTime() + 10 * 60_000);
    await database.insertInto('fetch_runs').values([
      { shop_id: shop.id, started_at: old, finished_at: old, status: 'failed', error: null, task_type: 'list' },
      { shop_id: shop.id, started_at: fresh, finished_at: fresh, status: 'succeeded', error: null, task_type: 'list', crawl_metrics: jsonb({ version: 1, attempts: 1, listSucceeded: 1, listFailed: 0, leaseFailures: 1, requests: 3, retries: 1, durations: { list: 100, settlement: 80, transaction: 50, rate_wait: 20, proxy_wait: 10, network: 60, total: 300 }, hosts: { 'example.com': { requests: 3, retries: 1, list: 1, channel: 1, settlement: 1, connection: 0, rate_limited: 0, blocked: 0, timeout: 0, networkMs: 60 } } }) },
      { shop_id: shop.id, started_at: fresh, finished_at: fresh, status: 'failed', error: null, task_type: 'list' },
      { shop_id: shop.id, started_at: fresh, finished_at: fresh, status: 'failed', error: null, task_type: 'settlement' },
      { shop_id: shop.id, started_at: fresh, status: 'queued', error: null, task_type: 'list', available_at: fresh },
      { shop_id: shop.id, started_at: fresh, status: 'queued', error: null, task_type: 'settlement', available_at: later, attempts: 0n },
    ]).execute();

    const diagnostics = await new DiagnosticsRepository(database).snapshot();
    assert.equal(diagnostics.windowRuns, 2);
    assert.equal(diagnostics.listSucceeded, 1);
    assert.equal(diagnostics.listFailed, 1);
    assert.equal(diagnostics.instances.queued, 1);
    assert.equal(diagnostics.instances.failedRecent, 2);
    assert.equal(diagnostics.deferred, 1);
    assert.ok(diagnostics.oldestQueuedMs !== null && diagnostics.oldestQueuedMs >= 9 * 60_000);
    assert.deepEqual(diagnostics.settlementQueue, { queued: 0, running: 0, deferred: 1, failedRecent: 1 });
  });

  test('coverage uses the latest offer and original verification expiry for published in-stock products', async () => {
    const shop = await database.insertInto('shops').values({ platform: 'test', url: 'https://coverage.example', name: 'Coverage', last_error: null }).returning('id').executeTakeFirstOrThrow();
    const standard = await database.insertInto('standard_products').values({ name: 'Coverage', platform: 'test', standard_key: null, canonical_platform: null, canonical_vendor: null, canonical_family: null, canonical_product: null, canonical_tier: null, verification_run_id: null, verification_state: 'verified' }).returning('id').executeTakeFirstOrThrow();
    const now = Date.now();
    for (const [index, ageMs, stock, published] of [[1, 10_000, true, true], [2, 9_000_000, true, true], [3, 10_000, false, true], [4, 10_000, true, false], [5, 10_000, true, true]] as const) {
      const product = await database.insertInto('products').values({ shop_id: shop.id, external_id: String(index), name: `Product ${index}`, normalized_key: String(index), url: 'https://coverage.example/item', image_url: null }).returning('id').executeTakeFirstOrThrow();
      await database.insertInto('standard_product_members').values({ standard_product_id: standard.id, product_id: product.id, publication_state: published ? 'published' : 'provisional' }).execute();
      await database.insertInto('offers').values({ product_id: product.id, idempotency_key: `coverage-${index}`, price: '10', stock_available: stock, settlement_price: '9', settlement_quantity: 1, settlement_total_amount: '9', settlement_kind: index === 5 ? 'estimated' : 'verified', settlement_verified_at: new Date(now - ageMs), settlement_payment_method: index === 5 ? '支付价（预估：售价）' : 'Alipay', captured_at: new Date(now - ageMs) }).execute();
    }
    const diagnostics = await new DiagnosticsRepository(database).snapshot();
    assert.deepEqual(diagnostics.coverage, { eligible: 3, verified: 1, priced: 3, estimated: 1, expired: 1, missing: 0, supported: 0, supportedVerified: 0, unsupported: 3 });
  });

  test('current unique-product evidence separates public prices, verification validity and adapter support', async t => {
    const previousTtl = process.env.CATALOG_QUOTE_TTL_MS;
    process.env.CATALOG_QUOTE_TTL_MS = '1800000';
    t.after(() => {
      if (previousTtl === undefined) delete process.env.CATALOG_QUOTE_TTL_MS;
      else process.env.CATALOG_QUOTE_TTL_MS = previousTtl;
    });
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    const before = await new DiagnosticsRepository(database).snapshot();
    const recent = new Date(now - 60_000);
    const old = new Date(now - 3_600_000);
    const future = new Date(now + 3_600_000);
    const shops = await database.insertInto('shops').values([
      { platform: 'misleading label', protocol: '16688', url: 'https://www.16688.store/capacity', name: 'Alias A', last_error: null },
      { platform: 'misleading label', protocol: '16688', url: 'https://WWW.16688.COM.CN./capacity', name: 'Alias B', last_error: null },
      { platform: '16688', url: 'https://unsupported-capacity.example', name: 'Unknown', last_error: null },
      { platform: '16688', protocol: 'prism', url: 'https://estimate-capacity.example', name: 'Estimate', last_error: null },
      { platform: 'unknown', protocol: '16688', url: 'https://no-sample-capacity.example', name: 'No sample', last_error: null },
      { platform: 'unknown', protocol: '16688', url: 'https://meeting-capacity.example', name: 'Meeting', last_error: null },
    ]).returning('id').execute();
    t.after(async () => {
      await database.updateTable('shops').set({ enabled: false }).where('id', 'in', shops.map(shop => shop.id)).execute();
    });
    const standard = await database.insertInto('standard_products').values({
      name: 'Capacity', platform: 'test', standard_key: null, canonical_platform: null, canonical_vendor: null,
      canonical_family: null, canonical_product: null, canonical_tier: null, verification_run_id: null,
      verification_state: 'verified',
    }).returning('id').executeTakeFirstOrThrow();
    const cases = [
      { shop: 0, captured: recent, verified: recent, kind: 'verified', price: '9', payment: 'Alipay' },
      { shop: 1, captured: recent, verified: old, kind: 'verified', price: '9', payment: 'Alipay' },
      { shop: 0, captured: old, verified: recent, kind: 'verified', price: '9', payment: 'Alipay' },
      { shop: 0, captured: recent, verified: recent, kind: 'estimated', price: '9', payment: 'Estimate' },
      { shop: 0, captured: recent, verified: future, kind: 'verified', price: '9', payment: 'Alipay' },
      { shop: 0, captured: future, verified: recent, kind: 'verified', price: '9', payment: 'Alipay' },
      { shop: 0, captured: recent, verified: recent, kind: 'verified', price: 'NaN', payment: 'Alipay' },
      { shop: 0, captured: recent, verified: recent, kind: 'verified', price: 'Infinity', payment: 'Alipay' },
      { shop: 0, captured: recent, verified: recent, kind: 'verified', price: '-1', payment: 'Alipay' },
      { shop: 0, captured: recent, verified: recent, kind: 'verified', price: '9', payment: ' ' },
      { shop: 2, captured: recent, verified: recent, kind: 'estimated', price: '9', payment: 'Estimate' },
      { shop: 3, captured: recent, verified: recent, kind: 'estimated', price: '9', payment: 'Estimate' },
      { shop: 4, captured: recent, verified: old, kind: 'verified', price: '9', payment: 'Alipay' },
      { shop: 5, captured: recent, verified: recent, kind: 'verified', price: '0', payment: 'Alipay' },
      { shop: 0, captured: recent, verified: new Date(now - 1_800_000), kind: 'verified', price: '9', payment: 'Alipay' },
    ] as const;
    for (const [index, item] of cases.entries()) {
      const product = await database.insertInto('products').values({
        shop_id: shops[item.shop]!.id, external_id: `capacity-${index}`, name: `Capacity ${index}`,
        normalized_key: `capacity-${index}`, url: 'https://example.org/item', image_url: null,
      }).returning('id').executeTakeFirstOrThrow();
      await database.insertInto('standard_product_members').values({
        standard_product_id: standard.id, product_id: product.id, publication_state: 'published',
      }).execute();
      const values = {
        product_id: product.id, price: '10',
        stock_available: true, settlement_price: '9', settlement_kind: item.kind,
        settlement_verified_at: item.verified, settlement_payment_method: 'Alipay',
        settlement_quantity: 1, settlement_total_amount: '9', captured_at: item.captured,
      };
      if (index === 0) await database.insertInto('offers').values({
        ...values, idempotency_key: 'capacity-older', captured_at: new Date(recent.getTime() - 10_000),
      }).execute();
      await database.insertInto('offers').values({ ...values, idempotency_key: `capacity-${index}` }).execute();
      await database.updateTable('catalog_read_offer_prices').set({
        settlement_price: item.price, settlement_payment_method: item.payment,
      }).where('product_id', '=', product.id).execute();
    }
    const diagnostics = await new DiagnosticsRepository(database).snapshot();
    const delta = Object.fromEntries(Object.entries(diagnostics.coverage).map(([key, value]) =>
      [key, value - before.coverage[key as keyof typeof before.coverage]]));
    assert.deepEqual(delta, { eligible: 15, priced: 15, verified: 2, estimated: 3, expired: 4, missing: 6, supported: 13, supportedVerified: 2, unsupported: 2 });
    assert.equal(diagnostics.verification.windowMs, 1_800_000);
    assert.equal(diagnostics.verification.ttlMs, 1_800_000);
    assert.deepEqual(diagnostics.verification.hosts.find(row => row.host === 'www.16688.store'), {
      host: 'www.16688.store', supported: 11, fresh: 1, recentlyVerified: 3,
      requiredPerMinute: 11 / 30, observedPerMinute: 3 / 30, estimatedCycleMs: 6_600_000, status: 'below_required',
    });
    const noSample = diagnostics.verification.hosts.find(row => row.host === 'no-sample-capacity.example');
    assert.equal(noSample?.status, 'no_sample');
    assert.equal(noSample?.observedPerMinute, 0);
    assert.equal(noSample?.estimatedCycleMs, null);
    assert.equal(diagnostics.verification.hosts.find(row => row.host === 'meeting-capacity.example')?.status, 'meeting_required');
    assert.equal(diagnostics.verification.hosts.find(row => row.host === 'unsupported-capacity.example')?.status, 'no_demand');
    assert.equal(diagnostics.verification.hosts.some(row => row.host === 'www.16688.com.cn'), false);
    process.env.CATALOG_QUOTE_TTL_MS = '7200000';
    const longer = await new DiagnosticsRepository(database).snapshot();
    assert.equal(longer.verification.windowMs, 3_600_000);
    assert.equal(longer.verification.hosts.find(row => row.host === 'www.16688.store')?.fresh, 4);
  });

  test('host budget estimates only the latest successful list round, excluding linked and standalone verification', async () => {
    const shops = await database.insertInto('shops').values([
      { platform: 'budget', url: 'https://budget.example/a', name: 'Budget A', last_error: null },
      { platform: 'budget', url: 'https://budget.example/b', name: 'Budget B', last_error: null },
    ]).returning('id').execute();
    const now = Date.now();
    const expensiveMetrics = jsonb({ version: 1, hosts: {
      'budget.example': { requests: 100, retries: 10, list: 0, channel: 20, settlement: 80, networkMs: 600_000 },
      'verification.example': { requests: 100, settlement: 100, networkMs: 600_000 },
    } });
    await database.insertInto('fetch_runs').values({
      shop_id: shops[0]!.id, started_at: new Date(now - 120_000), finished_at: new Date(now - 120_000),
      status: 'succeeded', error: null, task_type: 'list', crawl_metrics: expensiveMetrics,
    }).execute();
    const list = await database.insertInto('fetch_runs').values({
      shop_id: shops[0]!.id, started_at: new Date(now - 60_000), finished_at: new Date(now - 60_000), status: 'succeeded', error: null, task_type: 'list',
      crawl_metrics: jsonb({ version: 1, attempts: 1, listSucceeded: 1, listFailed: 0, leaseFailures: 0, requests: 4, retries: 1, durations: {}, hosts: { 'budget.example': { requests: 4, retries: 1, list: 4, channel: 0, settlement: 0, networkMs: 100 } } }),
    }).returning('id').executeTakeFirstOrThrow();
    await database.insertInto('fetch_runs').values([
      { shop_id: shops[0]!.id, started_at: new Date(now), finished_at: new Date(now), status: 'failed', error: null, task_type: 'list', crawl_metrics: expensiveMetrics },
      { shop_id: shops[0]!.id, started_at: new Date(now), finished_at: new Date(now), status: 'failed', error: null, task_type: 'settlement', source_fetch_run_id: list.id, crawl_metrics: expensiveMetrics },
      { shop_id: shops[0]!.id, started_at: new Date(now), finished_at: new Date(now), status: 'succeeded', error: null, task_type: 'settlement', source_fetch_run_id: null, crawl_metrics: expensiveMetrics },
      { shop_id: shops[1]!.id, started_at: new Date(now), finished_at: new Date(now), status: 'succeeded', error: null, task_type: 'settlement', source_fetch_run_id: null, crawl_metrics: expensiveMetrics },
    ]).execute();
    const diagnostics = await new DiagnosticsRepository(database).snapshot();
    assert.deepEqual(diagnostics.budgets.find(budget => budget.host === 'budget.example'), {
      host: 'budget.example', shops: 2, sampledShops: 1, requests: 4, retries: 1,
      list: 4, channel: 0, settlement: 0, estimatedMs: 10000, recommendedIntervalMs: 10000,
    });
    assert.equal(diagnostics.budgets.some(budget => budget.host === 'verification.example'), false);
    assert.equal(diagnostics.health.find(item => item.host === 'budget.example')?.settlementFailed, 1);
    assert.equal(diagnostics.budgets.find(budget => budget.host === 'example.com')?.shops, 1);
  });

  test('health merges aliases, filters public offers and active shops, and safely groups list versus settlement failures', async t => {
    const previousTarget = process.env.CRAWLER_TARGET_INTERVAL_MS;
    process.env.CRAWLER_TARGET_INTERVAL_MS = '2700000';
    t.after(() => {
      if (previousTarget === undefined) delete process.env.CRAWLER_TARGET_INTERVAL_MS;
      else process.env.CRAWLER_TARGET_INTERVAL_MS = previousTarget;
    });
    const now = Date.now();
    const old = new Date(now - 172_800_000);
    const fresh = new Date(now - 10_000);
    const shops = await database.insertInto('shops').values([
      { platform: '16688', url: 'https://www.16688.store/one', name: 'One', last_error: null, last_success_at: old },
      { platform: '16688', url: 'https://WWW.16688.COM.CN./two', name: 'Two', last_error: null, last_success_at: old },
      { platform: '16688', url: 'https://www.16688.com.cn/never', name: 'Never', last_error: null },
      { platform: '16688', url: 'https://www.16688.store/disabled', name: 'Disabled', last_error: null, enabled: false, last_success_at: fresh },
      { platform: '16688', url: 'https://www.16688.com.cn/deleted', name: 'Deleted', last_error: null, deleted_at: fresh, last_success_at: fresh },
    ]).returning('id').execute();
    for (const [shop, task, status, error, finished] of [
      [0, 'list', 'failed', '16688 goods API: 店铺编号不能为空 token=private-one', fresh],
      [1, 'list', 'failed', '16688 goods API: 店铺编号不能为空 token=private-two', fresh],
      [1, 'settlement', 'failed', '店铺编号不能为空 https://secret:password@example.org', fresh],
      [0, 'list', 'failed', 'request timeout https://secret:password@example.org', fresh],
      [0, 'list', 'failed', '16688 goods API HTTP 520 private-header', fresh],
      [0, 'list', 'failed', 'unrecognized secret body: ' + 'private'.repeat(1000), fresh],
      [0, 'list', 'succeeded', null, old],
      [1, 'settlement', 'succeeded', null, fresh],
      [3, 'list', 'succeeded', null, fresh],
      [4, 'list', 'failed', '店铺编号不能为空 excluded', fresh],
    ] as const) {
      await database.insertInto('fetch_runs').values({
        shop_id: shops[shop]!.id, status, task_type: task, error, started_at: finished, finished_at: finished,
      }).execute();
    }
    const standardValues = {
      name: 'Health', platform: 'test', standard_key: null, canonical_platform: null, canonical_vendor: null,
      canonical_family: null, canonical_product: null, canonical_tier: null, verification_run_id: null,
    };
    const standard = await database.insertInto('standard_products').values({
      ...standardValues, verification_state: 'verified',
    }).returning('id').executeTakeFirstOrThrow();
    const otherStandards = await database.insertInto('standard_products').values([
      { ...standardValues, name: 'Hidden', verification_state: 'verified', hidden: true },
      { ...standardValues, name: 'Unverified', verification_state: 'provisional' },
      { ...standardValues, name: 'Merged', verification_state: 'verified', merged_into_id: standard.id },
    ]).returning('id').execute();
    const offers: {
      shop: number; captured: Date; published?: boolean; stock?: boolean;
      stale?: boolean; deleted?: boolean; standard?: bigint;
    }[] = [
      { shop: 0, captured: old }, { shop: 1, captured: fresh },
      { shop: 0, captured: old, published: false },
      { shop: 0, captured: old, stock: false },
      { shop: 0, captured: old, stale: true },
      { shop: 0, captured: old, deleted: true },
      { shop: 3, captured: old }, { shop: 4, captured: old },
      ...otherStandards.map(item => ({ shop: 0, captured: old, standard: item.id })),
      { shop: 0, captured: new Date(now - 89 * 60_000) },
      { shop: 1, captured: new Date(now - 91 * 60_000) },
    ];
    for (const [index, item] of offers.entries()) {
      const product = await database.insertInto('products').values({
        shop_id: shops[item.shop]!.id, external_id: `health-${index}`, name: `Health ${index}`,
        normalized_key: `health-${index}`, url: 'https://example.org/item', image_url: null,
        deleted_at: item.deleted ? fresh : null,
      }).returning('id').executeTakeFirstOrThrow();
      await database.insertInto('standard_product_members').values({
        standard_product_id: item.standard ?? standard.id, product_id: product.id,
        publication_state: item.published === false ? 'provisional' : 'published',
      }).execute();
      await database.insertInto('offers').values({
        product_id: product.id, idempotency_key: `health-${index}`, price: '10',
        captured_at: item.captured, stock_available: item.stock !== false, is_stale: item.stale ?? false,
        settlement_price: '9', settlement_kind: 'verified', settlement_verified_at: fresh,
        settlement_payment_method: 'Alipay', settlement_quantity: 1, settlement_total_amount: '9',
      }).execute();
    }
    const diagnostics = await new DiagnosticsRepository(database).snapshot();
    const health = diagnostics.health.find(item => item.host === 'www.16688.store');
    assert.ok(health);
    assert.equal(health.activeShops, 3);
    assert.equal(health.lastSuccessAt, old.toISOString(), 'recent settlement and disabled-shop successes cannot hide a list outage');
    assert.equal(health.oldestSuccessAt, old.toISOString());
    assert.equal(health.staleShops, 2);
    assert.equal(health.neverSucceededShops, 1);
    assert.equal(health.status, 'no_success');
    assert.equal(health.listSucceeded, 0);
    assert.equal(health.listFailed, 5);
    assert.equal(health.settlementFailed, 1);
    assert.equal(health.publicOffers, 5, 'membership merged into a visible standard remains public; hidden and unverified offers do not');
    assert.equal(health.staleOffers, 3, 'captured_at uses two configured 45-minute intervals, regardless of fresh settlement verification');
    assert.equal(health.topErrors.length, 3);
    assert.deepEqual(health.topErrors[0], { cause: '缺少店铺编号', list: 2, settlement: 1 });
    assert.equal(JSON.stringify(health).includes('private'), false);
    assert.equal(JSON.stringify(health).includes('password'), false);
    assert.equal(diagnostics.health.some(item => item.host === 'www.16688.com.cn'), false);
  });

  test('samples the latest successful run per shop without rescanning history for every shop', async () => {
    await sql`
      insert into shops (platform, url, name)
      select 'scale', 'https://scale.example/' || n, 'Scale ' || n
      from generate_series(1, 1200) n`.execute(database);
    await sql`
      insert into fetch_runs (shop_id, status, task_type, started_at, finished_at, crawl_metrics)
      select sh.id, 'succeeded', 'list', now() - interval '2 hours',
        now() - interval '2 hours' + n * interval '1 second',
        jsonb_build_object('version', 1, 'hosts', jsonb_build_object('scale.example',
          jsonb_build_object('requests', n, 'list', n, 'networkMs', n)))
      from shops sh cross join generate_series(1, 50) n
      where sh.platform = 'scale'`.execute(database);
    await sql`analyze shops`.execute(database);
    await sql`analyze fetch_runs`.execute(database);
    await database.connection().execute(async connection => {
      await sql`set statement_timeout = '2s'`.execute(connection);
      try {
        const diagnostics = await new DiagnosticsRepository(connection).snapshot();
        const budget = diagnostics.budgets.find(item => item.host === 'scale.example');
        assert.equal(budget?.sampledShops, 1200);
        assert.equal(budget?.requests, 60000);
      } finally {
        await sql`reset statement_timeout`.execute(connection);
      }
    });
  });
});
