import assert from 'node:assert/strict';
import { seedUsableOffers } from './standardization-review-fixture.js';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { parseStandardizationProtocolResponse } from '../src/ai/ai.schemas.js';
import { parseStandardizationReviewResponse } from '../src/ai/standardization-review-request.js';
import { connectTaskRedis, RedisTaskQueue } from '../src/ai/redis-task-queue.js';
import { runIdentityBackfill } from '../src/ai/redis-identity-worker.js';
import { createAiConcurrencyCoordinator } from '../src/ai/ai-concurrency.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { recordCandidateCatalogChanges } from '../src/catalog/catalog-version.repository.js';
import { IDENTITY_POLICY_VERSION } from '../src/standardization/identity-policy.js';

describe('global AI retry pool', () => {
  let db: Kysely<DatabaseSchema>;
  let admin: Pool;
  let schema: string;
  let repository: AiRepository;
  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
    schema = `retry_pool_${Date.now()}_${Math.floor(Math.random() * 1000000)}`;
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    process.env.PG_SCHEMA = schema;
    db = new Kysely<DatabaseSchema>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path="${schema}",public` }) }),
    });
    await migrateToLatest(db);
    repository = new AiRepository(db);
  });
  afterEach(async () => { await db.updateTable('shops').set({ enabled: false }).execute(); });
  after(async () => {
    await db?.destroy();
    if (admin && schema) await admin.query(`drop schema "${schema}" cascade`);
    await admin?.end(); delete process.env.PG_SCHEMA;
  });

  async function products(count: number) {
    const shop = await db.insertInto('shops').values({ name: 'pool shop', platform: 'test', url: `https://${randomUUID()}.invalid` }).returning('id').executeTakeFirstOrThrow();
    const ids: bigint[] = [];
    for (let index = 0; index < count; index++) {
      const name = `pool product ${index}`;
      const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(), name, spec: '', source_category: '', source_data: jsonb({}), normalized_key: randomUUID(), url: '', content_version: 1n,
        content_fingerprint: productContentFingerprint({ name, spec: '', sourceData: {} }),
      }).returning('id').executeTakeFirstOrThrow();
      ids.push(product.id);
    }
    await seedUsableOffers(db, ids);
    return ids;
  }
  test('volatile backfill publishes a reviewed assignment without storing jobs, then skips it on regeneration',
    { skip: !process.env.TEST_AI_TASK_REDIS_URL }, async () => {
    const [product] = await products(1);
    const standard = await db.insertInto('standard_products').values({
      name: 'Pool product 0', canonical_family: 'pool', canonical_product: 'product', canonical_tier: 'basic',
      catalog_definition: 'Pool product 0', verification_state: 'verified',
    }).returning('id').executeTakeFirstOrThrow();
    await recordCandidateCatalogChanges(db, [standard.id], IDENTITY_POLICY_VERSION);
    const prefix = `test:${randomUUID()}:`;
    const redis = await connectTaskRedis({ AI_TASK_REDIS_URL: process.env.TEST_AI_TASK_REDIS_URL });
    const tasks = () => sql`select tablename from pg_tables where schemaname=current_schema()
      and tablename in ('ai_jobs','ai_job_batches','ai_job_inputs','ai_job_input_members','ai_standardization_executions')`.execute(db);
    const before = (await tasks()).rows;
    assert.deepEqual(before, []);
    let requests = 0;
    const run = () => runIdentityBackfill(repository, {
      queue: new RedisTaskQueue(redis, prefix), concurrency: 1,
      aiCoordinator: createAiConcurrencyCoordinator(redis, { concurrency: 1, key: prefix + 'semaphore' }),
      environment: { AI_BASE_URL: 'https://mock.invalid/v1', AI_API_KEY: 'mock', AI_MODEL: 'mock' },
      fetchImpl: async () => {
        const id = String(product);
        const item = [
          { id, standardProductId: String(standard.id), nullReason: null, evidence: [{ path: 'name', quote: 'pool product 0' }] },
          { id, approved: true, code: null, evidence: [] },
          { id, tags: [] },
          { id, feedback: '', accepted: [], complete: true },
        ][requests++];
        const content = JSON.stringify({ items: [item] });
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      },
    }, AbortSignal.timeout(8000));
    try {
      assert.deepEqual(await run(), { products: 1, excluded: 0, oversized: 0, succeeded: 1, failed: 0 });
      assert.deepEqual((await tasks()).rows, before);
      const assigned = await db.selectFrom('standard_product_members').select('standard_product_id')
        .where('product_id', '=', product!).executeTakeFirstOrThrow();
      assert.equal(assigned.standard_product_id, standard.id);
      assert.ok(requests >= 2 && requests <= 4);
      const sent = requests;
      assert.deepEqual(await run(), { products: 0, excluded: 0, oversized: 0, succeeded: 0, failed: 0 });
      assert.equal(requests, sent);
    } finally {
      const keys = await redis.keys(prefix + '*');
      if (keys.length) await redis.del(...keys);
      redis.disconnect();
    }
  });

  test('backfill selects only missing current results and never creates a database task', async () => {
    const standard = await db.insertInto('standard_products').values({
      name: 'Pool product', canonical_family: 'pool', canonical_product: 'product', canonical_tier: 'standard',
      catalog_definition: 'Pool product', verification_state: 'verified',
    }).returning('id').executeTakeFirstOrThrow();
    await recordCandidateCatalogChanges(db, [standard.id], IDENTITY_POLICY_VERSION);
    const ids = await products(5);
    await db.updateTable('products').set({ standardization_locked: true }).where('id', 'in', [ids[1]!, ids[2]!]).execute();
    await db.updateTable('products').set({ standardization_locked: true }).where('id', '=', ids[3]!).execute();
    await db.updateTable('products').set({ deleted_at: new Date() }).where('id', '=', ids[4]!).execute();
    assert.deepEqual(await repository.missingIdentityIds(), [String(ids[0])]);
    const batches = [];
    for await (const batch of repository.planMissingIdentities('mock')) {
      assert.ok(batch.request);
      batches.push(batch);
    }
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0]!.versions.map(version => version.id), [String(ids[0])]);
    const { request, versions } = batches[0]!;
    const id = String(ids[0]);
    const proposals = parseStandardizationProtocolResponse({ items: [{ id, standardProductId: null, nullReason: 'insufficient_source',
      evidence: [{ path: 'name', quote: 'pool product' }] }] }, [{ id, candidateStandardProductIds: [] }]);
    const decision = parseStandardizationReviewResponse(JSON.stringify({ items: [{ id, approved: true, code: null, evidence: [] }] }), proposals, request);
    const publish = (snapshot = versions) => repository.publishMissingIdentities(snapshot, [{ request, decision }], new AbortController().signal, 50001n);
    await publish([{ ...versions[0]!, revision: '9999' }]);
    assert.deepEqual(await repository.missingIdentityIds(), [id]);
    await Promise.all([publish(), publish()]);
    assert.deepEqual(await repository.missingIdentityIds(), []);
    const retained = await sql`select product_id from product_identity_decisions where product_id = ${ids[0]}`.execute(db);
    assert.equal(retained.rows.length, 1);
  });
});
