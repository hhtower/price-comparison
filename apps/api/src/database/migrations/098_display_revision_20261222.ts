import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table standard_products add column display_revision bigint not null default 0`.execute(database);
  await sql`alter table ai_job_input_members add column display_revision bigint not null default 0`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table ai_job_input_members drop column display_revision`.execute(database);
  await sql`alter table standard_products drop column display_revision`.execute(database);
}
