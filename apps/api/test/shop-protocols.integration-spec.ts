import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import type { DatabaseSchema } from '../src/database/types.js';
import { migrateToLatest } from '../scripts/migrate.js';
import { ShopsRepository } from '../src/shops/shops.repository.js';
import { ShopsService } from '../src/shops/shops.service.js';
import { ShopSubmissionsRepository } from '../src/shop-submissions/shop-submissions.repository.js';
import { ShopSubmissionsService } from '../src/shop-submissions/shop-submissions.service.js';
import { ShopSubmissionsController, AdminShopSubmissionsController } from '../src/shop-submissions/shop-submissions.controller.js';
import { ShopsController } from '../src/shops/shops.controller.js';
import { encryptCrawlKey, decryptCrawlKey } from '../src/shops/crawl-key.js';
import { feedItem, feedPage } from './fixtures/catalog-feed.js';
import { FX_URL } from '../src/platforms/exchange-rate.js';
import { ProtocolDetectionService } from '../src/platforms/protocol-detection.service.js';
import { platforms } from '../src/platforms/index.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { createCrawlerHandler } from '../src/workers/crawler.worker.js';
import { createRunFetchFactory } from '../src/crawler/fetch-client.js';

const fetchProducts: typeof fetch = async () => Response.json(feedPage());

