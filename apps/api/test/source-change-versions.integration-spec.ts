import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Kysely, PostgresDialect, sql, type CompiledQuery } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { buildMembershipFeatures } from '../src/standardization/membership-classification.js';
import { currentSourceChangeReuse, readSourceChangeReusedProducts } from '../src/standardization/decision-history.js';
import { PIPELINE_VERSIONS, pipelineVersionSnapshot, taskResultVersions } from '../src/ai/pipeline-versions.js';
import { retainProductOutcomes } from '../src/ai/standardization-result-source.js';

let db: Kysely<DatabaseSchema>, admin: Pool, schema: string;
const auditQueries: CompiledQuery[] = [];
const identityKeys = ['contentFingerprint', 'prompt', 'schema', 'projection', 'retrieval', 'mapping',
  'standardizationPolicy', 'validation', 'standardizationReviewPrompt'] as const;
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL);
  schema = `source_reuse_versions_${randomUUID().replaceAll('-', '')}`;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema ${schema}`);
  process.env.PG_SCHEMA = schema;
  db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`,
  }) }), log: event => {
    if (event.level === 'query' && event.query.sql.startsWith('select "id" from "product_change_events"')
      && event.query.sql.includes('sourceChangeReuse')) auditQueries.push(event.query);
  } });
  await migrateToLatest(db);
});
after(async () => {
  await db?.destroy();
  if (admin && schema) await admin.query(`drop schema ${schema} cascade`);
  await admin?.end();
  delete process.env.PG_SCHEMA;
});

async function fixture() {
  const shop = await db.insertInto('shops').values({ name: 'Reuse versions', platform: 'test',
    protocol: 'public-products-v1', url: `https://${randomUUID()}.invalid`, enabled: true }).returningAll().executeTakeFirstOrThrow();
  const evidence = { name: 'ChatGPT Plus 账号', spec: '订阅: 1个月',
    sourceData: { content: '交付ChatGPT Plus账号密码。', warranty_info: '质保期限: 7天' } };
  const product = await db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(),
    name: evidence.name, source_name: evidence.name, spec: evidence.spec, source_data: jsonb(evidence.sourceData),
    normalized_key: randomUUID(), url: shop.url, content_version: 1n, content_fingerprint: productContentFingerprint(evidence) }).returningAll().executeTakeFirstOrThrow();
  const key = buildCanonicalStandardKey({ family: 'openai', product: 'chatgpt', tier: 'plus' });
  const standard = await db.selectFrom('standard_products').select('id').where('standard_key', '=', key).executeTakeFirst()
    ?? await db.insertInto('standard_products').values({ name: 'ChatGPT Plus', canonical_family: 'openai',
      canonical_product: 'chatgpt', canonical_tier: 'plus', standard_key: key, verification_state: 'verified' }).returning('id').executeTakeFirstOrThrow();
  await db.insertInto('standard_product_members').values({ product_id: product.id, standard_product_id: standard.id,
    assignment_source: 'ai', publication_state: 'published' }).execute();
  const job = await db.insertInto('ai_jobs').values({ model: 'mock', job_type: 'incremental', status: 'succeeded',
    phase: 'completed', total: 1n, prompt_version: PIPELINE_VERSIONS.prompt,
    rule_version: PIPELINE_VERSIONS.standardizationPolicy, pipeline_versions: jsonb(pipelineVersionSnapshot('mock')) }).returning('id').executeTakeFirstOrThrow();
  const version = { content_version: product.content_version, fingerprint: product.content_fingerprint };
  await db.insertInto('ai_job_inputs').values({ job_id: job.id, input_id: product.id, ...version,
    payload: jsonb({}), input_bytes: 100n, estimated_tokens: 30n }).execute();
  await db.insertInto('ai_job_input_members').values({ job_id: job.id, input_id: product.id, product_id: product.id,
    ...version, standardization_revision: product.standardization_revision, status: 'classified', payload: jsonb({}) }).execute();
  await db.insertInto('ai_standardization_results').values({ job_id: job.id, input_id: product.id, product_id: product.id,
    ...version, standard_product_id: standard.id, status: 'classified', decision: jsonb({}), tags: jsonb([]), evidence: jsonb([]),
    reason: 'Reviewed fixture', reason_code: null, published_at: new Date() }).execute();
  const result = { product, shop, job, standard, evidence, repository: new ProductsRepository(db) };
  await refillFeatures(result);
  return result;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function refillFeatures(f: { product: { id: bigint }; shop: { url: string; protocol: string | null; platform: string } }) {
  const product = await db.selectFrom('products').selectAll().where('id', '=', f.product.id).executeTakeFirstOrThrow();
  await db.updateTable('products').set({ membership_features: jsonb(buildMembershipFeatures([], { ...product,
    shop_url: f.shop.url, shop_protocol: f.shop.protocol, shop_platform: f.shop.platform }, [], 'account') as unknown as JsonValue) })
    .where('id', '=', product.id).execute();
}
async function refresh(f: Fixture, days: number) {
  await f.repository.update(f.product.id, { sourceData: { ...f.evidence.sourceData, warranty_info: `质保期限: ${days}天` } });
}
async function latestAudit(f: Fixture) {
  return db.selectFrom('product_change_events').selectAll().where('product_id', '=', f.product.id)
    .where(sql<boolean>`payload ? 'sourceChangeReuse'`).orderBy('id', 'desc').executeTakeFirstOrThrow();
}
async function retained(f: Fixture) {
  return !!await db.selectFrom('standard_product_members').select('product_id').where('product_id', '=', f.product.id).executeTakeFirst();
}
async function authorized(f: Fixture) {
  return db.transaction().execute(tx => readSourceChangeReusedProducts(tx, [f.product.id]));
}
async function setAuditVersions(f: Fixture, versions: Record<string, string> | null) {
  const audit = await latestAudit(f);
  await db.updateTable('product_change_events').set({ payload: versions
    ? sql`jsonb_set(payload, '{sourceChangeReuse,standardizationVersions}', ${JSON.stringify(versions)}::jsonb)`
    : sql`payload #- '{sourceChangeReuse,standardizationVersions}'` }).where('id', '=', audit.id).execute();
}

