import { sql, type Kysely } from 'kysely';
import * as confirmation from './106_offer_confirmation_20261228.js';

const business = ['price', 'currency', 'is_stale', 'stock_available', 'stock_quantity', 'sold_count',
  'settlement_price', 'settlement_payment_method', 'settlement_kind', 'settlement_quantity'];
const values = (alias: string) => business.map(field => `${alias}.${field}`).join(', ');
const clocks = 'captured_at=delta.captured_at, settlement_verified_at=delta.settlement_verified_at';
const fields = business.map(field => `${field === 'price' ? 'listed_price' : field}=delta.${field}`).join(', ');
const refresh = 'perform refresh_catalog_read_offers(product_ids);';
const projection = `if tg_op = 'UPDATE' and cardinality(product_ids) > 0 then
          perform id from products where id=any(product_ids) order by id for no key update;
          with eligible as materialized (
            select fresh.product_id,fresh.captured_at,fresh.settlement_verified_at,${values('fresh')},
              (${values('fresh')}) is distinct from (${values('prior')}) as edited
            from new_rows fresh join old_rows prior using(id,product_id)
            join catalog_read_offers wide using(product_id)
            join catalog_read_offer_prices prices using(product_id,standard_product_id,shop_id)
            where fresh.product_id=any(product_ids) and fresh.captured_at>=prior.captured_at
              and (wide.captured_at,wide.settlement_verified_at) is not distinct from (prior.captured_at,prior.settlement_verified_at)
              and (prices.captured_at,prices.settlement_verified_at) is not distinct from (prior.captured_at,prior.settlement_verified_at)
              and not exists (select 1 from offers other where other.product_id=fresh.product_id and other.id<>fresh.id)
              and not exists (select 1 from old_rows other where other.product_id=fresh.product_id and other.id<>fresh.id)
          ), confirmed as (
            update catalog_read_offers wide set ${clocks} from eligible delta
              where not delta.edited and wide.product_id=delta.product_id returning wide.product_id
          ), revised as (
            update catalog_read_offers wide set ${clocks}, ${fields} from eligible delta
              where delta.edited and wide.product_id=delta.product_id returning wide.product_id
          ), advanced as (
            update catalog_read_offer_prices prices set ${clocks} from eligible delta join confirmed using(product_id)
              where prices.product_id=delta.product_id returning prices.product_id
          ), repriced as (
            update catalog_read_offer_prices prices set ${clocks}, ${fields} from eligible delta join revised using(product_id)
              where prices.product_id=delta.product_id returning prices.product_id
          ) select array_agg(id) into product_ids from unnest(product_ids) changed(id)
            where id not in (select product_id from advanced union all select product_id from repriced);
        end if;
        ${refresh}`;

async function install<DB>(db: Kysely<DB>, reverse: boolean): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(transaction => install(transaction, reverse));
  await sql`lock table offers in share row exclusive mode`.execute(db);
  if (!reverse) await confirmation.down(db);
  const { rows } = await sql<{ definition: string }>`select pg_get_functiondef(
    'catalog_read_offers_offers_changed()'::regprocedure) as definition`.execute(db);
  const before = rows[0]!.definition;
  if (!before.includes(refresh) || before.includes(projection) !== reverse) throw new Error('Unexpected offer projection trigger');
  await sql.raw(reverse ? before.replace(projection, refresh) : before.replace(refresh, projection)).execute(db);
  if (reverse) await confirmation.up(db);
}

export const up = <DB>(db: Kysely<DB>) => install(db, false);
export const down = <DB>(db: Kysely<DB>) => install(db, true);
