import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider, migrateToLatest } from '../scripts/migrate.js';
import type { DatabaseSchema } from '../src/database/types.js';
import { prepareLegacyMembershipSource, up as repairLegacyMembershipSource } from '../src/database/migrations/071_legacy_membership_source_20261203.js';

const previous = '070_assistant_recovery_budget_20261130';
const target = '071_legacy_membership_source_20261203';
const legacy = await readFile(new URL('./fixtures/legacy_membership_source_20261203.sql', import.meta.url), 'utf8');
const runNode = promisify(execFile);

async function withSchema(
  run: (pool: Pool, database: Kysely<DatabaseSchema>, migrator: Migrator) => Promise<void>,
  baseline: string | null = previous,
) {
  assert.ok(process.env.TEST_DATABASE_URL, 'An isolated TEST_DATABASE_URL is required');
  const schema = `legacy_source_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`, max: 1 });
  const database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
  const previousSchema = process.env.PG_SCHEMA;
  process.env.PG_SCHEMA = schema;
  try {
    await admin.query(`create schema "${schema}"`);
    const migrator = new Migrator({ db: database, provider: migrationProvider, migrationTableSchema: schema });
    if (baseline) assert.ifError((await migrator.migrateTo(baseline)).error);
    await run(pool, database, migrator);
  } finally {
    if (previousSchema === undefined) delete process.env.PG_SCHEMA;
    else process.env.PG_SCHEMA = previousSchema;
    await database.destroy();
    await admin.query(`drop schema if exists "${schema}" cascade`);
    await admin.end();
  }
}

async function installLegacy(pool: Pool, mixed = false) {
  if (!mixed) await pool.query(`
    drop trigger invalidate_membership_features on products;
    drop trigger invalidate_membership_shop_features on shops;
    drop function invalidate_membership_features();
    drop function invalidate_membership_shop_features();`);
  await pool.query(legacy);
}

async function seed(pool: Pool) {
  const shops = (await pool.query(`insert into shops (name, platform, protocol, url) values
    ('Source', 'test', 'test', 'https://www.16688.com.cn/shop/source'),
    ('Control', 'test', 'test', 'https://control.invalid')
    returning id`)).rows;
  const standards = (await pool.query(`insert into standard_products
    (name, canonical_family, canonical_product, canonical_tier, verification_state, catalog_definition) values
    ('ChatGPT Plus', 'openai', 'chatgpt', 'plus', 'verified', 'ChatGPT Plus subscription'),
    ('Gmail', 'google', 'gmail', 'standard', 'verified', 'Gmail account') returning id`)).rows;
  for (const [index, [source, state, features]] of [
    ['ai', 'published', true], ['human', 'published', true], ['ai', 'published', false],
    ['ai', 'provisional', true], ['ai', 'published', true], ['ai', 'published', true],
    ['human', 'quarantined', true],
  ].entries()) {
    const product = (await pool.query(`insert into products
      (shop_id, external_id, name, normalized_key, url, membership_features)
      values ($1,$2,'Product',$2,'https://product.invalid',$3::jsonb) returning id`,
    [shops[index === 5 ? 1 : 0].id, String(index), features ? '{"test":"features"}' : null])).rows[0];
    await pool.query(`insert into standard_product_members
      (standard_product_id, product_id, assignment_source, publication_state) values ($1,$2,$3,$4)`,
    [standards[index === 4 ? 1 : 0].id, product.id, source, state]);
  }
  return { shop: shops[0].id, otherShop: shops[1].id };
}

async function snapshot(pool: Pool) {
  return {
    products: (await pool.query('select * from products order by id')).rows,
    members: (await pool.query('select * from standard_product_members order by product_id')).rows,
    decisions: (await pool.query('select * from product_standardization_decisions order by id')).rows,
  };
}

