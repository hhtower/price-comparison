import { sql, type Kysely } from 'kysely';

const tables = ['catalog_read_shop_totals', 'catalog_read_membership_totals'];

async function updateSalesChanges(database: Kysely<unknown>, reverse = false): Promise<void> {
  const source = await sql<{ definition: string }>`select pg_get_functiondef(
    'catalog_summary_changes_update()'::regprocedure) as definition`.execute(database);
  const before = source.rows[0]!.definition;
  // A sales-only update must invalidate the published representative too.
  const after = reverse
    ? before.replace(/\b([no])\.captured_at, \1\.sold_count\b/g, '$1.captured_at')
    : before.replace(/\b([no])\.captured_at\b/g, '$1.captured_at, $1.sold_count');
  if (after === before) throw new Error('Unexpected catalog sales summary function');
  await sql.raw(after).execute(database);
}

export async function up(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table catalog_read_offer_prices in share row exclusive mode`.execute(database);
  for (const table of tables) {
    await sql`alter table ${sql.id(table)} add column sales_winner_id bigint,
      add column sales_count bigint, add column sales_price numeric`.execute(database);
  }
  await sql`create index catalog_read_offer_prices_sales on catalog_read_offer_prices
    (currency, standard_product_id, sold_count desc nulls last, price, shop_id, product_id)
    include (captured_at) where available`.execute(database);
  await updateSalesChanges(database);
  // Leave old summaries unprepared and let the existing worker backfill them.
  await sql`insert into catalog_projection_changes (standard_product_id)
    select affected.standard_product_id from (
      select standard_product_id from catalog_read_offer_prices
      union select standard_product_id from catalog_read_shop_totals
      union select standard_product_id from catalog_read_membership_totals
    ) affected where not exists (
      select 1 from catalog_projection_changes pending
      where pending.standard_product_id = affected.standard_product_id
    )`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(down);
  await sql`lock table catalog_read_offer_prices in share row exclusive mode`.execute(database);
  await updateSalesChanges(database, true);
  await sql`drop index catalog_read_offer_prices_sales`.execute(database);
  for (const table of tables) {
    await sql`alter table ${sql.id(table)} drop column sales_winner_id,
      drop column sales_count, drop column sales_price`.execute(database);
  }
}
