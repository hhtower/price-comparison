import { sql, type Kysely } from 'kysely';

export async function up(database: Kysely<unknown>): Promise<void> {
  await sql`alter table shops add column last_partial_at timestamptz, add column last_failure_at timestamptz`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  await sql`alter table shops drop column last_partial_at, drop column last_failure_at`.execute(database);
}
