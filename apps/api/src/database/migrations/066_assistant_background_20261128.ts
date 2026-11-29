import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table assistant_turns add column background jsonb not null default '[]'::jsonb`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table assistant_turns drop column background`.execute(database);
}
