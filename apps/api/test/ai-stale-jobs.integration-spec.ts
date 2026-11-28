import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { jsonb, type AiJobStatus, type AiJobType, type DatabaseSchema } from '../src/database/types.js';
import { PIPELINE_VERSIONS } from '../src/ai/pipeline-versions.js';
import { getJobProgress } from '../src/ai/ai-progress.repository.js';
import { recoverStaleAiJobs } from '../src/ai/ai-stale-jobs.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { StandardizationRepository } from '../src/standardization/standardization.repository.js';

let db: Kysely<DatabaseSchema>, admin: Pool, schema: string;
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'An explicitly supplied isolated TEST_DATABASE_URL is required');
  schema = `stale_jobs_${randomUUID().replaceAll('-', '')}`;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`,
  }) }) });
  const migration = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
  if (migration.error) throw migration.error;
});
beforeEach(async () => { await db.updateTable('ai_jobs').set({ status: 'cancelled' }).execute(); });
after(async () => {
  await db?.destroy();
  if (schema && admin) await admin.query(`drop schema "${schema}" cascade`);
  await admin?.end();
});

async function fixture(options: { current?: boolean; kind?: AiJobType; status?: AiJobStatus } = {}) {
  const job = await db.insertInto('ai_jobs').values({
    model: 'mock', status: options.status ?? 'queued', job_type: options.kind ?? 'manual_full', total: 3n,
    prompt_version: PIPELINE_VERSIONS.prompt, rule_version: PIPELINE_VERSIONS.standardizationPolicy,
    pipeline_versions: jsonb({ ...PIPELINE_VERSIONS, ...(options.current ? {} : { reviewWorkflow: 'old' }) }),
  }).returningAll().executeTakeFirstOrThrow();
  const shop = await db.insertInto('shops').values({
    name: 'stale fixture', platform: 'test', url: `https://${randomUUID()}.invalid`,
  }).returning('id').executeTakeFirstOrThrow();
  const products = await db.insertInto('products').values([0, 1, 2].map(index => ({
    shop_id: shop.id, external_id: String(index), name: 'fixture', normalized_key: randomUUID(), url: '',
  }))).returning('id').execute();
  await db.insertInto('ai_job_inputs').values(products.map(product => ({
    job_id: job.id, input_id: product.id, fingerprint: 'fixture', payload: jsonb({}),
  }))).execute();
  await db.insertInto('ai_job_input_members').values(products.map(product => ({
    job_id: job.id, input_id: product.id, product_id: product.id,
  }))).execute();
  const batches = await db.insertInto('ai_job_batches').values(products.map((product, index) => ({
    job_id: job.id, batch_index: BigInt(index), product_ids: jsonb([String(product.id)]),
    product_count: 1n, status: 'queued' as const,
  }))).returningAll().execute();
  await db.insertInto('ai_job_progress').values({ job_id: job.id, total: 3n, queued: 3n }).execute();
  return { job, products, batches };
}