async function triggerState(pool: Pool) {
  return (await pool.query(`select c.relname, t.tgname, p.proname, t.tgenabled
    from pg_trigger t join pg_class c on c.oid=t.tgrelid
    join pg_namespace n on n.oid=c.relnamespace join pg_proc p on p.oid=t.tgfoid
    where n.nspname=current_schema() and not t.tgisinternal
      and p.proname like 'invalidate_membership_%' order by c.relname,t.tgname`)).rows;
}

async function sourceSchemaState(pool: Pool) {
  return {
    ...await snapshot(pool),
    shops: (await pool.query('select * from shops order by id')).rows,
    ledger: (await pool.query('select * from kysely_migration order by name')).rows,
    functions: (await pool.query(`select p.oid, pg_get_functiondef(p.oid) as definition
      from pg_proc p where p.pronamespace=current_schema()::regnamespace and p.prokind in ('f','p')
      order by p.oid`)).rows,
    triggers: (await pool.query(`select t.oid, pg_get_triggerdef(t.oid) as definition, t.tgenabled
      from pg_trigger t join pg_class c on c.oid=t.tgrelid
      where c.relnamespace=current_schema()::regnamespace order by t.oid`)).rows,
  };
}

for (const mode of ['clean', 'legacy', 'mixed'] as const) {
  test(`${mode} source triggers converge without changing identity, data or audit history`, async () => {
    await withSchema(async (pool, database, migrator) => {
      const { shop, otherShop } = await seed(pool);
      if (mode !== 'clean') await installLegacy(pool, mode === 'mixed');
      if (mode === 'mixed') await pool.query(`alter trigger invalidate_membership_shop_source on shops rename to old_shop_source_alias`);
      const before = await snapshot(pool);
      assert.ifError((await migrator.migrateTo(target)).error);
      assert.deepEqual(await snapshot(pool), before, 'migration must not republish or rewrite history');

      await pool.query(`update shops set url='https://changed.invalid' where id=$1`, [shop]);
      const changed = await snapshot(pool);
      assert.deepEqual(changed.members, before.members, 'shop URL changes must preserve every publication state and identity');
      assert.deepEqual(changed.decisions, before.decisions, 'source invalidation must not manufacture human decisions');
      for (const product of before.products) {
        const current = changed.products.find(row => row.id === product.id)!;
        const invalidated = product.shop_id === shop && product.membership_features !== null;
        assert.deepEqual(current.membership_features, invalidated ? null : product.membership_features);
        assert.equal(current.standardization_revision, product.standardization_revision + (invalidated ? 1n : 0n));
      }
      const migration = (await migrationProvider.getMigrations())[target];
      assert.ok(migration, 'FileMigrationProvider must discover 071');
      assert.deepEqual(await triggerState(pool), [
        { relname: 'products', tgname: 'invalidate_membership_features', proname: 'invalidate_membership_features', tgenabled: 'O' },
        { relname: 'shops', tgname: 'invalidate_membership_shop_features', proname: 'invalidate_membership_shop_features', tgenabled: 'O' },
      ]);
      assert.deepEqual((await pool.query(`select proname from pg_proc
        where pronamespace=current_schema()::regnamespace
          and proname in ('invalidate_membership_classification','invalidate_membership_shop_source')`)).rows, []);

      await migration.up(database);
      assert.deepEqual(await snapshot(pool), changed, 'repeated up must not touch data');
      assert.ifError((await migrator.migrateTo(previous)).error);
      assert.deepEqual(await snapshot(pool), changed, 'down must not restore destructive invalidation');
      assert.ifError((await migrator.migrateToLatest()).error);

      const product = changed.products.find(row => row.shop_id === shop)!;
      for (const update of [
        `update shops set url=url where id=$1`,
        `update shops set name='Cosmetic' where id=$1`,
        `update shops set protocol='changed' where id=$1`,
        `update shops set platform='changed' where id=$1`,
        `update products set content_version=content_version+1 where id=$1`,
        `update products set content_fingerprint='changed' where id=$1`,
        `update products set shop_id=${otherShop} where id=$1`,
      ]) {
        await pool.query(`update products set membership_features='{"test":"features"}'::jsonb where id=$1`, [product.id]);
        const prior = await snapshot(pool);
        const priorProduct = prior.products.find(row => row.id === product.id)!;
        await pool.query(update, [update.includes('update shops') ? shop : product.id]);
        const after = await snapshot(pool);
        assert.deepEqual(after.members, before.members, update);
        assert.deepEqual(after.decisions, before.decisions, update);
        const current = after.products.find(row => row.id === product.id)!;
        const invalidates = !update.includes('url=url') && !update.includes("name='Cosmetic'");
        assert.deepEqual(current.membership_features, invalidates ? null : priorProduct.membership_features, update);
        assert.equal(current.standardization_revision, priorProduct.standardization_revision + (invalidates ? 1n : 0n), update);
      }
    });
  });
}

