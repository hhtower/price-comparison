import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`create index offer_price_history_checkout_daily on offer_price_history
    (standard_product_id, currency, quantity, jsonb_hash_extended(purchase_tags, 0), hashtextextended(spec, 0),
      ((verified_at at time zone 'Asia/Shanghai')::date), total_amount, verified_at desc, (product_id + 0), id desc)
    where settlement_kind = 'verified' and total_amount is not null and purchase_tags is not null`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`drop index offer_price_history_checkout_daily`.execute(database);
}