describe('shop protocol approval and complete snapshots', () => {
  let database: Kysely<DatabaseSchema>, admin: Pool, schema: string;
  let shops: ShopsRepository, submissions: ShopSubmissionsRepository;
  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
    schema = `protocol_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await sql.raw(`create schema ${schema}`).execute(new Kysely({ dialect: new PostgresDialect({ pool: admin }) }));
    process.env.PG_SCHEMA = schema;
    database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`, max: 4 }) }) });
    await migrateToLatest(database);
    shops = new ShopsRepository(database); submissions = new ShopSubmissionsRepository(database);
  });
  beforeEach(async () => { await sql`truncate shops, shop_submissions cascade`.execute(database); });
  after(async () => {
    await database?.destroy();
    if (schema) await admin?.query(`drop schema if exists ${schema} cascade`);
    await admin?.end(); delete process.env.PG_SCHEMA;
  });
  const detector = () => new ProtocolDetectionService({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], fetchImpl: fetchProducts });
  const seedSubmission = (input: { name: string; url: string; platform: string }) => database.insertInto('shop_submissions')
    .values({ ...input, status: 'pending', reviewed_at: null, reviewer: null, shop_id: null }).returningAll().executeTakeFirstOrThrow();

  test('unbound and unsupported sources never occupy scheduled or manual refresh slots', async () => {
    const rows = await database.insertInto('shops').values([null, 'unsupported', 'catalog-json-v1'].map((protocol, index) => ({
      name: 'Shop', platform: 'test', protocol, url: `https://shop-${index}.example/`, enabled: true, next_fetch_at: new Date(index),
    }))).returning('id').execute();
    const due = await shops.claimDueShops('scheduler', 1);
    assert.deepEqual(due.map(row => row.id), [rows[2]!.id]);
    for (const shop of rows.slice(0, 2)) {
      assert.equal(await shops.enqueueFetchRun(shop.id, 'scheduler'), null);
      await assert.rejects(shops.enqueueRefresh([shop.id, rows[2]!.id]), { code: 'SHOP_NOT_REFRESHABLE' });
    }
    await database.updateTable('shops').set({ protocol: null }).where('id', '=', rows[2]!.id).execute();
    assert.equal(await shops.enqueueFetchRun(rows[2]!.id, 'scheduler'), null);
    assert.deepEqual(await database.selectFrom('fetch_runs').select('id').execute(), []);
  });

  test('obsolete list heads are cancelled before admission without touching live leases or shop health', async () => {
    const sources = await database.insertInto('shops').values(['retired', null, null, 'catalog-json-v1'].map((protocol, index) => ({
      name: 'Shop', platform: 'test', protocol, url: `https://timeout-${index}.example/`, enabled: true,
    }))).returning('id').execute();
    const runs = await database.insertInto('fetch_runs').values(sources.map(({ id }, index) => ({
      shop_id: id, started_at: new Date(), available_at: new Date(index), status: 'queued' as const,
    }))).returning('id').execute();
    for (const index of [1, 2]) await database.updateTable('fetch_runs').set({
      status: 'running', attempts: 1n, claimed_by: 'previous', claim_token: 'old',
      lease_until: index === 1 ? new Date(0) : new Date(Date.now() + 60000),
    }).where('id', '=', runs[index]!.id).execute();
    const jobs = new JobsRepository(database);
    const admitted: string[] = [];
    jobs.setFetchAdmission(shop => { admitted.push(shop.url); return true; });
    assert.equal((await jobs.claimNext('fetch_run', 'current', 60000))?.id, runs[3]!.id);
    assert.deepEqual(admitted, ['https://timeout-3.example/']);
    const rows = await database.selectFrom('fetch_runs').selectAll().orderBy('id').execute();
    assert.deepEqual(rows.map(row => [row.status, row.attempts]), [
      ['cancelled', 0n], ['cancelled', 1n], ['running', 1n], ['running', 1n],
    ]);
    for (const row of rows.slice(0, 2)) {
      assert.ok(row.finished_at);
      assert.deepEqual([row.claimed_by, row.claim_token, row.lease_until, row.error], [null, null, null, null]);
    }
    assert.equal(rows[2]!.claim_token, 'old');
    assert.equal(await jobs.claimNext('fetch_run', 'next', 60000), null);
    const health = await database.selectFrom('shops').select(['last_error', 'fetch_backoff_level']).execute();
    assert.ok(health.every(shop => shop.last_error === null && shop.fetch_backoff_level === 0));
  });

  test('a list source unbound after claim is cancelled only by the current lease', async () => {
    const shop = await shops.upsert({ name: 'Shop', platform: 'test', protocol: 'catalog-json-v1', url: 'https://timeout.example/', enabled: true });
    await shops.enqueueRefresh([shop.id]);
    const jobs = new JobsRepository(database);
    const job = await jobs.claimNext('fetch_run', 'catalog-test', 120000);
    assert.ok(job);
    const unbound = await database.updateTable('shops').set({ protocol: null }).where('id', '=', shop.id).returningAll().executeTakeFirstOrThrow();
    const handler = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => assert.fail('unexpected request') });
    await assert.rejects(handler({ ...job, row: { ...job.row, claim_token: 'stale' } }), /lease expired/);
    await handler(job);
    await jobs.complete('fetch_run', job.id, job.claimed_by, String(job.row.claim_token));
    const row = await database.selectFrom('fetch_runs').select(['status', 'claim_token', 'error']).where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.deepEqual(row, { status: 'cancelled', claim_token: null, error: null });
    assert.deepEqual(await shops.findById(shop.id), unbound);
  });

  test('obsolete verification tasks are cancelled under the current lease without fetching', async () => {
    const shop = await shops.upsert({ name: 'Shop', platform: 'test', protocol: 'catalog-json-v1', url: 'https://shop.example/', enabled: true });
    await database.insertInto('fetch_runs').values({ shop_id: shop.id, started_at: new Date(), task_type: 'settlement', status: 'queued' }).execute();
    const jobs = new JobsRepository(database);
    const job = await jobs.claimNext('fetch_run', 'catalog-test', 120000);
    assert.ok(job);
    const handler = createCrawlerHandler(database, new ProductsRepository(database), { fetchFactory: () => assert.fail('unexpected request') });
    await assert.rejects(handler({ ...job, row: { ...job.row, claim_token: 'stale' } }), /lease expired/);
    await handler(job);
    await jobs.complete('fetch_run', job.id, job.claimed_by, String(job.row.claim_token));
    const row = await database.selectFrom('fetch_runs').select(['status', 'claim_token']).where('id', '=', job.id).executeTakeFirstOrThrow();
    assert.deepEqual(row, { status: 'cancelled', claim_token: null });
  });

  test('pending pages never load or approve the complete submission and shop collections', async () => {
    await sql`insert into shops(platform, url, name, rating_manifest)
      select 'audit', 'https://audit-shop-' || n || '.example/', 'Shop ' || n,
        jsonb_build_object('units', jsonb_build_array(jsonb_build_object('unitId', n::text, 'hash', repeat('a', 64))))
      from generate_series(1, 30) n`.execute(database);
    await sql`insert into shop_submissions(platform, url, name, status)
      select 'audit', 'https://audit-submission-' || n || '.example/', 'Submission ' || n, 'pending'
      from generate_series(1, 200) n`.execute(database);
    const before = await database.selectFrom('shop_submissions').selectAll().orderBy('id').execute();
    const beforeShops = await database.selectFrom('shops').selectAll().orderBy('id').execute();
    const pendingBatches: number[] = [];
    const shopBatches: number[] = [];
    const measured = database.withPlugin({
      transformQuery: args => args.node,
      async transformResult(args) {
        const rows = args.result.rows;
        if (rows[0] && 'status' in rows[0] && 'url' in rows[0]) pendingBatches.push(rows.length);
        if (rows[0] && 'rating_manifest' in rows[0]) shopBatches.push(rows.length);
        return args.result;
      },
    });
    const service = new ShopSubmissionsService(new ShopSubmissionsRepository(measured), new ShopsRepository(measured), detector());
    const first = await service.listPending(1, 1);
    const second = await service.listPending(2, 1);
    assert.ok(pendingBatches.every(size => size <= 1), `page limit must bound submission reads: ${pendingBatches}`);
    assert.deepEqual(shopBatches, [], 'reading pending pages must not load shop payloads');
    assert.equal(first.total, 200);
    assert.equal(second.total, 200);
    assert.equal(first.items.length, 1);
    assert.equal(second.items.length, 1);
    assert.notEqual(first.items[0]!.id, second.items[0]!.id);
    assert.deepEqual(await database.selectFrom('shop_submissions').selectAll().orderBy('id').execute(), before);
    assert.deepEqual(await database.selectFrom('shops').selectAll().orderBy('id').execute(), beforeShops);
  });

  test('a transaction creating one URL does not block another URL', async () => {
    const url = 'https://first-concurrent.example/';
    let release!: () => void, inserted!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { inserted = resolve; });
    const held = database.withPlugin({
      transformQuery: args => args.node,
      async transformResult(args) {
        if (args.result.rows.some(row => row.url === url && row.status === 'pending')) {
          inserted();
          await gate;
        }
        return args.result;
      },
    });
    const first = new ShopSubmissionsService(new ShopSubmissionsRepository(held), shops, detector())
      .create({ name: 'First', url });
    try {
      await Promise.race([ready, first.then(() => assert.fail('first transaction must remain open'))]);
      const second = await new ShopSubmissionsService(submissions, shops, detector())
        .create({ name: 'Second', url: 'https://second-concurrent.example/' });
      assert.equal(second.status, 'pending');
    } finally {
      release();
      await first;
    }
    assert.equal((await database.selectFrom('shop_submissions').select('id').execute()).length, 2);
  });

  test('a registered host stays pending until an administrator approves the verified catalog', async context => {
    const hosts = platforms[0]!.hosts;
    hosts.push('store.example');
    context.after(() => { hosts.pop(); });
    const service = new ShopSubmissionsService(submissions, shops, detector());
    const submission = await service.create({ name: 'Store', platform: 'Display', url: 'https://store.example/' });
    assert.equal(submission.status, 'pending');
    assert.equal(submission.shop_id, null);
    await service.detect(submission.id);
    assert.equal((await database.selectFrom('shops').select('id').execute()).length, 0);
    assert.deepEqual(await database.selectFrom('fetch_runs').select('id').execute(), []);
    const approved = await service.review(submission.id, 'approve', 'admin');
    assert.equal(approved.reviewer, 'admin');
    const row = await database.selectFrom('shops').select(['protocol', 'platform', 'enabled']).executeTakeFirstOrThrow();
    assert.deepEqual(row, { protocol: 'catalog-json-v1', platform: 'Display', enabled: true });
    assert.deepEqual(await database.selectFrom('fetch_runs').select('shop_id').execute(), [{ shop_id: approved.shop_id }]);
  });

  test('approval atomically binds a protocol and concurrent review creates only one shop', async () => {
    const pending = await seedSubmission({ name: '示例店', platform: '用户填写的平台名', url: 'https://new-shop.example/' });
    const service = new ShopSubmissionsService(submissions, shops, detector());
    const outcomes = await Promise.allSettled([service.review(pending.id, 'approve', 'admin'), service.review(pending.id, 'approve', 'other')]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    const rows = await database.selectFrom('shops').selectAll().execute();
    assert.equal(rows.length, 1); assert.equal(rows[0].protocol, 'catalog-json-v1');
    assert.equal(rows[0].platform, '用户填写的平台名');
    assert.equal((await submissions.findById(pending.id))?.shop_id, rows[0].id);
    assert.equal((await database.selectFrom('fetch_runs').selectAll().execute()).length, 1);
  });

  test('failed detection leaves a submission pending without any shop or fetch task', async () => {
    const pending = await seedSubmission({ name: '未知店', platform: '', url: 'https://unknown.example/' });
    const unavailable = new ProtocolDetectionService({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], fetchImpl: async () => new Response(null, { status: 503 }) });
    await assert.rejects(new ShopSubmissionsService(submissions, shops, unavailable).review(pending.id, 'approve', 'admin'), { code: 'SHOP_PROTOCOL_UNVERIFIED' });
    assert.equal((await submissions.findById(pending.id))?.status, 'pending');
    assert.equal((await database.selectFrom('shops').selectAll().execute()).length, 0);
    assert.equal((await database.selectFrom('fetch_runs').selectAll().execute()).length, 0);
  });

  test('pending pages do not lock submissions under manual review', async () => {
    const pending = await seedSubmission({ name: 'Under review', platform: '', url: 'https://manual-review.example/' });
    let release!: () => void, locked!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { locked = resolve; });
    const manual = submissions.approve(pending.id, 'admin', async (row, transaction) => {
      locked(); await gate;
      return shops.upsert({ name: row.name, platform: row.platform, url: row.url, protocol: 'catalog-json-v1', enabled: true }, transaction);
    });
    await ready;
    try {
      assert.equal((await new ShopSubmissionsService(submissions, shops, detector()).listPending(1, 100)).total, 1);
    } finally { release(); await manual; }
    assert.equal((await submissions.findById(pending.id))?.reviewer, 'admin');
    assert.equal((await database.selectFrom('shops').selectAll().execute()).length, 1);
  });

  async function crawlBoundShop(fetchImpl: typeof fetch = fetchProducts, protocol = 'catalog-json-v1', url = 'https://new-shop.example/', crawlKey?: string) {
    const shop = await shops.upsert({ name: 'Public', platform: '任意展示名', protocol, url, enabled: true, ...(crawlKey ? { crawlKey } : {}) });
    await shops.enqueueRefresh([shop.id]);
    const job = await new JobsRepository(database).claimNext('fetch_run', 'protocol-test', 120000);
    assert.ok(job);
    const handler = createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: createRunFetchFactory({
        limiter: { acquire: async () => {}, pause: async () => {} } as any,
        pool: { acquire: async (_signal: AbortSignal, _preferred: unknown, admit: () => Promise<void>) => {
          await admit();
          return { proxyUrl: null, release() {}, reportSuccess() {}, reportFailure() {} };
        } } as any,
        fetchImpl: fetchImpl as any,
      }),
      publicFetchFactory: async (_proxy: unknown, options: any) => ({ fetch: options.fetchImpl, close: async () => {} }),
    } as any);
    const jobs = new JobsRepository(database);
    try {
      await handler(job);
      await jobs.complete('fetch_run', job.id, job.claimed_by, String(job.row.claim_token));
    } catch (error) {
      await jobs.fail('fetch_run', job.id, job.claimed_by, String(error), { claimToken: String(job.row.claim_token) });
      throw error;
    }
    return shop;
  }

  test('complete crawls only record sales inputs and unchanged snapshots do not queue ratings', async () => {
    const shop = await crawlBoundShop();
    const read = () => database.selectFrom('shops').select(['rating_revision', 'shop_rating', 'rating_manifest'])
      .where('id', '=', shop.id).executeTakeFirstOrThrow();
    const before = await read();
    await sql`delete from catalog_projection_changes where shop_id = ${shop.id}`.execute(database);
    await crawlBoundShop();
    assert.deepEqual(await read(), before);
    assert.equal((await sql`select id from catalog_projection_changes where shop_id = ${shop.id}`.execute(database)).rows.length, 0);
    assert.doesNotMatch(JSON.stringify(before.shop_rating), /"score":/);
    await crawlBoundShop(async () => Response.json(feedPage({ items: [feedItem({ sales: 12 })] })));
    assert.equal((await read()).rating_revision, before.rating_revision + 1n);
    assert.equal((await sql`select id from catalog_projection_changes where shop_id = ${shop.id}`.execute(database)).rows.length, 1);
  });

  test('large offer batches commit together and release the write slot on a later failure', async () => {
    const shop = await shops.upsert({ name: 'Large', platform: 'test', protocol: 'catalog-json-v1',
      url: 'https://large.example/', enabled: true });
    await shops.enqueueRefresh([shop.id]);
    const job = await new JobsRepository(database).claimNext('fetch_run', 'large', 120000);
    assert.ok(job);
    let batches = 0, releases = 0, publications = 0;
    const guarded = database.withPlugin({
      transformQuery({ node }) {
        if (node.kind === 'RawNode' && node.sqlFragments[0]?.startsWith('insert into pg_temp.crawl_stage') && ++batches === 2) {
          throw new Error('last batch rejected');
        }
        if (node.kind === 'InsertQueryNode' && node.into?.table.identifier.name === 'offers' && ++publications === 1) {
          throw new Error('publication rejected');
        }
        return node;
      },
      async transformResult({ result }) { return result; },
    });
    const handler = createCrawlerHandler(guarded, new ProductsRepository(guarded), {
      fetchFactory: () => async () => assert.fail(),
      acquireWrite: async count => { assert.equal(count, 501); return () => { releases++; }; },
      collect: async () => ({ blocked: new Set(), outcomes: new Map(), completeList: Array.from({ length: 501 },
        (_, index) => ({ externalId: String(index), name: `Item ${index}`, price: '1.00', inStock: true,
          url: `${shop.url}${index}` })) }),
    });
    await assert.rejects(handler(job), /last batch rejected/);
    assert.equal(releases, 1);
    assert.equal((await database.selectFrom('offers').select('id').execute()).length, 0);
    assert.equal((await database.selectFrom('products').select('id').execute()).length, 0);
    assert.equal(publications, 0);
    await assert.rejects(handler(job), /publication rejected/);
    assert.equal((await database.selectFrom('products').select('id').execute()).length, 0);
    await handler(job);
    assert.equal(releases, 3);
    assert.equal(batches, 6);
    assert.equal(publications, 2);
    assert.equal((await database.selectFrom('offers').select('id').where('is_stale', '=', false).execute()).length, 501);
    await shops.enqueueRefresh([shop.id]);
    const next = await new JobsRepository(database).claimNext('fetch_run', 'second', 120000);
    assert.ok(next);
    const before = await database.selectFrom('offers').select(['id', sql<string>`xmin::text`.as('version')]).orderBy('id').execute();
    await createCrawlerHandler(database, new ProductsRepository(database), {
      fetchFactory: () => async () => assert.fail(),
      collect: async () => ({ blocked: new Set(), outcomes: new Map(), completeList: Array.from({ length: 500 },
        (_, index) => ({ externalId: String(index), name: `Item ${index}`, price: '1.00', inStock: true, url: `${shop.url}${index}` })),
        unchangedOffers: async (transaction, offers, ids) => {
          assert.ok(transaction.isTransaction);
          return new Set(offers.map(offer => ids.get(offer.idempotency_key)!));
        } }),
    })(next);
    const active = await database.selectFrom('offers').select(['id', sql<string>`xmin::text`.as('version')])
      .where('is_stale', '=', false).orderBy('id').execute();
    assert.equal(active.length, 500);
    assert.deepEqual(active, before.filter(row => active.some(offer => offer.id === row.id)));
  });

  test('quote-only snapshots do not rewrite products or wait on another shop’s name lock', async () => {
    const read = () => database.selectFrom('products').select(['id', 'name', sql<string>`xmin::text`.as('version')]).executeTakeFirstOrThrow();
    await crawlBoundShop();
    await crawlBoundShop();
    const before = await read();
    const blocker = await admin.connect();
    try {
      await blocker.query('begin');
      await blocker.query(`select pg_advisory_xact_lock(hashtextextended('product-name:' || lower($1), 0))`, [before.name]);
      const timer = setTimeout(() => void blocker.query('rollback'), 2500);
      try {
        await crawlBoundShop(async () => Response.json(feedPage({ items: [feedItem({ price: '13.50' })] })));
        assert.deepEqual(await read(), before);
        assert.equal((await blocker.query('select count(*)::int as count from pg_locks where pid=pg_backend_pid() and locktype=\'advisory\'')).rows[0].count, 1);
      } finally { clearTimeout(timer); }
    } finally { await blocker.query('rollback'); blocker.release(); }
    const offer = await database.selectFrom('offers').select('price').where('product_id', '=', before.id).executeTakeFirstOrThrow();
    assert.equal(Number(offer.price), 13.5);
    await crawlBoundShop(async () => Response.json(feedPage({ items: [feedItem({ name: 'Renamed' })] })));
    assert.equal((await read()).name, 'Renamed');
  });

  test('mixed snapshots lock only changed names and preserve the other products', async () => {
    const crawl = (name: string) => crawlBoundShop(async () => Response.json(feedPage({ total: 2,
      items: [feedItem(), feedItem({ id: 'second', name, url: 'https://shop.example/products/2' })] })));
    await crawl('Original');
    await crawl('Original');
    const read = () => database.selectFrom('products').select(['name', sql<string>`xmin::text`.as('version')])
      .where('name', '=', feedItem().name).executeTakeFirstOrThrow();
    const before = await read();
    const blocker = await admin.connect();
    try {
      await blocker.query('begin');
      await blocker.query(`select pg_advisory_xact_lock(hashtextextended('product-name:' || lower($1), 0))`, [before.name]);
      const timer = setTimeout(() => void blocker.query('rollback'), 2500);
      try {
        await crawl('Renamed');
        assert.deepEqual(await read(), before);
        assert.equal((await blocker.query(`select count(*)::int as count from pg_locks where pid=pg_backend_pid() and locktype='advisory'`)).rows[0].count, 1);
      } finally { clearTimeout(timer); }
    } finally { await blocker.query('rollback'); blocker.release(); }
    assert.ok(await database.selectFrom('products').select('id').where('name', '=', 'Renamed').executeTakeFirst());
  });

  test('merchant keys remain encrypted through submission, approval and revocation', async t => {
    const previous = process.env.CRAWLER_KEY_ENCRYPTION_KEY;
    process.env.CRAWLER_KEY_ENCRYPTION_KEY = '7'.repeat(64);
    t.after(() => {
      if (previous === undefined) delete process.env.CRAWLER_KEY_ENCRYPTION_KEY;
      else process.env.CRAWLER_KEY_ENCRYPTION_KEY = previous;
    });
    const key = 'merchant_readonly_key_test', url = 'https://authorized.example/';
    const protocols = new ProtocolDetectionService({
      lookup: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchImpl: async (_input, init) => {
        assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${key}`);
        return Response.json(feedPage());
      },
    });
    const service = new ShopSubmissionsService(submissions, shops, protocols);
    const response = await new ShopSubmissionsController(service).create({ name: 'Authorized', url, crawlKey: key });
    assert.deepEqual(Object.keys(response).sort(), ['id', 'status']);
    const pending = await submissions.findById(BigInt(response.id));
    assert.ok(pending?.crawl_key_ciphertext && !pending.crawl_key_ciphertext.includes(key));
    const adminResponse = await new AdminShopSubmissionsController(service).list({ page: 1, pageSize: 10 });
    assert.ok(!JSON.stringify(adminResponse).includes(pending.crawl_key_ciphertext));
    const approved = await service.review(pending.id, 'approve', 'test');
    assert.equal(approved.crawl_key_ciphertext, null);
    const shop = await shops.findById(approved.shop_id!);
    assert.ok(shop);
    assert.equal(shop.protocol, 'catalog-json-v1');
    assert.equal(decryptCrawlKey(shop.crawl_key_ciphertext, url), key);
    await assert.rejects(shops.upsert({ name: shop.name, platform: shop.platform, url, protocol: 'unsupported', enabled: true }), { code: 'SHOP_EXISTS' });
    assert.equal((await shops.findById(shop.id))!.protocol, 'catalog-json-v1');
    const shopsService = new ShopsService(shops, protocols);
    const publicShape = await new ShopsController(shopsService).get(String(shop.id));
    assert.ok(!JSON.stringify(publicShape).includes(key));
    assert.ok(!JSON.stringify(publicShape).includes(shop.crawl_key_ciphertext!));
    await shopsService.update(shop.id, { crawlKey: '' });
    assert.equal((await shops.findById(shop.id))!.crawl_key_ciphertext, null);
    const rejected = await service.create({ name: 'Reject', url: 'https://reject.example/', crawlKey: key });
    assert.equal((await service.review(rejected.id, 'reject', 'test')).crawl_key_ciphertext, null);
  });

  test('credentialed snapshots survive page failures and reject credentials rotated in flight', async t => {
    const previous = process.env.CRAWLER_KEY_ENCRYPTION_KEY;
    process.env.CRAWLER_KEY_ENCRYPTION_KEY = '7'.repeat(64);
    t.after(() => {
      if (previous === undefined) delete process.env.CRAWLER_KEY_ENCRYPTION_KEY;
      else process.env.CRAWLER_KEY_ENCRYPTION_KEY = previous;
    });
    const key = 'merchant_readonly_key_test', url = 'https://authorized.example/';
    const fetchImpl: typeof fetch = async (_input, init) => {
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${key}`);
      return Response.json(feedPage());
    };
    const shop = await crawlBoundShop(fetchImpl, 'catalog-json-v1', url, key);
    const before = await database.selectFrom('products').selectAll().where('shop_id', '=', shop.id).execute();
    assert.equal(before.length, 1);
    assert.equal(before[0]!.external_id, 'product-1:monthly');
    await assert.rejects(crawlBoundShop(async input => {
      const page = Number(new URL(String(input)).searchParams.get('page'));
      if (page === 2) return new Response(null, { status: 503 });
      return Response.json(feedPage({ pageSize: 1, total: 2, totalPages: 2, items: [feedItem({ id: 'new' })] }));
    }, 'catalog-json-v1', url), /HTTP 503/);
    assert.deepEqual(await database.selectFrom('products').selectAll().where('shop_id', '=', shop.id).execute(), before);
    await assert.rejects(crawlBoundShop(async () => {
      await database.updateTable('shops').set({ crawl_key_ciphertext: encryptCrawlKey('replacement_readonly_key', url) }).where('id', '=', shop.id).execute();
      return Response.json(feedPage({ items: [feedItem({ id: 'new' })] }));
    }, 'catalog-json-v1', url), /source changed/);
    assert.deepEqual(await database.selectFrom('products').selectAll().where('shop_id', '=', shop.id).execute(), before);
  });

  test('USD standard catalogs persist the lowest channel price without leaking keys', async t => {
    const previous = process.env.CRAWLER_KEY_ENCRYPTION_KEY;
    process.env.CRAWLER_KEY_ENCRYPTION_KEY = '7'.repeat(64);
    t.after(() => {
      if (previous === undefined) delete process.env.CRAWLER_KEY_ENCRYPTION_KEY;
      else process.env.CRAWLER_KEY_ENCRYPTION_KEY = previous;
    });
    let fxCalls = 0;
    const key = 'merchant_readonly_key_test';
    const shop = await crawlBoundShop(async (input, init) => {
      if (String(input) === FX_URL) {
        fxCalls++;
        assert.equal(new Headers(init?.headers).get('authorization'), null);
        return Response.json({ cny: { usd: 0.125 } });
      }
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${key}`);
      return Response.json(feedPage({ currency: 'USD', items: [
        feedItem({ price: '10.00', minPurchase: 3,
          paymentChannels: [{ id: 'card', name: 'Card', fee: '0.50' }, { id: 'wallet', name: 'Wallet', fee: '1.00' }] }),
      ] }));
    }, 'catalog-json-v1', 'https://usd-feed.example/', key);
    assert.equal(fxCalls, 1);
    const product = await database.selectFrom('products').selectAll().where('shop_id', '=', shop.id).executeTakeFirstOrThrow();
    assert.equal((product.source_data as any).price, '10.00');
    assert.equal((product.source_data as any).currency, 'USD');
    const offer = await database.selectFrom('offers').selectAll().where('product_id', '=', product.id).executeTakeFirstOrThrow();
    assert.equal(Number(offer.price), 80);
    assert.equal(Number(offer.stock_quantity), 3);
    assert.equal(Number(offer.sold_count), 86);
    assert.equal(Number(offer.settlement_total_amount), 252);
    assert.match(offer.settlement_payment_method!, /Card/);
    assert.equal(Number(offer.settlement_quantity), 3);
    assert.equal(offer.settlement_kind, 'estimated');
  });

});
