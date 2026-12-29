import { sql, type Kysely } from 'kysely';

async function install<DB>(db: Kysely<DB>, forward: boolean): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(tx => install(tx, forward));
  await sql`lock table offers, catalog_read_offer_prices in share row exclusive mode`.execute(db);
  if (forward) {
    await sql`alter table catalog_projection_changes add column confirmed_products bigint[]`.execute(db);
    await sql`create index catalog_pending_business on catalog_projection_changes (standard_product_id,affected_shop_id)
      where standard_product_id is not null and confirmed_products is null`.execute(db);
    await sql`drop index offers_catalog_latest, offers_latest`.execute(db);
    await sql`create index offers_product on offers (product_id)`.execute(db);
    await sql`create index catalog_read_offer_prices_shop on catalog_read_offer_prices (standard_product_id,shop_id) where available`.execute(db);
  } else {
    await sql`drop index offers_product, catalog_read_offer_prices_shop`.execute(db);
    await sql`create index offers_latest on offers (product_id,captured_at desc,id desc)
      include (price,currency,is_stale,stock_available)`.execute(db);
    await sql`create index offers_catalog_latest on offers (product_id,captured_at desc,id desc)
      where not is_stale and stock_available`.execute(db);
  }
  for (const table of ['offers', 'catalog_read_offer_prices', 'catalog_read_shop_totals', 'catalog_read_membership_totals']) {
    await sql`alter table ${sql.id(table)} ${forward ? sql`set (fillfactor=50)` : sql`reset (fillfactor)`}`.execute(db);
  }
  await sql`drop index catalog_read_offer_prices_available, catalog_read_offer_prices_sales`.execute(db);
  await sql`create index catalog_read_offer_prices_available on catalog_read_offer_prices
    (currency,standard_product_id,product_id) include (shop_id,price${forward ? sql`` : sql`,captured_at`}) where available`.execute(db);
  await sql`create index catalog_read_offer_prices_sales on catalog_read_offer_prices
    (currency,standard_product_id,sold_count desc nulls last,price,shop_id,product_id)
    ${forward ? sql`` : sql`include (captured_at)`} where available`.execute(db);
  await sql`create or replace function catalog_summary_changes_update() returns trigger
    language plpgsql set search_path from current as $function$
    begin
      insert into catalog_projection_changes (standard_product_id, affected_shop_id${forward ? sql`, confirmed_products` : sql``})
        select changed.standard_product_id, changed.shop_id${forward ? sql`,
          case when bool_and(n.available and n.price is not null and n.captured_at > o.captured_at and
            (n.standard_product_id,n.shop_id,n.currency,n.price,n.available,n.sold_count) is not distinct from
            (o.standard_product_id,o.shop_id,o.currency,o.price,o.available,o.sold_count))
          then array_agg(distinct n.product_id) end` : sql``}
        from new_rows n join old_rows o using (product_id)
        cross join lateral (values (n.standard_product_id, n.shop_id), (o.standard_product_id, o.shop_id))
          changed(standard_product_id, shop_id)
        where (n.standard_product_id, n.shop_id, n.currency, n.price, n.available, n.captured_at, n.sold_count)
          is distinct from (o.standard_product_id, o.shop_id, o.currency, o.price, o.available, o.captured_at, o.sold_count)
        group by changed.standard_product_id, changed.shop_id;
      return null;
    end $function$`.execute(db);
  if (!forward) await sql`alter table catalog_projection_changes drop column confirmed_products`.execute(db);
}

export const up = <DB>(db: Kysely<DB>) => install(db, true);
export const down = <DB>(db: Kysely<DB>) => install(db, false);
