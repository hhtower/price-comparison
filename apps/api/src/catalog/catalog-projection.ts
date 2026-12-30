import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';
import { createTextReviewAccumulator, prepareTextReview, type ProductReviewRow } from '../shops/shop-text-review.js';
import { readShopRating, type ShopRatingDetails } from '../shops/shop-rating.js';
import { failedMembershipFeatures, membershipGroupKind, membershipGroupingFingerprint } from '../standardization/membership-classification.js';
import { catalogFeature } from './google-mail.js';
import { MEMBERSHIP_POLICY_VERSION, type MembershipKind } from '@price-comparison/catalog/membership-policy';

export async function publishNextCatalogChange(database: Kysely<DatabaseSchema>, now = Date.now(),
  standardProductId?: bigint): Promise<boolean> {
  if (await publishCatalogBatch(database, 'products', now, standardProductId)) return true;
  return standardProductId === undefined && publishCatalogBatch(database, 'ratings', now);
}

export type CatalogQueue = 'products' | 'ratings';

function classifiedOffers(source: RawBuilder<unknown>, scope: RawBuilder<unknown>) {
  return sql`select r.standard_product_id, r.shop_id, r.currency, r.product_id, r.price, r.captured_at, r.sold_count,
      ${catalogFeature('sp', membershipGroupKind(sql<MembershipKind | null>`mk.kind`))} as kind
    from ${source} r
    join standard_products sp on sp.id = r.standard_product_id
    left join catalog_membership_kinds mk on mk.product_id = r.product_id
      and mk.policy_version = ${MEMBERSHIP_POLICY_VERSION}
    where ${scope}`;
}

const classified = sql`r.kind is not null or (select ${failedMembershipFeatures()}
  from products p join shops sh on sh.id = p.shop_id where p.id = r.product_id)`;

async function advanceConfirmations(tx: Kysely<DatabaseSchema>, standardProductId?: bigint) {
  await sql`with pending as materialized (
      select id,confirmed_products is not null as confirmation from catalog_projection_changes where shop_id is null
        ${standardProductId === undefined ? sql`` : sql`and standard_product_id=${standardProductId}`}
      order by id limit 4096
    ), consumed as (
      delete from catalog_projection_changes where id=any(array(select id from pending where confirmation))
      returning standard_product_id,affected_shop_id,confirmed_products
    ), business as materialized (
      select distinct standard_product_id,affected_shop_id from catalog_projection_changes
      where confirmed_products is null and standard_product_id is not null
        and standard_product_id in (select standard_product_id from consumed)
    ), touched as (
      select distinct standard_product_id,affected_shop_id,unnest(confirmed_products) as product_id from consumed
      where standard_product_id not in (select standard_product_id from business where affected_shop_id is null)
        and (standard_product_id,affected_shop_id) not in
          (select standard_product_id,affected_shop_id from business where affected_shop_id is not null)
    ), current_prices as materialized (
      select price.* from touched cross join lateral (select standard_product_id,shop_id,currency,product_id,price,captured_at,sold_count
        from catalog_read_offer_prices where product_id=touched.product_id and standard_product_id=touched.standard_product_id
          and shop_id=touched.affected_shop_id and available offset 0) price
    ), advanced as (
      update catalog_read_shop_totals saved set latest_captured_at=fresh.latest from (
        select standard_product_id,shop_id,currency,max(captured_at) as latest from current_prices group by 1,2,3
      ) fresh where (saved.standard_product_id,saved.currency,saved.shop_id)=(fresh.standard_product_id,fresh.currency,fresh.shop_id)
        and saved.latest_captured_at<fresh.latest
    ), memberships as materialized (
      ${classifiedOffers(sql`current_prices`, sql`exists (select 1 from catalog_read_membership_totals saved where
        (saved.standard_product_id,saved.currency,saved.shop_id)=(r.standard_product_id,r.currency,r.shop_id))`)}
    ) update catalog_read_membership_totals saved set latest_captured_at=fresh.latest from (
      select standard_product_id,shop_id,currency,coalesce(kind,'unclassified') as membership_kind,max(captured_at) as latest
      from memberships r where ${classified} group by 1,2,3,4
    ) fresh where (saved.standard_product_id,saved.currency,saved.membership_kind,saved.shop_id)=
      (fresh.standard_product_id,fresh.currency,fresh.membership_kind,fresh.shop_id) and saved.latest_captured_at<fresh.latest`.execute(tx);
}

