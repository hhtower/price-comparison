import { Inject, Injectable, Optional } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import { DATABASE } from '../database/database.providers.js';
import type { DatabaseSchema } from '../database/types.js';
import { CATALOG_QUOTE_POLICY, checkoutKey, defaultQuotePolicy, hasCheckoutEvidence, verifiedCheckout, verifiedTotal, type QuotePolicy } from './quote-policy.js';
import { newcomerMembershipKinds, type MembershipGroup } from '@price-comparison/catalog/membership-policy';
import { catalogMembershipKind, failedMembershipFeatures } from '../standardization/membership-classification.js';
import { catalogFeature, groupedStandard } from './google-mail.js';
import { tagConditions } from './tag-conditions.js';
import type { CatalogQuery } from './catalog.repository.js';
import { searchWords, standardSearchText, wordCondition } from './offer-search.js';

export interface PriceHistoryScope extends Partial<Pick<CatalogQuery, 'tags' | 'quantity' | 'checkoutKey' | 'shopId' | 'search' | 'priceMin' | 'priceMax'>> {
  readonly googleMail?: boolean;
  readonly membershipKinds?: readonly MembershipGroup[];
  readonly newcomer?: boolean;
}

export interface PriceHistoryPoint {
  readonly date: string;
  readonly price: string;
  readonly verifiedAt: string;
  readonly productId: string;
  readonly shop: string;
  readonly name: string;
  readonly spec: string;
  readonly quantity: number;
  readonly contentVersion: string;
  readonly paymentMethod: string;
}
export interface PriceHistory { readonly currency: string; readonly days: 30; readonly startDate: string; readonly endDate: string; readonly points: readonly PriceHistoryPoint[] }

@Injectable()
export class PriceHistoryRepository {
  constructor(@Inject(DATABASE) private readonly database: Kysely<DatabaseSchema>,
    @Optional() @Inject(CATALOG_QUOTE_POLICY) private readonly policy: QuotePolicy = defaultQuotePolicy()) {}

