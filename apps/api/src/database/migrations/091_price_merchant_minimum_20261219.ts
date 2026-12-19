import { sql, type Kysely } from 'kysely';

async function migrate<DB>(database: Kysely<DB>, reverse: boolean): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(transaction => migrate(transaction, reverse));
  await sql`lock table products, offers, catalog_read_offers, catalog_read_offer_prices in share row exclusive mode`.execute(database);
  const result = await sql<{ definition: string }>`select pg_get_functiondef(
    'refresh_catalog_read_offers(bigint[])'::regprocedure) as definition`.execute(database);
  const definition = result.rows[0]!.definition;
  const start = definition.indexOf('insert into catalog_read_offer_prices');
  if (start < 0) throw new Error('Unexpected price projection');
  let prices = definition.slice(start);
  for (const [original, addition] of [
    ['product_id, standard_product_id, shop_id, listed_price', ', merchant_minimum'],
    ['settlement_quantity = excluded.settlement_quantity', ', merchant_minimum = excluded.merchant_minimum'],
    ['stored.settlement_kind, stored.settlement_quantity', ', stored.merchant_minimum'],
    ['excluded.settlement_kind, excluded.settlement_quantity', ', excluded.merchant_minimum'],
  ] as const) {
    const before = reverse ? original + addition : original;
    if (!prices.includes(before)) throw new Error(`Unexpected price projection: ${before}`);
    prices = prices.replaceAll(before, reverse ? original : original + addition);
  }
  if (!reverse) await sql`alter table catalog_read_offer_prices add column merchant_minimum jsonb`.execute(database);
  await sql.raw(definition.slice(0, start) + prices).execute(database);
  if (reverse) await sql`alter table catalog_read_offer_prices drop column merchant_minimum`.execute(database);
  else await sql`update catalog_read_offer_prices p set merchant_minimum = r.merchant_minimum
    from catalog_read_offers r where p.product_id = r.product_id and r.merchant_minimum is not null`.execute(database);
}

export const up = <DB>(database: Kysely<DB>) => migrate(database, false);
export const down = <DB>(database: Kysely<DB>) => migrate(database, true);
