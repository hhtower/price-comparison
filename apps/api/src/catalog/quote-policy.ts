import { sql, type RawBuilder } from 'kysely';
import { MEMBERSHIP_POLICY_VERSION } from '@price-comparison/catalog/membership-policy';

export function hasCheckoutEvidence(spec: RawBuilder<unknown>, tags: RawBuilder<unknown>) {
  return sql`${tags} is not null and (btrim(${spec}) <> '' or jsonb_array_length(${tags}) > 0)`;
}

export function checkoutKey(row: 'r' | 'winners' = 'r', kind = sql`(select kind from catalog_membership_kinds
  where product_id = r.product_id and policy_version = ${MEMBERSHIP_POLICY_VERSION})`) {
  const offer = sql.table(row);
  return sql`case when ${hasCheckoutEvidence(sql`${offer}.product_spec`, sql`${offer}.tags`)} then
    encode(sha256(convert_to(jsonb_build_array(${offer}.product_spec, ${offer}.tags, ${kind},
      ${offer}.settlement_payment_method)::text, 'UTF8')), 'hex') end`;
}

export const checkoutTotal = sql`case when r.settlement_kind = 'verified' and r.settlement_quantity > 1 then (
  select case when o.captured_at = r.captured_at and o.currency = r.currency
    and o.settlement_kind = 'verified' and o.settlement_verified_at = r.settlement_verified_at
    and o.settlement_quantity = r.settlement_quantity and o.settlement_price = r.settlement_price
    and o.settlement_payment_method = r.settlement_payment_method then o.settlement_total_amount end
  from offers o where o.product_id = r.product_id
  order by o.captured_at desc, o.id desc limit 1
) end`;

export function verifiedTotal(quantity: number) {
  return quantity === 1 ? sql`r.settlement_price` : checkoutTotal;
}

export function verifiedCheckout(quantity: number, now = sql`now()`) {
  return sql`r.available and r.settlement_kind = 'verified' and r.settlement_quantity = ${quantity}
    and r.settlement_price >= 0 and r.settlement_price < 'Infinity'::numeric
    and nullif(btrim(r.settlement_payment_method), '') is not null
    and r.captured_at <= ${now} and r.settlement_verified_at <= ${now}
    and (r.merchant_minimum is null or r.merchant_minimum <= to_jsonb(${quantity}::int))
    and (r.stock_quantity is null or r.stock_quantity >= ${quantity})`;
}

export function commonPriceRanges(verifiedOffers: RawBuilder<unknown>) {
  return sql`select sku, percentile_disc(array[0.25, 0.75]) within group (order by low)::text[] as common
    from (
      select sku, shop_id, min(price) as low from (${verifiedOffers}) verified_offers
      where price is not null group by sku, shop_id
    ) shop_lows group by sku having count(*) >= 5`;
}

export const CATALOG_QUOTE_POLICY = Symbol('CATALOG_QUOTE_POLICY');
export interface QuotePolicy { readonly now: () => number; readonly ttlMs: number }
export function defaultQuotePolicy(environment: NodeJS.ProcessEnv = process.env): QuotePolicy {
  const raw = environment.CATALOG_QUOTE_TTL_MS?.trim();
  const ttlMs = raw ? Number(raw) : 8_100_000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
    throw new Error('CATALOG_QUOTE_TTL_MS must be a positive integer');
  }
  return { now: () => Date.now(), ttlMs };
}
