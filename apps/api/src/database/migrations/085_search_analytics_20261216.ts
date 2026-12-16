import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table analytics_actions add column search_term varchar(64), add column search_empty boolean,
    add constraint analytics_actions_search_check check (
      (search_term is null and search_empty is null) or
      (name = 'search' and search_term is not null and btrim(search_term) <> '' and search_empty is not null)
    )`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`lock table analytics_actions in access exclusive mode`.execute(database);
  const existing = await sql`select 1 from analytics_actions where search_term is not null limit 1`.execute(database);
  if (existing.rows.length) throw new Error('Cannot discard search analytics history');
  await sql`alter table analytics_actions drop constraint analytics_actions_search_check,
    drop column search_term, drop column search_empty`.execute(database);
}