function refreshTotals(table: 'catalog_read_shop_totals' | 'catalog_read_membership_totals', scope: RawBuilder<unknown>,
  totals: RawBuilder<unknown>) {
  const membership = table === 'catalog_read_membership_totals';
  const keys = ['standard_product_id', 'shop_id', 'currency', ...(membership ? ['membership_kind'] : [])];
  const fields = ['min_price', ...(membership ? ['max_price'] : []), 'latest_captured_at', 'product_count', 'winner_id',
    ...(membership ? [] : ['membership_policy_version']), 'sales_winner_id', 'sales_count', 'sales_price'];
  const columns = sql.join([...keys, ...fields].map(name => sql.id(name)));
  const values = (alias: string) => sql.join(fields.map(field => sql.id(alias, field)));
  return sql`with fresh(${columns}) as materialized (${totals}), removed as (
      delete from ${sql.id(table)} as saved where ${scope} and not exists (
        select 1 from fresh where ${sql.join(keys.map(key => sql`${sql.id('fresh', key)} = ${sql.id('saved', key)}`), sql` and `)}
      )
    ) insert into ${sql.id(table)} as saved (${columns}) select * from fresh
    on conflict (${sql.join(keys.map(key => sql.id(key)))}) do update
      set (${sql.join(fields.map(field => sql.id(field)))}) = (${values('excluded')})
      where (${values('saved')}) is distinct from (${values('excluded')})`;
}

