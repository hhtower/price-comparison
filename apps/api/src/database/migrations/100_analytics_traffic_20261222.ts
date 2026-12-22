import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table analytics_visits add column traffic text not null default 'normal'
    check (traffic in ('normal', 'crawler', 'suspect'))`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`lock table analytics_visits in access exclusive mode`.execute(database);
  const existing = await sql`select 1 from analytics_visits where traffic <> 'normal' limit 1`.execute(database);
  if (existing.rows.length) throw new Error('Cannot discard traffic classification history');
  await sql`alter table analytics_visits drop column traffic`.execute(database);
}
