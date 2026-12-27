import { sql, type Kysely } from 'kysely';

async function installTrigger<DB>(database: Kysely<DB>, scoped: boolean): Promise<void> {
  await sql`create or replace function catalog_summary_changes_update() returns trigger
    language plpgsql set search_path from current as $function$
    begin
      insert into catalog_projection_changes (standard_product_id ${scoped ? sql`, affected_shop_id` : sql``})
        select distinct changed.standard_product_id ${scoped ? sql`, changed.shop_id` : sql``}
        from new_rows n join old_rows o using (product_id)
        cross join lateral (values (n.standard_product_id, n.shop_id), (o.standard_product_id, o.shop_id))
          changed(standard_product_id, shop_id)
        where (n.standard_product_id, n.shop_id, n.currency, n.price, n.available, n.captured_at, n.sold_count)
          is distinct from (o.standard_product_id, o.shop_id, o.currency, o.price, o.available, o.captured_at, o.sold_count);
      return null;
    end $function$`.execute(database);
}

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table catalog_read_offer_prices in share row exclusive mode`.execute(database);
  await sql`alter table catalog_projection_changes add column affected_shop_id bigint,
    add column queued_at timestamptz not null default now()`.execute(database);
  await sql`create index catalog_projection_changes_age on catalog_projection_changes (queued_at)`.execute(database);
  await installTrigger(database, true);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(down);
  await sql`lock table catalog_read_offer_prices in share row exclusive mode`.execute(database);
  await installTrigger(database, false);
  await sql`alter table catalog_projection_changes drop column affected_shop_id, drop column queued_at`.execute(database);
}
