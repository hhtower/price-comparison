import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { Migrator } from 'kysely/migration';
import { migrateToLatest, migrationProvider } from '../scripts/migrate.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { connectTaskRedis, RedisTaskQueue } from '../src/ai/redis-task-queue.js';
import { createRedisIdentityWorker } from '../src/ai/redis-identity-worker.js';
import { createAiConcurrencyCoordinator } from '../src/ai/ai-concurrency.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { recordCandidateCatalogChanges } from '../src/catalog/catalog-version.repository.js';
import { IDENTITY_POLICY_VERSION } from '../src/standardization/identity-policy.js';
import { StandardizationWorker } from '../src/workers/standardization.worker.js';
import { notifyProductChanges } from '../src/standardization/product-changes.js';
import { PgNotifications } from '../src/database/pg-notifications.js';

const url = process.env.TEST_DATABASE_URL;
const tasks = process.env.TEST_AI_TASK_REDIS_URL;

test('aborted workers never open a connection', async () => {
  const worker = new StandardizationWorker({} as never, {} as never);
  await worker.start(AbortSignal.abort());
});

test('cutover preserves published decisions but not unfinished input or job state', { skip: !url }, async context => {
  const schema = `cutover_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
  await pool.query(`create schema ${schema}`);
  context.after(async () => {
    await pool.query(`drop schema ${schema} cascade`);
    await db.destroy();
  });
  const migrator = new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema });
  assert.ifError((await migrator.migrateTo('114_admin_security_20261231')).error);
  await pool.query(`insert into shops(id,name,platform,url) values(1,'Shop','test','https://shop.invalid');
    insert into products(id,shop_id,external_id,name,normalized_key,url,content_fingerprint)
      select num,1,num::text,'Drive',num::text,'','fingerprint-'||num from generate_series(1,2) num;
    insert into ai_jobs(id,status,total,model,job_type) values(10,'succeeded',1,'mock','manual_full'),(11,'running',1,'mock','incremental');
    insert into ai_job_inputs(job_id,input_id,fingerprint,payload) select id+9,id,content_fingerprint,'{}' from products;
    insert into ai_job_input_members(job_id,input_id,product_id,content_version,standardization_revision,fingerprint,status)
      select id+9,id,id,content_version,standardization_revision,content_fingerprint,'unclassified' from products;
    insert into ai_standardization_results(job_id,input_id,product_id,content_version,fingerprint,status,reason_code,reason,decision)
      select job_id,input_id,product_id,content_version,fingerprint,'unclassified','unmatched','missing','{}'
      from ai_job_input_members where product_id=1`);
  assert.ifError((await migrator.migrateToLatest()).error);
  assert.deepEqual((await pool.query(`select product_id::text,reason from product_identity_results`)).rows,
    [{ product_id: '1', reason: 'missing' }]);
  assert.deepEqual((await pool.query('select product_id::text,job_type from product_ai_context')).rows,
    [{ product_id: '1', job_type: 'manual_full' }]);
});

test('transactional changes regenerate volatile identity and attribute tasks, only validated products survive',
  { skip: !url || !tasks }, async context => {
    const schema = `volatile_${randomUUID().replaceAll('-', '')}`;
    const pool = new Pool({ connectionString: url, options: `-c search_path=${schema},public` });
    const db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
    await pool.query(`create schema ${schema}`);
    process.env.PG_SCHEMA = schema;
    context.after(async () => {
      await pool.query(`drop schema ${schema} cascade`);
      await db.destroy();
      delete process.env.PG_SCHEMA;
    });
    await migrateToLatest(db);
    const tables = await sql`select tablename from pg_tables where schemaname=${schema} and
      tablename in ('ai_jobs','ai_job_batches','standardization_outbox','ai_job_input_members','ai_job_inputs')`.execute(db);
    assert.deepEqual(tables.rows, []);
    const changes: string[] = [];
    const listener = await PgNotifications.open(pool, 'product_evidence_changed', undefined, payload => changes.push(payload));
    try {
      await assert.rejects(db.transaction().execute(async tx => {
        await notifyProductChanges(tx, [3n]);
        throw new Error('rollback');
      }), /rollback/);
      await db.transaction().execute(tx => notifyProductChanges(tx, [4n, 5n]));
      await listener.wait(AbortSignal.timeout(2000));
      assert.deepEqual(changes, ['4,5']);
    } finally { await listener.close(); }
    const repository = new AiRepository(db);
    const producer = new StandardizationWorker(repository, pool);
    const shop = await db.insertInto('shops').values({ name: 'pool shop', platform: 'test', url: `https://${randomUUID()}.invalid` }).returning('id').executeTakeFirstOrThrow();
    const name = 'pool product 0';
    const { id: product } = await db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(), name,
      spec: '', source_category: '', source_data: jsonb({}), normalized_key: randomUUID(), url: '', content_version: 1n,
      content_fingerprint: productContentFingerprint({ name, spec: '', sourceData: {} }),
    }).returning('id').executeTakeFirstOrThrow();
    const standard = await db.insertInto('standard_products').values({ name, canonical_family: 'pool', canonical_product: 'product',
      canonical_tier: 'basic', catalog_definition: name, verification_state: 'verified' }).returning('id').executeTakeFirstOrThrow();
    await recordCandidateCatalogChanges(db, [standard.id], IDENTITY_POLICY_VERSION);
    const redis = await connectTaskRedis({ AI_TASK_REDIS_URL: tasks });
    const prefix = `test:${schema}:`;
    const queue = new RedisTaskQueue(redis, prefix);
    const signal = AbortSignal.timeout(10000);
    const reset = async () => {
      const keys = await redis.keys(prefix + '*');
      if (keys.length) await redis.del(...keys);
    };
    let requests = 0;
    const worker = createRedisIdentityWorker({ queue, concurrency: 1,
      aiCoordinator: createAiConcurrencyCoordinator(redis, { concurrency: 1, key: prefix + 'semaphore' }),
      environment: { AI_BASE_URL: 'https://mock.invalid/v1', AI_API_KEY: 'mock', AI_MODEL: 'mock' },
      catalog: async () => (await repository.loadCandidateCatalog()).index,
      fetchImpl: async (_url, init) => {
        assert.equal(JSON.parse(String(init?.body)).stream, true);
        const id = String(product);
        const item = [
          { id, standardProductId: String(standard.id), nullReason: null, evidence: [{ path: 'name', quote: name }] },
          { id, approved: true, code: null, evidence: [] },
          { id, tags: [] },
          { id, feedback: '', accepted: [], complete: true },
        ][requests++];
        const content = JSON.stringify({ items: [item] });
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      },
      publish: async (versions, results, abort, id) => {
        await repository.publishMissingIdentities(versions, results, abort, id);
        await repository.planAttributes(queue, 'mock', [product]);
      },
      publishAttributes: (task, abort, id) => repository.publishAttributes(task, abort, id),
    });
    try {
      const plan = () => producer.plan(queue, 'mock', [product], signal);
      await plan();
      await plan();
      assert.equal(await queue.queueDepth(), 1);
      await reset();
      await plan();
      assert.equal(await queue.queueDepth(), 1);
      worker.start();
      while (await queue.outstanding()) await sleep(50, undefined, { signal });
      await worker.stop();
      const statuses = [];
      for await (const task of queue.tasks()) statuses.push([task.jobType, task.status, task.reason]);
      assert.deepEqual(statuses.sort(), [['incremental','succeeded',''],['tag_extraction','succeeded','']]);
      assert.equal(requests, 4);
      assert.deepEqual(await repository.missingIdentityIds(), []);
      await reset();
      await plan();
      assert.equal(await queue.outstanding(), 0);
      assert.equal((await db.selectFrom('product_ai_context').selectAll().execute()).length, 2);
    } finally {
      await worker.stop();
      await reset();
      redis.disconnect();
    }
  });
