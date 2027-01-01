import { sql, type Selectable } from 'kysely';
import type { OfferTable } from '../database/types.js';

type Listing = Pick<Selectable<OfferTable>, 'id' | 'product_id' | 'price' | 'currency' | 'captured_at' | 'stock_available' | 'is_stale'>;

export const listings = sql<Listing>`(select id, product_id, price, currency, captured_at, stock_available, is_stale from offers)`;

export const checkoutTotal = sql`case when r.settlement_kind = 'verified' and r.settlement_quantity > 1 then (
  select case when o.captured_at = r.captured_at and o.currency = r.currency
    and o.settlement_kind = 'verified' and o.settlement_verified_at = r.settlement_verified_at
    and o.settlement_quantity = r.settlement_quantity and o.settlement_price = r.settlement_price
    and o.settlement_payment_method = r.settlement_payment_method then o.settlement_total_amount end
  from offers o where o.product_id = r.product_id
  order by o.captured_at desc, o.id desc limit 1
) end`;
