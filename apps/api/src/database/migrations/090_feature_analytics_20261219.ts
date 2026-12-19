import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table analytics_actions add column feature varchar(64),
    add constraint analytics_actions_feature_check check (feature is null or (
      standard_product_id is not null and name in ('product_detail', 'outbound') and feature ~ '^[a-z][a-z0-9_]*$'
    ))`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`lock table analytics_actions in access exclusive mode`.execute(database);
  const existing = await sql`select 1 from analytics_actions where feature is not null limit 1`.execute(database);
  if (existing.rows.length) throw new Error('Cannot discard feature analytics history');
  await sql`alter table analytics_actions drop column feature`.execute(database);
}
