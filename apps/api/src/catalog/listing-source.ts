import { sql, type Kysely, type Selectable } from 'kysely';
import type { DatabaseSchema, OfferTable } from '../database/types.js';

type Listing = Pick<Selectable<OfferTable>, 'id' | 'product_id' | 'price' | 'currency' | 'captured_at' | 'stock_available' | 'is_stale'>;

export function reportListing(productId: bigint) {
  return sql<Listing>`(select id, product_id, price, currency, captured_at, stock_available, is_stale from offers where product_id=${productId})`;
}

export async function latestListings(database: Kysely<DatabaseSchema>, ids: bigint[]) {
  const rows = await database.selectFrom('offers').distinctOn('product_id')
    .select(['product_id', 'price', 'currency', 'stock_available'])
    .where('product_id', 'in', ids).orderBy('product_id').orderBy('captured_at', 'desc').orderBy('id', 'desc').execute();
  return new Map(rows.map(row => [row.product_id, row]));
}

export function quoteCoverage(database: Kysely<DatabaseSchema>, now: Date, staleBefore: Date, verificationWindowStart: Date, quoteFreshAfter: Date) {
  return sql<{ shop_id: bigint; eligible: string; verified: string; stale: string; priced: string;
    estimated: string; expired: string; missing: string; recently_verified: string }>`
    select coverage.* from (select latest.shop_id, count(*)::text as eligible,
      count(*) filter (where latest.captured_at < ${staleBefore})::text as stale,
      count(*) filter (where latest.price >= 0 and latest.price < 'Infinity'::numeric)::text as priced,
      count(*) filter (where latest.quote_state = 'verified')::text as verified,
      count(*) filter (where latest.quote_state = 'estimated')::text as estimated,
      count(*) filter (where latest.quote_state = 'expired')::text as expired,
      count(*) filter (where latest.quote_state = 'missing')::text as missing,
      count(*) filter (where latest.quote_state in ('verified', 'expired')
        and latest.settlement_verified_at >= ${verificationWindowStart}
        and latest.settlement_verified_at <= ${now})::text as recently_verified
    from (
      select latest.shop_id, latest.captured_at, latest.price, latest.settlement_verified_at, case
        when latest.settlement_price >= 0 and latest.settlement_price < 'Infinity'::numeric
          and latest.settlement_verified_at <= ${now} and latest.captured_at <= ${now}
          and nullif(btrim(latest.settlement_payment_method), '') is not null
        then case
          when latest.settlement_kind = 'estimated' then 'estimated'
          when latest.settlement_kind = 'verified' then case
            when least(latest.captured_at, latest.settlement_verified_at) > ${quoteFreshAfter}
              then 'verified' else 'expired' end
          else 'missing' end
        else 'missing' end as quote_state
      from catalog_read_offer_prices latest
      join standard_products sp on sp.id = latest.standard_product_id and sp.verification_state = 'verified' and not sp.hidden and sp.merged_into_id is null
      where latest.available offset 0
    ) latest group by latest.shop_id) coverage
    join shops sh on sh.id = coverage.shop_id and sh.enabled and sh.deleted_at is null`.execute(database);
}

export const checkoutTotal = sql`case when r.settlement_kind = 'verified' and r.settlement_quantity > 1 then (
  select case when o.captured_at = r.captured_at and o.currency = r.currency
    and o.settlement_kind = 'verified' and o.settlement_verified_at = r.settlement_verified_at
    and o.settlement_quantity = r.settlement_quantity and o.settlement_price = r.settlement_price
    and o.settlement_payment_method = r.settlement_payment_method then o.settlement_total_amount end
  from offers o where o.product_id = r.product_id
  order by o.captured_at desc, o.id desc limit 1
) end`;
