import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { up, down } from '../src/database/migrations/068_16688_domain_20261129.js';

test('16688 domain migration preserves identities and history while resolving duplicate submissions', async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL is required');
  const schema = `domain_16688_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
  await admin.query(`create schema "${schema}"`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`, max: 1 });
  const database = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
  const old = 'https://www.16688.com.cn', current = 'https://www.16688.store';
  try {
    const migrator = new Migrator({ db: database, provider: migrationProvider, migrationTableSchema: schema });
    const previous = await migrator.migrateTo('067_standard_product_analytics_20261129');
    if (previous.error) throw previous.error;
    const shop = (await pool.query(`insert into shops (name,platform,protocol,url,enabled,last_error)
      values ('Original','16688','16688',$1,false,'Historical failure') returning *`, [old + '/shop/S123'])).rows[0];
    const product = (await pool.query(`insert into products (shop_id,external_id,name,normalized_key,url)
      values ($1,'G1','Product','product',$2) returning *`, [shop.id, old + '/goods/G1'])).rows[0];
    await pool.query(`insert into shop_submissions (name,url,status,shop_id,reviewed_at,reviewer) values
      ('Original',$1,'approved',$2,'2026-11-01','admin'),
      ('Duplicate',$3,'pending',null,null,null),
      ('New',$4,'pending',null,null,null),
      ('Rejected',$5,'rejected',null,'2026-11-01','admin'),
      ('Unrelated',$6,'pending',null,null,null)`,
    [old + '/shop/S123', shop.id, current + '/shop/S123', current + '/shop/S456',
      old + '/shop/S789', 'https://www.16688.com.cn.evil.example/shop/S123']);
    const submissionsBefore = (await pool.query('select * from shop_submissions order by id')).rows;
    const versionBefore = BigInt((await pool.query('select version from catalog_cache_versions where id=1')).rows[0].version);
    const migrated = await migrator.migrateTo('068_16688_domain_20261129');
    if (migrated.error) throw migrated.error;
    assert.deepEqual((await pool.query('select * from shops where id=$1', [shop.id])).rows[0],
      { ...shop, url: current + '/shop/S123', rating_revision: shop.rating_revision + 1n });
    assert.deepEqual((await pool.query('select * from products where id=$1', [product.id])).rows[0],
      { ...product, url: current + '/goods/G1' });
    const after = (await pool.query('select * from shop_submissions order by id')).rows;
    assert.equal(after.length, submissionsBefore.length);
    assert.deepEqual(after.filter(row => row.name !== 'Duplicate'), submissionsBefore.filter(row => row.name !== 'Duplicate'));
    const duplicate = after.find(row => row.name === 'Duplicate');
    assert.deepEqual(duplicate, { ...submissionsBefore[1], status: 'approved', shop_id: shop.id,
      reviewed_at: duplicate.reviewed_at, reviewer: 'migration:16688-domain-20261129' });
    assert.ok(duplicate.reviewed_at instanceof Date);
    assert.ok(BigInt((await pool.query('select version from catalog_cache_versions where id=1')).rows[0].version) > versionBefore);
    const migratedVersion = (await pool.query('select version from catalog_cache_versions where id=1')).rows[0].version;
    await up(database);
    await down();
    assert.deepEqual((await pool.query('select * from shop_submissions order by id')).rows, after);
    assert.equal((await pool.query('select version from catalog_cache_versions where id=1')).rows[0].version, migratedVersion);
    await pool.query(`insert into shops (name,platform,protocol,url) values
      ('Legacy conflict','16688','16688',$1),('Current conflict','16688','16688',$2),
      ('Other legacy','16688','16688',$3)`, [old + '/shop/conflict', current + '/shop/conflict', old + '/shop/other']);
    const conflictBefore = (await pool.query('select * from shops order by id')).rows;
    await assert.rejects(up(database), { code: '23505' });
    assert.deepEqual((await pool.query('select * from shops order by id')).rows, conflictBefore);
  } finally {
    await database.destroy();
    await admin.query(`drop schema "${schema}" cascade`);
    await admin.end();
  }
});
