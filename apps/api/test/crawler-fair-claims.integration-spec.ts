import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { crawlerProxyAdmission } from '../src/workers/crawler.worker.js';

describe('host-fair fetch claims', () => {
  let database: Kysely<DatabaseSchema>;
  let admin: Pool;
  let pool: Pool;
  let repository: JobsRepository;
  const schema = `fair_claims_${randomUUID().replaceAll('-', '')}`;
  const previousHostConcurrency = process.env.CRAWLER_HOST_CONCURRENCY;

  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    process.env.CRAWLER_HOST_CONCURRENCY = '2';
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    process.env.PG_SCHEMA = schema;
    pool = new Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path="${schema}",public`,
      max: 8,
    });
    database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
    await migrateToLatest(database);
    repository = new JobsRepository(database);
  });

  beforeEach(async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '2';
    await database.deleteFrom('fetch_runs').execute();
    await database.deleteFrom('shops').execute();
  });

  after(async () => {
    await database?.destroy();
    await admin?.query(`drop schema if exists "${schema}" cascade`);
    await admin?.end();
    delete process.env.PG_SCHEMA;
    if (previousHostConcurrency === undefined) delete process.env.CRAWLER_HOST_CONCURRENCY;
    else process.env.CRAWLER_HOST_CONCURRENCY = previousHostConcurrency;
  });

  async function shop(url: string) {
    return (await database.insertInto('shops').values({
      platform: 'test', url: `${url}/${randomUUID()}`, name: randomUUID(),
    }).returning('id').executeTakeFirstOrThrow()).id;
  }

  async function task(shopId: bigint, taskType: 'list' | 'settlement' = 'list', age = 60_000) {
    return database.insertInto('fetch_runs').values({
      shop_id: shopId, task_type: taskType, status: 'queued',
      started_at: new Date(), available_at: new Date(Date.now() - age),
    }).returningAll().executeTakeFirstOrThrow();
  }

  async function burst(host: string, count: number, taskType: 'list' | 'settlement' = 'list', age = 60_000) {
    const rows = [];
    for (let i = 0; i < count; i++) rows.push(await task(await shop(host), taskType, age));
    return rows;
  }

  test('old host-A bursts cannot exclude host B or fill all 30 slots', async () => {
    const older = await burst('https://a.invalid', 35);
    const newer = await burst('https://b.invalid', 3, 'list', 30_000);
    const claims = await repository.claimAvailable('fetch', 'fair-worker', 30);
    assert.equal(claims.length, 4);
    assert.equal(claims.filter(claim => older.some(row => row.id === claim.id)).length, 2);
    assert.equal(claims.filter(claim => newer.some(row => row.id === claim.id)).length, 2);
  });

  test('route capacity includes running tasks and never raises the configured host limit', async () => {
    await burst('https://wzyp.cn', 5);
    let capacity = 1;
    const isolated = new JobsRepository(database);
    isolated.setFetchAdmission(crawlerProxyAdmission({ hasReadyEndpoint: () => true,
      taskLimit: platform => platform === 'liandong' ? capacity : 0 }, {}));
    assert.equal((await isolated.claimAvailable('fetch', 'first', 5)).length, 1);
    assert.equal((await isolated.claimAvailable('fetch', 'second', 5)).length, 0);
    capacity = 10;
    assert.equal((await isolated.claimAvailable('fetch', 'second', 5)).length, 1);
  });

  test('proxy admission leaves unavailable routes queued while independent storefronts continue', async () => {
    const native = await task(await shop('https://wzyp.cn'));
    const pinned = await task(await shop('https://store.invalid'));
    await database.updateTable('shops').set({ protocol: 'xingbao' }).where('id', '=', pinned.shop_id).execute();
    let ready = false;
    const isolated = new JobsRepository(database);
    isolated.setFetchAdmission(crawlerProxyAdmission({ hasReadyEndpoint: () => ready },
      { publicProxyUrl: 'http://main.invalid', selfHostedProxyUrl: 'http://independent.invalid' }));
    assert.deepEqual((await isolated.claimAvailable('fetch', 'independent', 10)).map(row => row.id), [pinned.id]);
    const queued = await database.selectFrom('fetch_runs').selectAll().where('id', '=', native.id).executeTakeFirstOrThrow();
    assert.equal(queued.status, 'queued');
    assert.equal(queued.attempts, 0n);
    ready = true;
    assert.deepEqual((await isolated.claimAvailable('fetch', 'recovered', 10)).map(row => row.id), [native.id]);
  });

  test('public storefront admission checks its pinned proxy instead of another healthy endpoint', async () => {
    const native = await task(await shop('https://wzyp.cn'));
    const pinned = await task(await shop('https://store.invalid'));
    await database.updateTable('shops').set({ protocol: 'xingbao' }).where('id', '=', pinned.shop_id).execute();
    const isolated = new JobsRepository(database);
    isolated.setFetchAdmission(crawlerProxyAdmission({ hasReadyEndpoint: proxy => proxy === undefined },
      { publicProxyUrl: 'http://cooling.invalid' }));
    assert.deepEqual((await isolated.claimAvailable('fetch', 'ready-native', 10)).map(row => row.id), [native.id]);
    assert.equal((await database.selectFrom('fetch_runs').select('attempts').where('id', '=', pinned.id)
      .executeTakeFirstOrThrow()).attempts, 0n);
  });

  test('one head per host is admitted before a second slot on an older host', async () => {
    await burst('https://a.invalid', 10);
    const newer = await burst('https://b.invalid', 2, 'list', 30_000);
    const claims = await repository.claimAvailable('fetch', 'fair-worker', 2);
    assert.equal(claims.length, 2);
    assert.equal(claims.filter(claim => newer.some(row => row.id === claim.id)).length, 1);
  });

  test('independent concurrent claimers share normalized host caps', async () => {
    await burst('https://CAP.invalid:443', 6);
    await burst('https://cap.invalid', 6);
    const batches = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      new JobsRepository(database).claimAvailable('fetch', `worker-${index}`, 1)));
    assert.equal(batches.flat().length, 2);
    assert.equal(new Set(batches.flat().map(claim => claim.id)).size, 2);
    assert.equal((await repository.claimAvailable('fetch', 'later-worker', 30)).length, 0);
  });

  test('default HTTP ports share a cap while non-default ports remain independent', async () => {
    await burst('http://CAP.invalid:80', 3);
    await burst('http://cap.invalid', 3);
    const separate = await burst('http://cap.invalid:8080', 3);
    const claims = await repository.claimAvailable('fetch', 'ports-worker', 30);
    assert.equal(claims.length, 4);
    assert.equal(claims.filter(claim => separate.some(row => row.id === claim.id)).length, 2);
  });

  test('a shop cannot run list and settlement tasks together, including across claimers', async () => {
    const id = await shop('https://same-shop.invalid');
    const list = await task(id);
    const settlement = await task(id, 'settlement', 30_000);
    await task(id, 'list', 20_000);
    const claims = (await Promise.all([
      repository.claimAvailable('fetch', 'worker-a', 30),
      repository.claimAvailable('fetch', 'worker-b', 30),
    ])).flat();
    assert.deepEqual(claims.map(claim => claim.id), [list.id]);
    await repository.complete('fetch_run', list.id, claims[0]!.claimed_by, String(claims[0]!.row.claim_token));
    assert.equal((await repository.claimNext('fetch_run', 'worker-c', 5000))?.id, settlement.id);
  });

  test('16688 domain aliases share concurrency across simultaneous worker claims', async () => {
    await burst('https://www.16688.store', 3);
    await burst('https://www.16688.com.cn', 3);
    const claims = (await Promise.all([
      repository.claimAvailable('fetch', 'alias-a', 30),
      repository.claimAvailable('fetch', 'alias-b', 30),
    ])).flat();
    assert.equal(claims.length, 2);
    assert.equal((await repository.claimAvailable('fetch', 'alias-c', 30)).length, 0);
  });

  test('list and settlement heads share admission within a batch', async () => {
    await burst('https://types.invalid', 8);
    const settlements = await burst('https://types.invalid', 4, 'settlement', 30_000);
    const claims = await repository.claimAvailable('fetch', 'types-worker', 2);
    assert.equal(claims.length, 2);
    assert.equal(claims.filter(claim => settlements.some(row => row.id === claim.id)).length, 1);
  });

  test('settlement claims spend the first slot on the earliest deadline rather than the oldest enqueue', async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '1';
    const earlyQueue = await task(await shop('https://deadline.invalid'), 'settlement', 600_000);
    const overdue = await task(await shop('https://deadline.invalid'), 'settlement', 60_000);
    const at = Date.now();
    for (const [row, dueAt] of [[earlyQueue, at + 240_000], [overdue, at - 600_000]] as const) {
      await database.updateTable('fetch_runs').set({ settlement_payload: jsonb({
        products: [{ productId: '1', dueAt: new Date(dueAt).toISOString() }],
      }) }).where('id', '=', row.id).execute();
    }
    assert.equal((await repository.claimNext('fetch_run', 'deadline-first', 30_000))?.id, overdue.id);
  });

  test('legacy or invalid settlement deadlines retain FIFO fallback and never block claims', async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '1';
    const old = await task(await shop('https://legacy-deadline.invalid'), 'settlement', 600_000);
    const next = await task(await shop('https://legacy-deadline.invalid'), 'settlement', 60_000);
    await database.updateTable('fetch_runs').set({ settlement_payload: jsonb({ products: [{ dueAt: 'invalid' }] }) })
      .where('id', '=', next.id).execute();
    assert.equal((await repository.claimNext('fetch_run', 'legacy-first', 30_000))?.id, old.id);
  });

  test('type admission accounts for running work across successive claims', async () => {
    await burst('https://types.invalid', 8);
    const settlements = await burst('https://types.invalid', 4, 'settlement', 30_000);
    const first = await repository.claimNext('fetch_run', 'list-worker', 5000);
    assert.equal(first?.row.task_type, 'list');
    const second = await repository.claimNext('fetch_run', 'settlement-worker', 5000);
    assert.ok(settlements.some(row => row.id === second?.id));
  });

  test('type fairness can select a newer type head from the same pending shop', async () => {
    const active = await task(await shop('https://types.invalid'));
    await repository.claimNext('fetch_run', 'list-worker', 5000);
    const id = await shop('https://types.invalid');
    await task(id);
    const settlement = await task(id, 'settlement', 30_000);
    assert.equal((await repository.claimNext('fetch_run', 'next-worker', 5000))?.id, settlement.id);
    assert.notEqual(active.id, settlement.id);
  });

  test('expired and null leases recover with fencing, attempts and lease failure counters', async () => {
    const expired = await task(await shop('https://recover.invalid'));
    const legacy = await task(await shop('https://recover.invalid'));
    await database.updateTable('fetch_runs').set({
      status: 'running', claimed_by: 'old-worker', claim_token: 'old-token', attempts: 3n,
      lease_until: new Date(Date.now() - 1000),
      crawl_metrics: jsonb({ version: 1, leaseFailures: 2 }),
    }).where('id', '=', expired.id).execute();
    await database.updateTable('fetch_runs').set({
      status: 'running', claimed_by: 'legacy-worker', lease_until: null,
    }).where('id', '=', legacy.id).execute();
    await task(expired.shop_id, 'settlement', 30_000);
    const claims = await repository.claimAvailable('fetch', 'recovery-worker', 30);
    assert.equal(claims.length, 2);
    const recovered = claims.find(claim => claim.id === expired.id)!;
    assert.equal(recovered.attempts, 4n);
    assert.notEqual(recovered.row.claim_token, 'old-token');
    assert.deepEqual(recovered.row.crawl_metrics, { version: 1, leaseFailures: 3 });
    assert.deepEqual(claims.find(claim => claim.id === legacy.id)?.row.crawl_metrics, { version: 1, leaseFailures: 1 });
    await assert.rejects(repository.complete('fetch_run', expired.id, 'old-worker', 'old-token'), /lease|owner/i);
  });

  test('future work is not claimable and configured host caps are honored', async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '1';
    await task(await shop('https://future.invalid'), 'list', -60_000);
    const due = await burst('https://due.invalid', 4);
    const claims = await repository.claimAvailable('fetch', 'bounded-worker', 30);
    assert.deepEqual(claims.map(claim => claim.id), [due[0]!.id]);
  });

  test('admission prepares once and rejects invalid shares before claiming', async () => {
    const jobs = new JobsRepository(database);
    await burst('https://example.invalid', 2);
    let calls = 0;
    jobs.setFetchAdmission(() => true, {
      prepare: async db => { assert.equal(db, database); calls++; },
      share: () => { assert.equal(calls, 1); return NaN; },
    });
    await assert.rejects(jobs.claimAvailable('fetch', 'batch', 2), /invalid task share/);
    assert.equal((await repository.claimAvailable('fetch', 'batch', 2)).length, 2);
  });

  test('each busy domain shares four slots equally between lists and settlement', async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '4';
    await burst('https://weighted.invalid', 8, 'list');
    await burst('https://weighted.invalid', 8, 'settlement');
    const claims = await repository.claimAvailable('fetch', 'weighted-worker', 4);
    assert.equal(claims.filter(row => row.row.task_type === 'list').length, 2);
    assert.equal(claims.filter(row => row.row.task_type === 'settlement').length, 2);
  });

  test('task shares are domain-local even when another domain is using borrowed settlement slots', async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '4';
    await burst('https://other-type.invalid', 4, 'settlement');
    assert.equal((await repository.claimAvailable('fetch', 'other-type-worker', 4)).length, 4);
    await burst('https://own-share.invalid', 8, 'list');
    await burst('https://own-share.invalid', 8, 'settlement');
    const claims = await repository.claimAvailable('fetch', 'own-share-worker', 4);
    assert.equal(claims.filter(row => row.row.task_type === 'list').length, 2);
    assert.equal(claims.filter(row => row.row.task_type === 'settlement').length, 2);
  });

  test('eight slots per large platform admit sixteen tasks with balanced verification and no same-shop overlap', async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '8';
    const groups: Set<bigint>[] = [];
    for (const host of ['https://wzyp.cn', 'https://www.16688.store']) {
      for (const type of ['list', 'settlement'] as const) {
        groups.push(new Set((await burst(host, 12, type)).map(row => row.id)));
      }
    }
    const claims = await repository.claimAvailable('fetch', 'capacity-worker', 30);
    assert.equal(claims.length, 16);
    assert.equal(new Set(claims.map(row => String(row.row.shop_id))).size, 16);
    for (const group of groups) assert.equal(claims.filter(row => group.has(row.id)).length, 4);
    assert.equal((await repository.claimAvailable('fetch', 'overflow-worker', 30)).length, 0);
    const released = claims.find(row => row.row.task_type === 'settlement')!;
    await repository.complete('fetch_run', released.id, released.claimed_by, String(released.row.claim_token));
    assert.equal((await repository.claimAvailable('fetch', 'refill-worker', 30)).length, 1);
  });

  for (const type of ['list', 'settlement'] as const) test(`unused ${type === 'list' ? 'settlement' : 'list'} slots can be borrowed then returned`, async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '4';
    await burst('https://borrow.invalid', 8, type);
    const running = await repository.claimAvailable('fetch', 'borrow-worker', 4);
    assert.equal(running.length, 4);
    assert.ok(running.every(row => row.row.task_type === type));
    const opposite = await task(await shop('https://borrow.invalid'), type === 'list' ? 'settlement' : 'list', 30_000);
    const released = running[0]!;
    await repository.complete('fetch_run', released.id, released.claimed_by, String(released.row.claim_token));
    assert.equal((await repository.claimNext('fetch_run', 'returned-slot-worker', 30_000))?.id, opposite.id);
  });

  test('single-slot domains serve an older settlement before newer list work', async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '1';
    const settlement = await task(await shop('https://single-slot.invalid'), 'settlement', 120_000);
    await burst('https://single-slot.invalid', 6, 'list', 60_000);
    assert.equal((await repository.claimNext('fetch_run', 'single-slot-worker', 30_000))?.id, settlement.id);
  });

  test('ready lists prioritize the least recently refreshed shop over enqueue order', async () => {
    process.env.CRAWLER_HOST_CONCURRENCY = '1';
    const recent = await shop('https://freshness.invalid');
    const stale = await shop('https://freshness.invalid');
    await database.updateTable('shops').set({ last_success_at: new Date(Date.now() - 60_000) }).where('id', '=', recent).execute();
    await database.updateTable('shops').set({ last_success_at: new Date(Date.now() - 86_400_000) }).where('id', '=', stale).execute();
    await task(recent, 'list', 120_000);
    const expected = await task(stale, 'list', 60_000);
    const claims = await repository.claimAvailable('fetch', 'fresh-worker', 1);
    assert.deepEqual(claims.map(row => row.id), [expected.id]);
  });

  test('paused domains remain queued without taking a lease while other domains advance', async () => {
    const paused = await task(await shop('https://paused.invalid'));
    const ready = await task(await shop('https://ready.invalid'));
    const until = Date.now() + 60_000;
    const guarded = new JobsRepository(database, undefined, { eval: async () => ['paused.invalid', String(until)] } as never);
    const claims = await guarded.claimAvailable('fetch', 'guarded-worker', 4);
    assert.deepEqual(claims.map(row => row.id), [ready.id]);
    const untouched = await database.selectFrom('fetch_runs').select(['status', 'attempts', 'claimed_by', 'available_at'])
      .where('id', '=', paused.id).executeTakeFirstOrThrow();
    assert.deepEqual(untouched, { status: 'queued', attempts: 0n, claimed_by: null, available_at: new Date(until) });
  });

  test('unavailable admission state fails closed without spending a task attempt', async () => {
    const pending = await task(await shop('https://redis-unavailable.invalid'));
    const guarded = new JobsRepository(database, undefined, { eval: async () => { throw new Error('redis unavailable'); } } as never);
    await assert.rejects(guarded.claimAvailable('fetch', 'closed-worker', 4), /redis unavailable/);
    assert.deepEqual(await database.selectFrom('fetch_runs').select(['status', 'attempts', 'claimed_by'])
      .where('id', '=', pending.id).executeTakeFirstOrThrow(), { status: 'queued', attempts: 0n, claimed_by: null });
  });

  test('locked heads are skipped without blocking claims on other shops', async () => {
    const locked = await task(await shop('https://locked.invalid'));
    const unlocked = await task(await shop('https://unlocked.invalid'));
    const blocker = await pool.connect();
    let claiming: ReturnType<JobsRepository['claimAvailable']> | undefined;
    try {
      await blocker.query('begin');
      await blocker.query('select id from fetch_runs where id = $1 for update', [locked.id]);
      claiming = repository.claimAvailable('fetch', 'skip-worker', 2);
      const outcome = await Promise.race([
        claiming,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 500)),
      ]);
      assert.ok(outcome, 'claim must not wait for a locked fetch row');
      assert.deepEqual(outcome.map(claim => claim.id), [unlocked.id]);
    } finally {
      await blocker.query('rollback');
      blocker.release();
      await claiming;
    }
    assert.equal((await sql<{ status: string }>`select status from fetch_runs where id = ${locked.id}`.execute(database)).rows[0]?.status, 'queued');
  });
});
