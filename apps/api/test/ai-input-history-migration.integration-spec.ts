import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';

let admin: Pool;
before(() => { assert.ok(process.env.TEST_DATABASE_URL); admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL }); });
after(async () => { await admin?.end(); });

async function withSchema(run: (database: Pool) => Promise<void>) {
  const schema = 'input_history_' + Date.now();
  await admin.query(`create schema ${schema}`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public` });
  const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
  try {
    const migrator = new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema });
    assert.ifError((await migrator.migrateTo('114_admin_security_20261231')).error);
    await run(pool);
    assert.ifError((await migrator.migrateToLatest()).error);
    assert.deepEqual((await pool.query('select * from product_identity_results')).rows, []);
  } finally { await db.destroy(); await admin.query(`drop schema ${schema} cascade`); }
}

test('distinct SKU inputs with equal hashes migrate without manufacturing decisions', async () => {
  await withSchema(async pool => {
    await pool.query(`insert into ai_jobs(id,model,status,total) values(1,'mock','queued',2);
      insert into ai_job_inputs(job_id,input_id,fingerprint,payload) values (1,1,'same','{}'),(1,2,'same','{}')`);
    await assert.rejects(pool.query(`insert into ai_job_inputs(job_id,input_id,fingerprint,payload)
      values(1,2,'different','{}')`), { code: '23505' });
  });
});
