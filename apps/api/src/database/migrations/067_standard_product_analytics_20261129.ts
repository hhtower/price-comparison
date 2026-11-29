import { sql, type Kysely } from 'kysely';

const previousActions = [
  'search', 'filter', 'product_detail', 'outbound', 'shop_submit', 'report_submit', 'ai_test', 'ip_test',
  'reference_open', 'reference_product', 'reference_plans_open', 'reference_plan_select',
  'assistant_open', 'assistant_ask', 'assistant_reply', 'assistant_failure', 'assistant_cancelled',
  'assistant_connection', 'assistant_quote_detail', 'assistant_outbound',
];

export async function up(database: Kysely<unknown>): Promise<void> {
  // Historical identities survive catalog deletion; existing events remain unassociated.
  await sql`alter table analytics_actions add column standard_product_id bigint,
    drop constraint analytics_actions_name_check,
    add constraint analytics_actions_name_check check (name in (
      ${sql.join([...previousActions, 'product_view'].map(name => sql.lit(name)))}
    )),
    add constraint analytics_actions_standard_product_check check (
      (standard_product_id is null or (standard_product_id > 0 and name in (
        'product_view', 'product_detail', 'outbound', 'assistant_quote_detail', 'assistant_outbound'
      ))) and (name <> 'product_view' or standard_product_id is not null)
    )`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  await sql`lock table analytics_actions in access exclusive mode`.execute(database);
  const existing = await sql`select 1 from analytics_actions where standard_product_id is not null limit 1`.execute(database);
  if (existing.rows.length) throw new Error('Cannot discard standard product analytics history');
  await sql`alter table analytics_actions drop constraint analytics_actions_standard_product_check,
    drop constraint analytics_actions_name_check,
    add constraint analytics_actions_name_check check (name in (
      ${sql.join(previousActions.map(name => sql.lit(name)))}
    )), drop column standard_product_id`.execute(database);
}
