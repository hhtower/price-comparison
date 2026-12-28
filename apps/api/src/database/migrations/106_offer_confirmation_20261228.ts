import { sql, type Kysely } from 'kysely';

const refresh = 'perform refresh_catalog_read_offers(product_ids);';
const confirmation = `if tg_op = 'UPDATE' and cardinality(product_ids) > 0 then
          perform p.id from products p where p.id = any(product_ids) order by p.id for no key update;
          with clocks as materialized (
            select n.product_id, n.captured_at
            from new_rows n join old_rows o using (id, product_id)
            join catalog_read_offers r on r.product_id = n.product_id and r.captured_at = o.captured_at
            join catalog_read_offer_prices q on q.product_id = n.product_id and q.captured_at = o.captured_at
            where n.captured_at > o.captured_at and not exists (
              select 1 from offers other where other.product_id = n.product_id and other.id <> n.id)
              and not exists (select 1 from old_rows prior where prior.product_id = n.product_id and prior.id <> n.id)
              and (n.price, n.currency, n.is_stale, n.stock_available, n.stock_quantity, n.sold_count,
                n.settlement_price, n.settlement_verified_at, n.settlement_payment_method, n.settlement_kind, n.settlement_quantity)
                is not distinct from (o.price, o.currency, o.is_stale, o.stock_available, o.stock_quantity, o.sold_count,
                o.settlement_price, o.settlement_verified_at, o.settlement_payment_method, o.settlement_kind, o.settlement_quantity)
          ), advanced as (
            update catalog_read_offers r set captured_at=c.captured_at from clocks c
              where r.product_id=c.product_id returning r.product_id,r.captured_at
          ), priced as (
            update catalog_read_offer_prices q set captured_at=a.captured_at from advanced a
              where q.product_id=a.product_id returning q.product_id
          ) select array_agg(id) into product_ids from unnest(product_ids) as changed(id)
            where not exists (select 1 from priced where product_id=changed.id);
        end if;
        ${refresh}`;

async function migrate<DB>(db: Kysely<DB>, reverse: boolean) {
  const { rows } = await sql<{ definition: string }>`select pg_get_functiondef(
    'catalog_read_offers_offers_changed()'::regprocedure) as definition`.execute(db);
  const before = rows[0]!.definition;
  if (!before.includes(refresh) || before.includes(confirmation) !== reverse) throw new Error('Unexpected offer projection trigger');
  await sql.raw(reverse ? before.replace(confirmation, refresh) : before.replace(refresh, confirmation)).execute(db);
}

export const up = <DB>(db: Kysely<DB>) => migrate(db, false);
export const down = <DB>(db: Kysely<DB>) => migrate(db, true);