test('unknown dependencies abort the entire repair without CASCADE or a migration ledger entry', async () => {
  await withSchema(async (pool, database) => {
    await seed(pool);
    await installLegacy(pool);
    await pool.query(`create table unrelated_source (id bigint);
      create trigger unrelated_dependency after update on unrelated_source
      for each row execute function invalidate_membership_shop_source()`);
    const before = await snapshot(pool), triggers = await triggerState(pool);
    const ledger = (await pool.query('select * from kysely_migration order by name')).rows;
    const shops = (await pool.query('select * from shops order by id')).rows;
    await assert.rejects(migrateToLatest(database), { code: '2BP01' });
    assert.deepEqual(await snapshot(pool), before);
    assert.deepEqual(await triggerState(pool), triggers, 'known trigger removal must roll back too');
    assert.deepEqual((await pool.query('select * from kysely_migration order by name')).rows, ledger);
    assert.deepEqual((await pool.query('select * from shops order by id')).rows, shops, '068 must not run after preflight failure');
  }, '067_standard_product_analytics_20261129');
});

test('public migrateToLatest protects legacy 067 before executing 068 without manual repair', async () => {
  await withSchema(async (pool, database) => {
    const { shop } = await seed(pool);
    await installLegacy(pool);
    const before = await snapshot(pool);
    const ledger = (await pool.query('select * from kysely_migration order by name')).rows;
    await migrateToLatest(database);
    assert.equal((await pool.query('select url from shops where id=$1', [shop])).rows[0].url,
      'https://www.16688.store/shop/source');
    const after = await snapshot(pool);
    assert.deepEqual(after.members, before.members);
    assert.deepEqual(after.decisions, before.decisions);
    for (const product of before.products) {
      const current = after.products.find(row => row.id === product.id)!;
      const invalidated = product.shop_id === shop && product.membership_features !== null;
      assert.deepEqual(current.membership_features, invalidated ? null : product.membership_features);
      assert.equal(current.standardization_revision, product.standardization_revision + (invalidated ? 1n : 0n));
    }
    assert.deepEqual((await pool.query('select * from kysely_migration where name <= $1 order by name',
      ['067_standard_product_analytics_20261129'])).rows, ledger);
    assert.equal((await pool.query('select count(*)::int as n from kysely_migration where name=$1', [target])).rows[0].n, 1);
  }, '067_standard_product_analytics_20261129');
});

test('CLI --to protects legacy 067 before 068 and leaves 071 unrecorded until its ordered migration', async () => {
  await withSchema(async (pool, database) => {
    const { shop } = await seed(pool);
    await installLegacy(pool);
    const before = await snapshot(pool);
    const ledger = (await pool.query('select * from kysely_migration order by name')).rows;
    const run = () => runNode(process.execPath, [
      '--import', 'tsx', fileURLToPath(new URL('../scripts/migrate.ts', import.meta.url)),
      '--to', '068_16688_domain_20261129',
    ], { env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL }, timeout: 30_000 });
    await run();
    const after = await snapshot(pool);
    assert.deepEqual(after.members, before.members);
    assert.deepEqual(after.decisions, before.decisions);
    assert.equal((await pool.query('select url from shops where id=$1', [shop])).rows[0].url,
      'https://www.16688.store/shop/source');
    assert.deepEqual((await pool.query('select * from kysely_migration where name <= $1 order by name',
      ['067_standard_product_analytics_20261129'])).rows, ledger);
    assert.deepEqual((await pool.query('select name from kysely_migration where name=$1', [target])).rows, []);
    await run();
    assert.deepEqual(await snapshot(pool), after, 'repeating --to must not re-invalidate features');
    await migrateToLatest(database);
    assert.deepEqual(await snapshot(pool), {
      ...after, products: after.products.map(product => ({ ...product, excluded_content_version: null })),
    });
    assert.equal((await pool.query('select count(*)::int as n from kysely_migration where name=$1', [target])).rows[0].n, 1);
  }, '067_standard_product_analytics_20261129');
});