  async get(standardProductId: string, productId?: string, currency = 'CNY', scope: PriceHistoryScope = {}): Promise<PriceHistory> {
    const now = new Date(this.policy.now()).toISOString();
    const end = Date.parse(now) + 8 * 3600000;
    const endDate = new Date(end).toISOString().slice(0, 10);
    const startDate = new Date(end - 29 * 86400000).toISOString().slice(0, 10);
    const ai = sql<boolean>`is_ai_membership(sp.canonical_family, sp.canonical_product, sp.canonical_tier)`;
    const kind = catalogFeature('sp', catalogMembershipKind(ai), sql`p.id`, sql`sp.id`);
    const words = searchWords(scope.search ?? '');
    const membershipScope = scope.membershipKinds?.length
      ? sql`and ${groupedStandard('sp')} and coalesce(${kind}, 'unclassified') = any(${scope.membershipKinds}::text[])
        ${scope.membershipKinds.includes('unclassified') ? sql`and (${kind} is not null or ${failedMembershipFeatures()})` : sql``}`
      : scope.newcomer ? sql`and (not ${ai} or ${kind} = any(${newcomerMembershipKinds()}::text[]))` : sql``;
    const order = sql`${scope.quantity ? sql`h.total_amount` : sql`h.price`}, h.verified_at desc, (h.product_id + 0), h.id desc`;
    const result = await sql<Omit<PriceHistoryPoint, 'verifiedAt'> & { verifiedAt: Date }>`
      with eligible_products as ${scope.quantity ? sql`not` : sql``} materialized (
        select m.product_id as id, p.excluded_content_version
          ${scope.quantity ? sql`, p.name, p.spec, p.content_version, ${kind} as kind` : sql``}
          ${words.length ? sql`, (select ${standardSearchText} from standard_products sp where sp.id = ${standardProductId}::bigint) as identity_text,
            lower(normalize(sh.name, NFKC)) as shop_text` : sql``}
        from standard_product_members m
        cross join lateral (select * from products where id = m.product_id and deleted_at is null offset 0) p
        cross join lateral (select * from shops where id = p.shop_id and enabled and deleted_at is null offset 0) sh
        join standard_products sp on sp.id = m.standard_product_id and not sp.hidden
          and sp.verification_state = 'verified' and sp.merged_into_id is null
        where m.standard_product_id = ${standardProductId}::bigint and m.publication_state = 'published'
          ${membershipScope}
          ${scope.shopId ? sql`and p.shop_id = ${scope.shopId}::bigint` : sql``}
          ${productId ? sql`and m.product_id = ${productId}::bigint` : sql``}
      )${scope.quantity ? sql`, current_minimum as materialized (
        select r.product_spec, r.tags, r.settlement_payment_method, current_product.kind, ${verifiedTotal(scope.quantity)} as total
        from catalog_read_offers r
        cross join lateral (select * from eligible_products where id = r.product_id
          ${sql.join(words.map(word => sql`and ${wordCondition(word, sql`identity_text`, sql`r.product_name`, sql`shop_text`)}`), sql` `)}
          offset 0) current_product
        where r.standard_product_id = ${standardProductId}::bigint and r.currency = ${currency}
          and ${verifiedCheckout(scope.quantity, sql`${now}::timestamptz`)}
          ${scope.checkoutKey ? sql`and ${checkoutKey()} = ${scope.checkoutKey}` : sql``}
          ${scope.priceMin ? sql`and r.settlement_price >= ${scope.priceMin}::numeric` : sql``}
          ${scope.priceMax ? sql`and r.settlement_price <= ${scope.priceMax}::numeric` : sql``}
          and current_product.content_version is distinct from current_product.excluded_content_version
          ${scope.tags?.length ? sql`and ${sql.join(tagConditions(scope.tags, sql`r.tags`).map(tag => tag.condition), sql` and `)}` : sql``}
        order by total, r.product_id limit 1
      )` : sql``}, winners as (
        select ${startDate}::date + d.n as day, winner.id
        from ${scope.quantity ? sql`current_minimum minimum cross join` : sql``} generate_series(0, 29) as d(n)
        cross join lateral (
          ${scope.googleMail ? sql`select h.id from (
            select ${standardProductId}::bigint as id union all select id from standard_products
            where merged_into_id = ${standardProductId}::bigint and canonical_family = 'google'
              and canonical_product = 'gmail_code_service' and canonical_tier = 'standard'
          ) source cross join lateral (` : sql``}
          select h.id${scope.googleMail ? sql`, h.price, h.verified_at, h.product_id${scope.quantity ? sql`, h.total_amount` : sql``}` : sql``}
          from ${productId ? sql`(select * from offer_price_history where product_id = ${productId}::bigint
            and verified_at >= ((${startDate}::date + d.n)::timestamp at time zone 'Asia/Shanghai')
            and verified_at < ((${startDate}::date + d.n + 1)::timestamp at time zone 'Asia/Shanghai') offset 0)`
            : sql`offer_price_history`} h
          ${scope.quantity ? sql`cross join lateral (select * from eligible_products where id = h.product_id offset 0) current_product`
            : words.length ? sql`join eligible_products current_product on current_product.id = h.product_id` : sql``}
          where h.standard_product_id = ${scope.googleMail ? sql`source.id` : sql`${standardProductId}::bigint`}
            and h.currency = ${currency}
            and h.settlement_kind = 'verified'
            ${scope.priceMin ? sql`and h.price >= ${scope.priceMin}::numeric` : sql``}
            ${scope.priceMax ? sql`and h.price <= ${scope.priceMax}::numeric` : sql``}
            ${sql.join(words.map(word => sql`and ${wordCondition(word, sql`current_product.identity_text`, sql`h.name`, sql`current_product.shop_text`)}`), sql` `)}
            ${scope.quantity ? sql`and h.quantity = ${scope.quantity} and h.total_amount is not null
              and jsonb_hash_extended(h.purchase_tags, 0) = jsonb_hash_extended(minimum.tags, 0)
              and hashtextextended(h.spec, 0) = hashtextextended(minimum.product_spec, 0)
              and minimum.product_spec = h.spec and minimum.tags = h.purchase_tags and minimum.settlement_payment_method = h.payment_method
              and minimum.kind is not distinct from current_product.kind
              and current_product.content_version = h.content_version and current_product.name = h.name and current_product.spec = h.spec
              and current_product.excluded_content_version is distinct from h.content_version`
              : scope.tags?.length ? sql`and ${sql.join(tagConditions(scope.tags, sql`h.purchase_tags`).map(tag => tag.condition), sql` and `)}` : sql``}
            ${scope.quantity ? sql`` : sql`and (h.product_id, h.content_version) not in (
              select id, excluded_content_version from eligible_products where excluded_content_version is not null)`}
            ${productId ? sql`` : sql`and (h.verified_at at time zone 'Asia/Shanghai')::date = ${startDate}::date + d.n`}
            and h.verified_at <= ${now}::timestamptz
            ${scope.quantity || words.length ? sql`` : scope.googleMail || scope.tags?.length
              ? sql`and (h.product_id in (select id from eligible_products)) is true`
              : sql`and (h.product_id + 0) = any(array(select id from eligible_products))`}
          order by ${order} limit 1
          ${scope.googleMail ? sql`) h order by ${order} limit 1` : sql``}
        ) winner
        ${scope.quantity ? sql`where minimum.total is not null and ${hasCheckoutEvidence(sql`minimum.product_spec`, sql`minimum.tags`)}` : sql``}
      )
      select
        to_char(h.verified_at at time zone 'Asia/Shanghai', 'YYYY-MM-DD') as date,
        h.price::text as price, h.verified_at as "verifiedAt", h.product_id::text as "productId",
        sh.name as shop, h.name, h.spec, h.quantity, h.content_version::text as "contentVersion",
        h.payment_method as "paymentMethod"
      from winners w
      join offer_price_history h on h.id = w.id
      join products p on p.id = h.product_id
      join shops sh on sh.id = p.shop_id
      order by w.day`.execute(this.database);
    return { currency, days: 30, startDate, endDate, points: result.rows.map(row => ({ ...row, verifiedAt: row.verifiedAt.toISOString() })) };
  }
}