for (const key of identityKeys) {
  test(`first AI reuse rejects an obsolete ${key} result`, async () => {
    const f = await fixture();
    await db.updateTable('ai_jobs').set({ pipeline_versions: jsonb({ ...PIPELINE_VERSIONS, [key]: 'obsolete' }) }).where('id', '=', f.job.id).execute();
    await refresh(f, 14);
    assert.equal(await retained(f), false);
  });
  test(`an obsolete ${key} audit cannot authorize workers`, async () => {
    const f = await fixture();
    await refresh(f, 14);
    assert.equal(await retained(f), true);
    await refillFeatures(f);
    // Stored versions from the previous deployment are compared with the current stage projection.
    await setAuditVersions(f, { ...taskResultVersions('standardization'), [key]: 'obsolete' });
    assert.deepEqual(await authorized(f), []);
  });
  test(`an obsolete ${key} audit cannot extend its AI reuse chain`, async () => {
    const f = await fixture();
    await refresh(f, 14);
    await refillFeatures(f);
    await setAuditVersions(f, { ...taskResultVersions('standardization'), [key]: 'obsolete' });
    await refresh(f, 21);
    assert.equal(await retained(f), false);
    assert.equal((await latestAudit(f)).content_version, 2n);
  });
}

test('identity evidence still authorizes bounded reuse after task removal', async () => {
  const sample = await fixture();
  await db.transaction().execute(async tx => {
    await retainProductOutcomes(tx, [sample.job.id]);
    await tx.deleteFrom('ai_jobs').where('id', '=', sample.job.id).execute();
  });
  await refresh(sample, 14);
  assert.equal(await retained(sample), true);
  assert.deepEqual(await authorized(sample), [sample.product.id]);
});

test('legacy AI audits without identity versions fail closed', async () => {
  const f = await fixture();
  await refresh(f, 14);
  await refillFeatures(f);
  await setAuditVersions(f, null);
  assert.deepEqual(await authorized(f), []);
  await refresh(f, 21);
  assert.equal(await retained(f), false);
});