export async function publishCatalogBatch(database: Kysely<DatabaseSchema>, queue: CatalogQueue, now = Date.now(),
  standardProductId?: bigint): Promise<boolean> {
  const ratings = queue === 'ratings';
  return database.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_xact_lock(
      hashtext(current_schema()), hashtext(${ratings ? 'catalog-shop-ratings' : 'catalog-projection'})) as acquired`.execute(tx);
    if (!lock.rows[0]!.acquired) return false;
    const pending = (await sql<{ shop_id: bigint | null; standard_product_id: bigint | null; confirmation: boolean }>`
      select shop_id, standard_product_id, confirmed_products is not null as confirmation from catalog_projection_changes
      where ${ratings ? sql`shop_id is not null` : sql`shop_id is null`}
      ${standardProductId === undefined ? sql`` : sql`and standard_product_id = ${standardProductId}`}
      order by id limit ${ratings ? 32 : 128}`.execute(tx)).rows;
    let change = pending.find(row => !row.confirmation);
    if (pending.some(row => row.confirmation)) {
      await sql`set local jit = off`.execute(tx);
      await advanceConfirmations(tx, standardProductId);
      if (!change) return true;
    }
    if (!ratings && (!change || change.standard_product_id === null)) {
      const missing = (await sql<{ standard_product_id: bigint }>`select standard_product_id
        from catalog_read_shop_totals where (membership_policy_version is distinct from ${membershipGroupingFingerprint()}
          or sales_winner_id is null)
          ${standardProductId === undefined ? sql`` : sql`and standard_product_id = ${standardProductId}`}
        limit 1`.execute(tx)).rows[0];
      if (missing) {
        await sql`insert into catalog_projection_changes (standard_product_id) values (${missing.standard_product_id})`.execute(tx);
        change = { shop_id: null, standard_product_id: missing.standard_product_id, confirmation: false };
      }
    }
    if (!change) return false;
    const ids = new Set<bigint>();
    if (change.standard_product_id !== null) ids.add(change.standard_product_id);
    for (const row of pending) {
      if (!row.confirmation && row.standard_product_id !== null) ids.add(row.standard_product_id);
      if (ids.size === 32) break;
    }
    const standards = sql`any(${[...ids].map(String)}::bigint[])`;
    const shopIds = [...new Set(pending.flatMap(row => row.shop_id === null ? [] : [row.shop_id]))].slice(0, 8);
    const predicate = change.shop_id !== null ? sql`shop_id = any(${shopIds.map(String)}::bigint[])`
      : change.standard_product_id !== null ? sql`standard_product_id = ${standards} and confirmed_products is null
        order by id limit 512` : sql`coverage`;
    // Only acknowledge events visible to this snapshot, including out-of-order commits.
    const events = (await sql<{ id: bigint; standard_product_id: bigint; affected_shop_id: bigint | null }>`
      select id, standard_product_id, affected_shop_id from catalog_projection_changes where ${predicate}`.execute(tx)).rows;
    if (change.shop_id !== null) {
      const shops = await tx.selectFrom('shops').select(['id', 'url', 'protocol', 'platform', 'shop_rating', 'rating_manifest'])
        .select(sql<ShopRatingDetails['reports'] | null>`(select jsonb_build_object('count', count(*),
          'deception', count(*) filter (where finding = 'deception'), 'points', sum(penalty_points))
          from product_reports where shop_id = shops.id and shop_url = shops.url
          and penalty_points > 0 and revoked_at is null having count(*) > 0)`.as('reports'))
        .where('id', 'in', shopIds).orderBy('id').execute();
      const reviews = new Map(shops.map(shop => [shop.id, createTextReviewAccumulator(shop.rating_manifest, shop, now)]));
      const reviewed = shops.filter(shop => reviews.get(shop.id)).map(shop => String(shop.id));
      if (reviewed.length) {
        await sql`declare catalog_reviews no scroll cursor for
          select p.shop_id, p.external_id, p.content_version, p.content_fingerprint,
            jsonb_build_object('ratingText', p.source_data->'ratingText') as source_data, p.text_review
          from products p join (
            select min(id) as id from products where shop_id = any(${reviewed}::bigint[]) and text_review_key is not null
            group by shop_id, text_review_key
          ) unique_reviews using (id)`.execute(tx);
        try {
          for (;;) {
            const batch = await sql<ProductReviewRow & { shop_id: bigint }>`fetch forward 64 from catalog_reviews`.execute(tx);
            for (const row of batch.rows) {
              const review = prepareTextReview(row);
              if (review) reviews.get(row.shop_id)?.add(review);
            }
            if (batch.rows.length < 64) break;
          }
        } finally { await sql`close catalog_reviews`.execute(tx); }
      }
      const ratings = shops.map(shop => {
        const rating = readShopRating(shop.shop_rating, shop, now, reviews.get(shop.id)?.finish(), shop.reports);
        return sql`(${shop.id}::bigint, ${rating.score}::text, ${JSON.stringify(rating.details)}::jsonb, ${new Date(now)}::timestamptz)`;
      });
      if (ratings.length) await sql`insert into catalog_shop_ratings (shop_id, score, details, computed_at)
        values ${sql.join(ratings)} on conflict (shop_id) do update set score = excluded.score, details = excluded.details,
          computed_at = excluded.computed_at
        where (catalog_shop_ratings.score, catalog_shop_ratings.details) is distinct from (excluded.score, excluded.details)`.execute(tx);
    } else if (change.standard_product_id !== null) {
      await sql`set local jit = off`.execute(tx);
      const groups = new Map<bigint, Set<bigint | null>>();
      for (const event of events) {
        const shops = groups.get(event.standard_product_id) ?? new Set<bigint | null>();
        shops.add(event.affected_shop_id);
        groups.set(event.standard_product_id, shops);
      }
      const whole: string[] = [];
      const products: string[] = [];
      const affected: string[] = [];
      for (const [standard, shops] of groups) {
        if (shops.has(null)) whole.push(String(standard));
        else for (const shop of shops) {
          products.push(String(standard));
          affected.push(String(shop));
        }
      }
      const shops = sql`select * from unnest(${products}::bigint[],${affected}::bigint[]) as keys(standard_product_id,affected_shop_id)`;
      const scoped = sql`(standard_product_id, shop_id) in (${shops})`;
      const fullScope = sql`standard_product_id=any(${whole}::bigint[])`;
      const scope = whole.length ? sql`(${fullScope} or ${scoped})` : scoped;
      const prices = sql`select price.* from (${shops}) changed cross join lateral (select * from catalog_read_offer_prices
          where standard_product_id=changed.standard_product_id and shop_id=changed.affected_shop_id and available offset 0) price
        ${whole.length ? sql`union all select * from catalog_read_offer_prices where ${fullScope} and available` : sql``}`;
      await refreshTotals('catalog_read_shop_totals', scope, sql`
        select standard_product_id, shop_id, currency, min(price), max(captured_at), count(*)::int,
          (array_agg(product_id order by price, product_id))[1], ${membershipGroupingFingerprint()},
          (array_agg(product_id order by sold_count desc nulls last, price, product_id))[1],
          (array_agg(sold_count order by sold_count desc nulls last, price, product_id))[1],
          (array_agg(price order by sold_count desc nulls last, price, product_id))[1]
        from (${prices}) prices
        group by standard_product_id, shop_id, currency`).execute(tx);
      await refreshTotals('catalog_read_membership_totals', scope, sql`
        with classified as materialized (${classifiedOffers(sql`(${prices})`, sql`true`)})
        select r.standard_product_id, r.shop_id, r.currency, coalesce(r.kind, 'unclassified'),
          min(r.price), max(r.price), max(r.captured_at), count(*)::int,
          (array_agg(r.product_id order by r.price nulls last,
            case when r.price is null then r.captured_at end desc, r.product_id))[1],
          (array_agg(r.product_id order by r.sold_count desc nulls last, r.price, r.product_id))[1],
          (array_agg(r.sold_count order by r.sold_count desc nulls last, r.price, r.product_id))[1],
          (array_agg(r.price order by r.sold_count desc nulls last, r.price, r.product_id))[1]
        from classified r
        where ${classified}
        group by r.standard_product_id, r.shop_id, r.currency, r.kind`).execute(tx);
    } else {
      await sql`update catalog_coverage set shop_count = (select count(*) from shops),
        product_count = (select count(*) from products) where id = 1`.execute(tx);
    }
    await sql`delete from catalog_projection_changes where id = any(${events.map(row => String(row.id))}::bigint[])`.execute(tx);
    return true;
  });
}