async function readJob(id: bigint) {
  return db.selectFrom('ai_jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

test('repository recovery closes stale jobs then abandoned current work in one sweep and repeats as a no-op', async () => {
  const stale = await fixture();
  const abandoned = await fixture({ current: true, kind: 'text_review', status: 'running' });
  await db.updateTable('ai_jobs').set({ phase: 'standardizing' }).where('id', '=', abandoned.job.id).execute();
  await db.updateTable('ai_job_batches').set({
    status: 'running', step: 'request', lease_until: new Date(0), request_budget_limit: 1,
    request_budget_used: 1, confirmed_requests: 1,
  }).where('job_id', '=', abandoned.job.id).execute();
  // A real database trigger verifies the preceding recovery committed before this mutation.
  await sql.raw(`create function require_stale_recovery_first() returns trigger language plpgsql as $$
    begin
      if new.job_id = ${abandoned.job.id} and new.status = 'failed'
        and not exists (select 1 from ai_jobs where id = ${stale.job.id} and status = 'failed')
        then raise exception 'stale recovery must precede abandoned recovery';
      end if;
      return new;
    end $$`).execute(db);
  await sql`create trigger require_stale_recovery_first before update on ai_job_batches
    for each row execute function require_stale_recovery_first()`.execute(db);
  try {
    const repository = new StandardizationRepository(db, new AiRepository(db));
    assert.equal(await repository.recoverFinalization(), 5);
    assert.equal((await readJob(stale.job.id)).status, 'failed');
    assert.equal((await readJob(abandoned.job.id)).status, 'ready_with_errors');
    const before = await getJobProgress(db, stale.job.id);
    assert.equal(await repository.recoverFinalization(), 0);
    assert.deepEqual(await getJobProgress(db, stale.job.id), before);
  } finally {
    await sql`drop trigger require_stale_recovery_first on ai_job_batches`.execute(db);
    await sql`drop function require_stale_recovery_first()`.execute(db);
  }
});

test('stale sweep is bounded, idempotent and leaves current paused jobs untouched', async () => {
  const current = await fixture({ current: true, status: 'paused' });
  const first = await fixture();
  const second = await fixture({ status: 'paused' });
  assert.equal(await recoverStaleAiJobs(db, 1), 1);
  assert.equal((await readJob(first.job.id)).status, 'failed');
  assert.match((await readJob(first.job.id)).error!, /^stale_pipeline:/);
  assert.equal((await readJob(second.job.id)).status, 'paused');
  assert.deepEqual(await readJob(current.job.id), current.job);
  assert.equal(await recoverStaleAiJobs(db, 1), 1);
  const snapshot = await getJobProgress(db, second.job.id);
  assert.equal(snapshot?.status, 'failed');
  assert.equal(snapshot?.queued, '0');
  assert.equal(snapshot?.running, '0');
  assert.equal(snapshot?.failed, '3');
  assert.match(snapshot?.staleReason ?? '', /过期/);
  assert.equal(await recoverStaleAiJobs(db), 0);
  assert.equal((await getJobProgress(db, second.job.id))?.version, snapshot?.version);
});

test('stale recovery preserves successful outputs and classifies abandoned reservations as unknown without replay', async () => {
  const f = await fixture();
  const [done, unknown, queued] = f.batches;
  const [doneProduct, unknownProduct] = f.products;
  const output = { outcome: 'updated', evidence: 'already published' };
  await db.updateTable('ai_job_batches').set({
    status: 'succeeded', step: 'done', confirmed_requests: 1, request_budget_used: 1,
    validated_decision: jsonb(output), response_id: 'saved-response',
  }).where('id', '=', done!.id).execute();
  await db.updateTable('ai_job_inputs').set({ status: 'succeeded' })
    .where('job_id', '=', f.job.id).where('input_id', '=', doneProduct!.id).execute();
  await db.updateTable('ai_job_input_members').set({ status: 'classified', output: jsonb(output) })
    .where('job_id', '=', f.job.id).where('product_id', '=', doneProduct!.id).execute();
  const standard = await db.insertInto('standard_products').values({ name: 'saved standard', verification_state: 'verified' })
    .returning('id').executeTakeFirstOrThrow();
  await db.insertInto('ai_standardization_results').values({
    job_id: f.job.id, product_id: doneProduct!.id, input_id: doneProduct!.id, content_version: 1n,
    fingerprint: 'fixture', status: 'classified', standard_product_id: standard.id, reason: 'saved', decision: jsonb(output),
  }).execute();
  await db.updateTable('ai_job_batches').set({
    status: 'running', step: 'request', request_budget_used: 2, confirmed_requests: 1,
    lease_until: new Date(0), claimed_by: 'old-worker', claim_token: 'old-token',
    error: 'prior connection failure',
  }).where('id', '=', unknown!.id).execute();
  await db.updateTable('ai_job_progress').set({ queued: 1n, running: 1n, processed: 1n, succeeded: 1n })
    .where('job_id', '=', f.job.id).execute();
  const before = await db.selectFrom('ai_job_batches').selectAll().where('id', '=', done!.id).executeTakeFirstOrThrow();
  assert.equal(await recoverStaleAiJobs(db), 1);
  assert.deepEqual(await db.selectFrom('ai_job_batches').selectAll().where('id', '=', done!.id).executeTakeFirstOrThrow(), before);
  const lost = await db.selectFrom('ai_job_batches').selectAll().where('id', '=', unknown!.id).executeTakeFirstOrThrow();
  assert.deepEqual([lost.status, lost.confirmed_requests, lost.unknown_requests, lost.request_budget_used],
    ['failed', 1, 1, 2]);
  assert.equal(lost.error_source, 'request_outcome_unknown');
  assert.equal(lost.error, 'prior connection failure');
  assert.equal(lost.claim_token, null);
  const unsent = await db.selectFrom('ai_job_batches').selectAll().where('id', '=', queued!.id).executeTakeFirstOrThrow();
  assert.equal(unsent.request_budget_used, 0);
  assert.equal(unsent.unknown_requests, 0);
  const members = await db.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', f.job.id).orderBy('product_id').execute();
  assert.deepEqual(members[0]!.output, output);
  assert.equal(members[1]!.reason_code, 'request_outcome_unknown');
  assert.equal(members[2]!.reason_code, 'stale_pipeline');
  const results = await db.selectFrom('ai_standardization_results').selectAll().where('job_id', '=', f.job.id).orderBy('product_id').execute();
  assert.deepEqual(results[0]!.decision, output);
  const unknownResult = results.find(row => row.product_id === unknownProduct!.id)!;
  assert.equal(unknownResult.reason_code, 'request_outcome_unknown');
  assert.deepEqual(unknownResult.decision, {
    id: String(unknownProduct!.id), status: 'unclassified', ruleIds: [], evidence: [],
    reasonCode: 'request_outcome_unknown', reason: unknownResult.reason,
  });
  const progress = await getJobProgress(db, f.job.id);
  assert.deepEqual([progress?.succeeded, progress?.failed, progress?.queued, progress?.running], ['1', '2', '0', '0']);
  assert.deepEqual([progress?.requests.confirmed, progress?.requests.unknown], [2, 1]);
});

test('live batch or publication leases protect the whole job until they expire', async () => {
  for (const owner of ['batch', 'publication'] as const) {
    const f = await fixture({ status: 'running' });
    let unitId: bigint | undefined;
    if (owner === 'batch') {
      await db.updateTable('ai_job_batches').set({ status: 'running', lease_until: sql`now() + interval '1 hour'` })
        .where('id', '=', f.batches[0]!.id).execute();
    } else {
      const unit = await db.insertInto('ai_publication_units').values({
        batch_id: f.batches[0]!.id, unit_index: 0, product_ids: jsonb([String(f.products[0]!.id)]),
        member_count: 1, status: 'running', lease_until: sql`now() + interval '1 hour'`,
      }).returning('id').executeTakeFirstOrThrow();
      unitId = unit.id;
    }
    assert.equal(await recoverStaleAiJobs(db), 0, owner);
    assert.equal((await readJob(f.job.id)).status, 'running');
    if (owner === 'batch') await db.updateTable('ai_job_batches').set({ lease_until: new Date(0) }).where('id', '=', f.batches[0]!.id).execute();
    else await db.updateTable('ai_publication_units').set({ lease_until: new Date(0) }).where('id', '=', unitId!).execute();
    assert.equal(await recoverStaleAiJobs(db), 1, owner);
    if (unitId) assert.equal((await db.selectFrom('ai_publication_units').select('status').where('id', '=', unitId).executeTakeFirstOrThrow()).status, 'failed');
  }
});

test('locked jobs and batches are skipped without blocking or partial cleanup', async () => {
  for (const table of ['ai_jobs', 'ai_job_batches'] as const) {
    const f = await fixture();
    await db.transaction().execute(async tx => {
      await tx.selectFrom(table).select('id').where('id', '=', table === 'ai_jobs' ? f.job.id : f.batches[0]!.id).forUpdate().execute();
      assert.equal(await recoverStaleAiJobs(db), 0, table);
      assert.equal((await readJob(f.job.id)).status, 'queued');
    });
    assert.equal(await recoverStaleAiJobs(db), 1, table);
  }
});

test('failure after batch changes rolls back every lifecycle and progress mutation', async () => {
  const f = await fixture();
  const version = (await getJobProgress(db, f.job.id))?.version;
  await sql`create function reject_stale_job() returns trigger language plpgsql as $$
    begin raise exception 'test rollback'; end $$`.execute(db);
  await sql`create trigger reject_stale_job before update on ai_jobs for each row execute function reject_stale_job()`.execute(db);
  try {
    await assert.rejects(recoverStaleAiJobs(db), /test rollback/);
    assert.deepEqual(await readJob(f.job.id), f.job);
    assert.deepEqual(await db.selectFrom('ai_job_batches').selectAll().where('job_id', '=', f.job.id).orderBy('id').execute(), f.batches);
    assert.equal((await getJobProgress(db, f.job.id))?.version, version);
  } finally {
    await sql`drop trigger reject_stale_job on ai_jobs`.execute(db);
    await sql`drop function reject_stale_job()`.execute(db);
  }
});

test('attribute failures have explicit outcomes and never invent standardization results', async () => {
  for (const kind of ['tag_extraction', 'membership_features', 'text_review'] as const) {
    const f = await fixture({ kind });
    assert.equal(await recoverStaleAiJobs(db), 1);
    const snapshot = await getJobProgress(db, f.job.id);
    assert.equal(snapshot?.failed, '3');
    assert.equal(snapshot?.processed, '3');
    assert.equal(snapshot?.results.unclassified, 0);
    assert.equal(snapshot?.tagResults?.failed ?? snapshot?.textReviewResults?.failed, 3);
  }
});

test('invalid limits do not mutate work and oversized requests stay capped at 100 jobs', async () => {
  for (const limit of [0, -1, 1.5, NaN, Infinity]) {
    await assert.rejects(recoverStaleAiJobs(db, limit), /limit must be positive/);
  }
  await db.insertInto('ai_jobs').values(Array.from({ length: 101 }, () => ({
    model: 'mock', status: 'queued' as const, total: 0n, pipeline_versions: jsonb({}),
  }))).execute();
  assert.equal(await recoverStaleAiJobs(db, 1000), 100);
  assert.equal(await recoverStaleAiJobs(db, 1000), 1);
});

test('stale terminal jobs and all current task states retain their recorded facts', async () => {
  for (const status of ['queued', 'running', 'paused', 'ready', 'succeeded', 'failed', 'cancelled', 'ready_with_errors'] as const) {
    const current = await fixture({ current: true, status });
    assert.equal(await recoverStaleAiJobs(db), 0);
    assert.deepEqual(await readJob(current.job.id), current.job);
  }
  for (const status of ['succeeded', 'failed', 'cancelled', 'ready_with_errors'] as const) {
    const terminal = await fixture({ status });
    assert.equal(await recoverStaleAiJobs(db), 0);
    assert.deepEqual(await readJob(terminal.job.id), terminal.job);
    assert.deepEqual(await db.selectFrom('ai_job_batches').selectAll().where('job_id', '=', terminal.job.id).orderBy('id').execute(), terminal.batches);
  }
});

test('previous unclassified failures never become successful progress during stale cleanup', async () => {
  const f = await fixture();
  await db.updateTable('ai_job_input_members').set({ status: 'unclassified', reason_code: 'provider_error' })
    .where('job_id', '=', f.job.id).where('product_id', 'in', f.products.slice(0, 2).map(product => product.id)).execute();
  await db.updateTable('ai_job_progress').set({ queued: 1n, processed: 2n, failed: 2n, succeeded: 0n })
    .where('job_id', '=', f.job.id).execute();
  await recoverStaleAiJobs(db);
  const progress = await getJobProgress(db, f.job.id);
  assert.equal(progress?.succeeded, '0');
  assert.equal(progress?.failed, '3');
});
