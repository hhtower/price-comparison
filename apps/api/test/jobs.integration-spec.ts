import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { type DatabaseSchema } from '../src/database/types.js';
import { migrateToLatest } from '../scripts/migrate.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';

describe('durable job queue leases', () => {
  let pool: Pool;
  let database: Kysely<DatabaseSchema>;
  let schemaName: string;
  let adminPool: Pool;
  let repository: JobsRepository;

  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required for jobs integration tests');
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    schemaName = `jobs_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
    adminPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await adminPool.query(`create schema "${schemaName}"`);
    process.env.PG_SCHEMA = schemaName;
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path="${schemaName}",public`, max: 4 });
    database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
    await migrateToLatest(database);
    repository = new JobsRepository(database);
  });

  after(async () => {
    await database?.destroy();
    await adminPool?.query(`drop schema if exists "${schemaName}" cascade`);
    await adminPool?.end();
  });

  test('expired leases can be reclaimed and stale owners cannot overwrite them', async () => {
    const shop = await database.insertInto('shops').values({ platform: 'lease', protocol: 'catalog-json-v1', url: `https://lease-${Date.now()}.invalid`, name: 'lease' }).returning('id').executeTakeFirstOrThrow();
    const task = await database.insertInto('fetch_runs').values({ shop_id: shop.id, started_at: new Date(), status: 'queued' }).returning('id').executeTakeFirstOrThrow();
    const first = await repository.claimNext('fetch_run', 'crashed-worker', 1);
    assert.ok(first);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const recovered = await repository.claimNext('fetch_run', 'recovery-worker', 5000);
    assert.equal(recovered?.id, task.id);
    await assert.rejects(repository.complete('fetch_run', task.id, 'crashed-worker', String(first.row.claim_token)), /lease|owner/i);
    await repository.fail('fetch_run', task.id, 'recovery-worker', 'temporary', { retry: true, backoffMs: 0, claimToken: String(recovered!.row.claim_token) });
    const retried = await repository.claimNext('fetch_run', 'retry-worker', 5000);
    assert.equal(retried?.attempts, 3n);
  });

  test('same-worker fetch reclaim fences every transition and heartbeat by token', async () => {
    await database.updateTable('fetch_runs').set({ status: 'cancelled' }).where('status', 'in', ['running', 'queued']).execute();
    const shop = await database.insertInto('shops').values({
      platform: 'claim-token', protocol: 'catalog-json-v1', url: `https://claim-token-${Date.now()}.invalid`, name: 'claim-token',
    }).returning('id').executeTakeFirstOrThrow();
    const task = await database.insertInto('fetch_runs').values({
      shop_id: shop.id, started_at: new Date(), status: 'queued',
    }).returning('id').executeTakeFirstOrThrow();
    const first = await repository.claimNext('fetch_run', 'same-worker', 30_000);
    assert.equal(first?.id, task.id);
    await database.updateTable('fetch_runs').set({ lease_until: new Date(0) }).where('id', '=', task.id).execute();
    const current = await repository.claimNext('fetch_run', 'same-worker', 30_000);
    assert.equal(current?.id, task.id);
    const before = await database.selectFrom('fetch_runs').selectAll().where('id', '=', task.id).executeTakeFirstOrThrow();
    for (const token of [String(first!.row.claim_token), undefined]) {
      await assert.rejects(repository.complete('fetch_run', task.id, 'same-worker', token), /lease|claim/i);
      await assert.rejects(repository.fail('fetch_run', task.id, 'same-worker', 'late failure', { claimToken: token }), /lease|claim/i);
      await assert.rejects(repository.requeue('fetch_run', task.id, 'same-worker', 0, token), /lease|claim/i);
      await assert.rejects(repository.heartbeat('fetch_run', task.id, 'same-worker', 30_000, token), /lease|claim/i);
    }
    assert.deepEqual(await database.selectFrom('fetch_runs').selectAll().where('id', '=', task.id).executeTakeFirstOrThrow(), before);
    await repository.heartbeat('fetch_run', task.id, 'same-worker', 30_000, String(current!.row.claim_token));
    await repository.complete('fetch_run', task.id, 'same-worker', String(current!.row.claim_token));
    assert.equal((await database.selectFrom('fetch_runs').select('status').where('id', '=', task.id).executeTakeFirstOrThrow()).status, 'succeeded');
  });

  test('legacy running rows with null lease are recoverable', async () => {
    const shop = await database.insertInto('shops').values({ platform: 'legacy', protocol: 'catalog-json-v1', url: `https://legacy-${Date.now()}.invalid`, name: 'legacy' }).returning('id').executeTakeFirstOrThrow();
    const task = await database.insertInto('fetch_runs').values({ shop_id: shop.id, started_at: new Date(), status: 'running', claimed_by: 'old-worker', lease_until: null }).returning('id').executeTakeFirstOrThrow();
    const claim = await repository.claimNext('fetch_run', 'new-worker', 5000);
    assert.equal(claim?.id, task.id);
  });

    test('fetchRunCounts 汇总可领取、在途与最近失败的抓取实例', async () => {
      await database.deleteFrom('fetch_runs').execute();
      const shop = await database.insertInto('shops').values({ platform: 'counts', url: `https://counts-${Date.now()}.invalid`, name: 'counts' }).returning('id').executeTakeFirstOrThrow();
      const insertRun = (values: Record<string, unknown>) =>
        database.insertInto('fetch_runs').values({ shop_id: shop.id, started_at: new Date(), ...values } as never).execute();
      await insertRun({ status: 'queued' });
      await insertRun({ status: 'running', claimed_by: 'holder', lease_until: new Date(Date.now() + 60_000) });
      await insertRun({ status: 'running', claimed_by: 'crashed', lease_until: new Date(Date.now() - 60_000) });
      await insertRun({ status: 'failed', finished_at: new Date() });
      await insertRun({ status: 'failed', finished_at: new Date(Date.now() - 2 * 3_600_000) });
      await insertRun({ status: 'succeeded', finished_at: new Date() });
      assert.deepEqual(await repository.fetchRunCounts(), { queued: 2, running: 1, failedRecent: 1 });
    });
  });