test('public migrateToLatest initializes an empty schema without prematurely installing source triggers', async () => {
  await withSchema(async (pool, database) => {
    await migrateToLatest(database);
    assert.equal((await pool.query('select count(*)::int as n from kysely_migration where name=$1', [target])).rows[0].n, 1);
    assert.deepEqual((await pool.query(`select proname from pg_proc where pronamespace=current_schema()::regnamespace
      and proname in ('invalidate_membership_classification','invalidate_membership_shop_source')`)).rows, []);
    assert.equal((await triggerState(pool)).length, 2);
  }, null);
});

test('the deployable preflight also repairs a product-only legacy binding without recording a migration', async () => {
  await withSchema(async (pool, database) => {
    await seed(pool);
    await installLegacy(pool, true);
    await pool.query(`drop trigger invalidate_membership_shop_source on shops;
      drop function invalidate_membership_shop_source();
      alter trigger invalidate_membership_classification on products rename to old_product_source_alias`);
    const before = await snapshot(pool);
    const ledger = (await pool.query('select * from kysely_migration order by name')).rows;
    await prepareLegacyMembershipSource(database, process.env.PG_SCHEMA!);
    await prepareLegacyMembershipSource(database, process.env.PG_SCHEMA!);
    assert.deepEqual(await snapshot(pool), before);
    assert.deepEqual((await pool.query('select * from kysely_migration order by name')).rows, ledger);
    assert.deepEqual((await triggerState(pool)).map(row => row.proname),
      ['invalidate_membership_features', 'invalidate_membership_shop_features']);
  });
});

for (const entry of ['preflight', 'public latest', 'explicit up'] as const) {
  test(`${entry} never repairs a neighbor when the requested schema is missing from search_path`, async () => {
    await withSchema(async (pool) => {
      await seed(pool);
      await installLegacy(pool);
      const neighbor = process.env.PG_SCHEMA!;
      const requested = `missing_source_${randomUUID().replaceAll('-', '')}`;
      const fallbackPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL,
        options: `-c search_path=${requested},${neighbor},public`, max: 1 });
      const fallback = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: fallbackPool }) });
      const before = await sourceSchemaState(pool);
      try {
        assert.equal((await fallbackPool.query('select current_schema() as name')).rows[0].name, neighbor);
        process.env.PG_SCHEMA = requested;
        if (entry === 'preflight') {
          await prepareLegacyMembershipSource(fallback, requested);
        } else if (entry === 'explicit up') {
          await assert.rejects(repairLegacyMembershipSource(fallback, requested), /schema/i);
        } else {
          await migrateToLatest(fallback);
          assert.equal((await fallbackPool.query('select current_schema() as name')).rows[0].name, requested);
          assert.equal((await fallbackPool.query('select count(*)::int as n from kysely_migration where name=$1', [target])).rows[0].n, 1);
        }
        assert.deepEqual(await sourceSchemaState(pool), before, 'neighbor functions, triggers, data and ledger must remain intact');
        if (entry !== 'public latest') {
          assert.deepEqual((await pool.query('select nspname from pg_namespace where nspname=$1', [requested])).rows, []);
        }
      } finally {
        process.env.PG_SCHEMA = neighbor;
        await fallback.destroy();
        await pool.query(`drop schema if exists "${requested}" cascade`);
      }
    });
  });
}