for (const key of ['membershipPolicy', 'membershipFeaturePrompt', 'tagValidation', 'reviewWorkflow', 'attributeOrder'] as const) {
  test(`${key} changes do not invalidate first or chained identity reuse`, async () => {
    const f = await fixture();
    await db.updateTable('ai_jobs').set({ pipeline_versions: jsonb({ ...PIPELINE_VERSIONS, [key]: 'unrelated-old' }) }).where('id', '=', f.job.id).execute();
    await refresh(f, 14);
    assert.equal(await retained(f), true);
    const first = await latestAudit(f);
    const proof = (first.payload as { sourceChangeReuse: { standardizationVersions?: Record<string, string> } }).sourceChangeReuse;
    assert.ok(proof.standardizationVersions, 'first audit must carry validated identity stage versions');
    assert.equal(key in proof.standardizationVersions, false, 'unrelated stages must not enter the identity version binding');
    await refillFeatures(f);
    await setAuditVersions(f, { ...taskResultVersions('standardization'), [key]: 'unrelated-old' });
    assert.deepEqual(await authorized(f), [f.product.id]);
    await refresh(f, 21);
    assert.equal(await retained(f), true);
    assert.deepEqual(await authorized(f), [f.product.id]);
  });
}

test('audit lookup and mostly unaudited product scans use the partial product-version index', async () => {
  const index = await sql<{ indexdef: string }>`select indexdef from pg_indexes
    where schemaname = current_schema() and indexname = 'product_change_events_source_reuse'`.execute(db);
  assert.equal(index.rows.length, 1, 'migration must provide the audit lookup index');
  const f = await fixture();
  await refresh(f, 14);
  const missingQuery = auditQueries.at(-1)!;
  await refillFeatures(f);
  await refresh(f, 21);
  const matchingQuery = auditQueries.at(-1)!;
  const audit = await latestAudit(f);
  await sql`insert into products (shop_id, external_id, name, normalized_key, url, content_fingerprint)
    select ${f.shop.id}, 'plan-' || n, 'Plan fixture ' || n, 'plan-' || n, '', 'plan-' || n
    from generate_series(1, 2999) n`.execute(db);
  await sql`insert into standard_product_members (product_id, standard_product_id, assignment_source, publication_state)
    select id, ${f.standard.id}, 'ai', 'published' from products where shop_id = ${f.shop.id} and id <> ${f.product.id}`.execute(db);
  await sql`insert into product_change_events (product_id, shop_id, content_version, fingerprint, event_type, payload)
    select p.id, p.shop_id, p.content_version, p.content_fingerprint, 'evidence_changed', '{}'::jsonb
    from products p cross join generate_series(1, 10) n where p.shop_id = ${f.shop.id}`.execute(db);
  await sql`insert into product_change_events (product_id, shop_id, content_version, fingerprint, event_type, payload)
    select p.id, p.shop_id, p.content_version, p.content_fingerprint, 'evidence_changed',
      jsonb_set(${JSON.stringify(audit.payload)}::jsonb, '{sourceChangeReuse,revision}', '"0"'::jsonb)
    from products p where p.shop_id = ${f.shop.id} and p.id <> ${f.product.id} and p.id % 30 = 0`.execute(db);
  await sql`analyze product_change_events`.execute(db);
  await sql`analyze products`.execute(db);
  await sql`analyze standard_product_members`.execute(db);
  const scan = db.selectFrom('products as p').innerJoin('shops as s', 's.id', 'p.shop_id')
    .innerJoin('standard_product_members as m', 'm.product_id', 'p.id')
    .innerJoin('standard_products as sp', 'sp.id', 'm.standard_product_id')
    .select(['p.id', currentSourceChangeReuse('p', 'm', 'sp', 's').as('reused')])
    .where('p.shop_id', '=', f.shop.id).compile();
  const plans: Record<string, unknown> = {};
  for (const [name, query] of Object.entries({ missingAudit: missingQuery, matchingAudit: matchingQuery, mostlyUnauditedProducts: scan })) {
    const plan = await db.executeQuery({ ...query, sql: `explain (analyze, buffers, format json) ${query.sql}` });
    plans[name] = { sql: query.sql, parameters: query.parameters, plan: plan.rows };
    assert.ok(JSON.stringify(plan.rows).includes('"Index Name":"product_change_events_source_reuse"'), `${name} must use the partial index without disabling sequential scans`);
  }
  if (process.env.SOURCE_CHANGE_EXPLAIN_OUTPUT) {
    mkdirSync(process.env.SOURCE_CHANGE_EXPLAIN_OUTPUT, { recursive: true });
    writeFileSync(`${process.env.SOURCE_CHANGE_EXPLAIN_OUTPUT}/audit-index-explain.json`,
      JSON.stringify({ productsInScan: 3000, ordinaryEventsAdded: 30000, indexedAuditProductsApproximately: 101,
        enableSeqscanOverridden: false, plans }, (_, value) => typeof value === 'bigint' ? String(value) : value, 2) + '\n');
  }
});
