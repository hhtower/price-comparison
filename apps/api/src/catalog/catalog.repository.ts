import { tagConditions } from './tag-conditions.js';
import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { DATABASE } from '../database/database.providers.js';
import { DomainValidationError } from '../common/errors.js';
import type { DatabaseSchema } from '../database/types.js';
import { type ShopRatingDetails } from '../shops/shop-rating.js';
import { CATALOG_PLATFORMS, groupCatalogPlatforms, normalizeCatalogPlatform } from '@price-comparison/catalog/platform-groups';
import { catalogPlatformGroup } from './catalog-order.js';
import { CATALOG_QUOTE_POLICY, defaultQuotePolicy, type QuotePolicy } from './quote-policy.js';
import { CATALOG_DISPLAY_SEARCH_LABELS, sanitizeOfferName, standardProductDisplayName, standardProductKind } from '@price-comparison/catalog/catalog-display';
import { catalogIdentityNames } from '@price-comparison/catalog/catalog-search';
import { PriceHistoryRepository, type PriceHistoryScope } from './price-history.repository.js';
import { catalogFeature, googleMailStandard, groupedStandard } from './google-mail.js';
import { GOOGLE_MAIL_KINDS, isAiMembership, MEMBERSHIP_GROUPS, MEMBERSHIP_POLICY_VERSION, membershipGroupingVersion,
  newcomerMembershipKinds, type CatalogFeatureKind, type MembershipGroup, type MembershipKind } from '@price-comparison/catalog/membership-policy';
import { failedMembershipFeatures, membershipGroupKind } from '../standardization/membership-classification.js';
import { ANTIGRAVITY_SUPPORT, minimumDaysDimension, type PurchaseTag } from '@price-comparison/catalog/purchase-attributes';
import { PRODUCT_TAG_RULES } from '@price-comparison/catalog/product-tag-policy';

export interface PublicCatalogProduct { readonly id: string; readonly name: string; readonly platform: string; readonly platformGroup?: string; readonly identityNames?: readonly string[]; readonly kind: string; readonly mergedIntoId?: string;
  readonly identity?: { family: string; product: string; tier: string }; readonly isAiMembership?: boolean }
export interface PublicCatalogProducts { readonly items: readonly PublicCatalogProduct[] }
export interface PublicProductIdentity { readonly platform: string; readonly product: string; readonly tier: string }
export interface CatalogCoverage { readonly shopCount: number; readonly productCount: number }

function publicStandard(alias: string): RawBuilder<boolean> {
  const sp = sql.table(alias);
  return sql<boolean>`${sp}.hidden = false and ${sp}.merged_into_id is null and ${sp}.verification_state = 'verified'
    and exists (select 1 from standard_product_members m join products p on p.id = m.product_id
      join shops sh on sh.id = p.shop_id where m.standard_product_id = ${sp}.id
      and m.publication_state = 'published' and p.deleted_at is null and sh.deleted_at is null and sh.enabled = true)`;
}

function productMetadata(row: { id: string; name: string; platform: string; platform_group: string; family: string | null; product: string | null; tier: string | null; aliases: string[]; merged_into_id: string | null }): PublicCatalogProduct {
  return { id: row.id, name: standardProductDisplayName(row.name), platform: row.platform, platformGroup: row.platform_group,
    identity: { family: row.family ?? '', product: row.product ?? '', tier: row.tier ?? '' },
    isAiMembership: isAiMembership({ family: row.family ?? '', product: row.product ?? '', tier: row.tier ?? '' }),
    identityNames: catalogIdentityNames(row.name, { family: row.family ?? '', product: row.product ?? '', tier: row.tier ?? '' }, row.aliases),
    kind: standardProductKind({ family: row.family ?? '', product: row.product ?? '', tier: row.tier ?? '' }),
    ...(row.merged_into_id ? { mergedIntoId: row.merged_into_id } : {}) };
}
type ProductMetadataRow = Parameters<typeof productMetadata>[0];

function membershipScope(input: Pick<CatalogQuery, 'newcomer' | 'membershipKinds' | 'membershipSearch'>,
  ai: RawBuilder<boolean>, kind: RawBuilder<CatalogFeatureKind | null>, failed: RawBuilder<boolean>): RawBuilder<boolean> {
  if (input.membershipKinds?.length) return sql<boolean>`(${ai} and coalesce(${kind}, 'unclassified') = any(${input.membershipKinds}::text[])
    ${input.membershipKinds.includes('unclassified') ? sql`and (${kind} is not null or ${failed})` : sql``})`;
  if (input.membershipSearch) return sql<boolean>`(not (${ai}) or ${kind} = any(${input.membershipSearch.kinds}::text[]))`;
  return input.newcomer ? sql<boolean>`(not (${ai}) or ${kind} = any(${[...newcomerMembershipKinds(), ...GOOGLE_MAIL_KINDS]}::text[]))` : sql<boolean>`true`;
}

export type CatalogTag = Pick<PurchaseTag, 'name' | 'value'>;
export type CatalogSort = 'default' | 'price' | 'updated';
export type CatalogOfferSort = 'price' | 'priceDesc' | 'updated' | 'sales';
export interface CatalogCursor { readonly sortOrder: bigint; readonly standardProductId: bigint; readonly sort?: Exclude<CatalogSort, 'default'>; readonly sortValue?: string }
export interface CatalogQuery {
  readonly sort?: CatalogSort;
  readonly standardProductId?: string;
  readonly shopQuery?: string;
  readonly shopId?: string;
  readonly priceMin?: string;
  readonly quantity?: number;
  readonly priceMax?: string;
  readonly currency?: string;
  readonly offerSort?: CatalogOfferSort;
  readonly detailKind?: 'offers' | 'shops';
  readonly detailPage?: number;
  readonly detailPageSize?: number;
  readonly platform?: string;
  readonly search?: string;
  readonly searchOffers?: true;
  readonly antigravity?: true;
  readonly newcomer?: boolean;
  readonly membershipKinds?: readonly MembershipGroup[];
  readonly membershipSearch?: { readonly kinds: readonly MembershipKind[]; readonly terms: readonly string[] };
  readonly tags: readonly CatalogTag[];
  readonly cursor?: string;
  readonly limit: number;
}

export interface CatalogOffer {
  readonly membershipKind?: CatalogFeatureKind | null;
  readonly shopId: string;
  readonly productId: string;
  readonly name: string;
  readonly shop: string;
  readonly shopScore?: string | null;
  readonly shopScoreExpiresAt?: string | null;
  readonly shopScoreDetails?: ShopRatingDetails | null;
  readonly independentShop?: boolean;
  readonly price: string | null;
  readonly settlementQuantity: number;
  readonly merchantMinimum?: number;
  readonly settlementTotalAmount?: string;
  readonly listedPrice?: string;
  readonly priceStatus?: 'verified' | 'expired' | 'estimated' | 'unverified';
  readonly priceVerifiedAt?: string | null;
  readonly priceExpiresAt?: string | null;
  readonly inventoryExpiresAt?: string | null;
  readonly paymentMethod?: string | null;
  readonly currency: string;
  readonly productUrl: string;
  readonly spec: string;
  readonly tags: readonly CatalogTag[];
  readonly capturedAt: string;
  readonly stale: boolean;
  readonly inStock: boolean;
  readonly stockQuantity?: number | null;
  readonly soldCount?: number | null;
}

export interface CatalogMembershipGroup {
  readonly kind: MembershipGroup;
  readonly shopCount: number;
  readonly productCount: number;
  readonly minPrice: string | null;
  readonly maxPrice: string | null;
  readonly latestCapturedAt: string;
  readonly offers: readonly CatalogOffer[];
  readonly minOffer?: CatalogOffer;
}

export interface CatalogItem {
  readonly identity?: { family: string; product: string; tier: string };
  readonly isAiMembership?: boolean;
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly standardProductId: string;
  readonly shopCount: number;
  readonly productCount: number;
  readonly offers: readonly CatalogOffer[];
  readonly minOffer?: CatalogOffer;
  readonly membershipGroups?: readonly CatalogMembershipGroup[];
  readonly detail?: CatalogDetail;
  readonly latestCapturedAt?: string;
  readonly minPrice: string | null;
}

export interface CatalogShopEntry {
  readonly key: string;
  readonly name: string;
  readonly count: number;
  readonly offer: CatalogOffer;
}

export type CatalogDetail = { readonly page: number; readonly pageSize: number; readonly total: number } & (
  | { readonly kind: 'offers'; readonly entries: readonly CatalogOffer[] }
  | { readonly kind: 'shops'; readonly entries: readonly CatalogShopEntry[] }
);

export interface CatalogPage {
  readonly nextExpiryAt?: string | null;
  readonly items: readonly CatalogItem[];
  readonly platformFacets: readonly string[];
  readonly total: number;
  readonly offerTotal?: number;
  readonly appliedQuery?: { readonly text: string; readonly tags: readonly CatalogTag[]; readonly membershipKinds?: readonly MembershipGroup[] };
  readonly nextCursor?: string;
}

export type CatalogFacetsQuery = Pick<CatalogQuery, 'platform' | 'search' | 'searchOffers' | 'antigravity' | 'tags' | 'newcomer' | 'membershipKinds' | 'membershipSearch'
  | 'standardProductId' | 'shopQuery' | 'shopId' | 'priceMin' | 'priceMax' | 'currency' | 'quantity'>;
export interface CatalogFacets { readonly nextExpiryAt?: string | null; readonly tagFacets: readonly (Pick<CatalogTag, 'name' | 'value'> & { readonly priority: number })[] }

interface CatalogResult {
  has_next: boolean;
  shop_ratings: { shop_id: string; score: string | null; details: ShopRatingDetails | null }[];
  membership_groups: Record<string, readonly CatalogMembershipGroup[]>;
  entries: (Omit<CatalogItem, 'standardProductId' | 'minPrice'> & { sortOrder: string; sortValue: string })[];
  platform_facets: string[];
  total: number;
  offer_total: number;
  next_expiry_at: string | null;
}

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;
const PURCHASE_TAG_NAMES = Object.keys(PRODUCT_TAG_RULES);
const PRODUCT_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.products);
const FAMILY_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.families);
const TIER_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.tiers);
const IDENTITY_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.identities);
const TIER_TERM_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.tierTerms);
const supportTag = sql`${JSON.stringify([ANTIGRAVITY_SUPPORT])}::jsonb`;
const geminiPlans = sql`select id from standard_products where canonical_family = 'google' and canonical_product = 'gemini'
  and canonical_tier in ('plus', 'pro', 'ultra_5x', 'ultra_20x')`;
const supportsAntigravity = sql`case when r.standard_product_id in (${geminiPlans}) then (
  select (claim ~ '(支持|可用|可登|含|带|包)反重力|反重力(可用|支持|可登|已开通|[0-9]+x独享)' or r.tags @> ${supportTag})
    and claim !~ '(不|无|未|非|概率|随机|可能|仅限网页|仅网页|只能用网页版).{0,8}反重力|反重力.{0,5}(不|未|已封|被封|禁用|失效|概率|随机|可能)|仅限网页|仅网页|只能用网页版'
  from (select regexp_replace(regexp_replace(lower(normalize(concat_ws(' ', r.product_name, r.product_spec), NFKC)),
    '[[:space:]]+', '', 'g'), 'anti-?gravity', '反重力', 'g') as claim) evidence
) else false end`;

function publicPurchaseTags(): RawBuilder<unknown> {
  return sql`(select coalesce(jsonb_agg(tag order by ordinal), '[]'::jsonb)
    from jsonb_array_elements(r.tags) with ordinality entries(tag, ordinal)
    where tag <> ${supportTag}->0 and tag->>'name' = any(${PURCHASE_TAG_NAMES}::text[]))
    || case when ${supportsAntigravity} then ${supportTag} else '[]'::jsonb end`;
}

function offerPriceText(alias: string): RawBuilder<string | null> {
  const offer = sql.table(alias);
  return sql<string | null>`(case when ${offer}.settlement_quantity = 1 then round(${offer}.price, 2) else ${offer}.price end)::text`;
}

const checkoutTotal = sql`case when r.settlement_kind = 'verified' and r.settlement_quantity > 1 then (
  select case when o.captured_at = r.captured_at and o.currency = r.currency
    and o.settlement_kind = 'verified' and o.settlement_verified_at = r.settlement_verified_at
    and o.settlement_quantity = r.settlement_quantity and o.settlement_price = r.settlement_price
    and o.settlement_payment_method = r.settlement_payment_method then o.settlement_total_amount::text end
  from offers o where o.product_id = r.product_id
  order by o.captured_at desc, o.id desc limit 1
) end`;

const merchantMinimum = sql`(select source_data->'merchantMinimum' from products where id = r.product_id)`;

function publicOffer({ settlementTotalAmount, merchantMinimum, ...offer }: CatalogOffer): CatalogOffer {
  return { ...offer, name: sanitizeOfferName(offer.name),
    ...(merchantMinimum !== undefined && Number.isInteger(merchantMinimum) && merchantMinimum > 1 && merchantMinimum <= 2147483647 && { merchantMinimum }),
    ...(offer.priceStatus === 'verified' && settlementTotalAmount != null ? { settlementTotalAmount } : {}) };
}

function offerPayload(alias: string): RawBuilder<unknown> {
  const offer = sql.table(alias);
  return sql`json_build_object(
    'shopId', ${offer}.shop_id::text, 'productId', ${offer}.product_id::text, 'name', ${offer}.product_name,
    'membershipKind', ${offer}.membership_kind, 'shop', ${offer}.shop_name, 'independentShop', ${offer}.independent_shop,
    'price', ${offerPriceText(alias)}, 'currency', ${offer}.currency, 'listedPrice', ${offer}.listed_price::text,
    'priceStatus', ${offer}.price_status, 'priceVerifiedAt', ${offer}.price_verified_at,
    'priceExpiresAt', ${offer}.price_expires_at, 'inventoryExpiresAt', ${offer}.inventory_expires_at,
    'paymentMethod', ${offer}.payment_method, 'settlementQuantity', ${offer}.settlement_quantity,
    'settlementTotalAmount', ${offer}.settlement_total_amount,
    'merchantMinimum', ${offer}.merchant_minimum,
    'productUrl', ${offer}.product_url, 'spec', ${offer}.product_spec, 'tags', ${offer}.tags,
    'capturedAt', ${offer}.captured_at, 'stale', false, 'inStock', true, 'stockQuantity', ${offer}.stock_quantity,
    'soldCount', ${offer}.sold_count)`;
}

export function encodeCatalogCursor(cursor: CatalogCursor): string {
  return Buffer.from(JSON.stringify({ v: cursor.sort ? 3 : 2, s: cursor.sortOrder.toString(), sp: cursor.standardProductId.toString(),
    ...(cursor.sort ? { order: cursor.sort, k: cursor.sortValue } : {}) }), 'utf8').toString('base64url');
}

export function decodeCatalogCursor(value: string): CatalogCursor {
  try {
    const payload = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    if ((payload.v !== 2 && payload.v !== 3) || typeof payload.s !== 'string' || typeof payload.sp !== 'string') throw new Error();
    if (!/^-?\d+$/.test(payload.s) || !/^\d+$/.test(payload.sp)) throw new Error();
    const sortOrder = BigInt(payload.s);
    const standardProductId = BigInt(payload.sp);
    if (sortOrder < -(2n ** 63n) || sortOrder >= 2n ** 63n || standardProductId < 1n || standardProductId >= 2n ** 63n) throw new Error();
    if (payload.v === 3) {
      if ((payload.order !== 'price' && payload.order !== 'updated') || typeof payload.k !== 'string'
        || (!/^-?[0-9]{1,30}(\.[0-9]{1,12})?$/u.test(payload.k) && !(payload.order === 'price' && payload.k === 'Infinity'))) throw new Error();
      return { sortOrder, standardProductId, sort: payload.order, sortValue: payload.k };
    }
    return { sortOrder, standardProductId };
  } catch {
    throw new DomainValidationError('INVALID_CURSOR', '分页游标无效');
  }
}

@Injectable()
export class CatalogRepository {
  constructor(@Inject(DATABASE) private readonly database: Kysely<DatabaseSchema>,
    @Optional() @Inject(CATALOG_QUOTE_POLICY) private readonly policy: QuotePolicy = defaultQuotePolicy()) {}

  async coverage(): Promise<CatalogCoverage> {
    const result = await sql<CatalogCoverage>`select shop_count::float8 as "shopCount",
      product_count::float8 as "productCount" from catalog_coverage where id = 1`.execute(this.database);
    return result.rows[0]!;
  }

  priceHistory(id: string, productId?: string, currency = 'CNY', scope: PriceHistoryScope = {}) {
    return this.runRead(database => new PriceHistoryRepository(database, this.policy).get(id, productId, currency, scope));
  }

  async publicProducts(): Promise<PublicCatalogProducts> {
    const result = await sql<ProductMetadataRow>`select sp.id::text, sp.name, sp.platform, sp.aliases,
      ${catalogPlatformGroup()} as platform_group,
      sp.canonical_family as family, sp.canonical_product as product, sp.canonical_tier as tier, null::text as merged_into_id
      from standard_products sp where ${publicStandard('sp')} order by sp.sort_order, sp.id limit 10001`.execute(this.database);
    // ponytail: bounded navigation; add cursor pagination if the public catalog exceeds 10000 products.
    if (result.rows.length > 10000) throw new ServiceUnavailableException('公开商品目录超过10000项，请启用目录分页');
    return { items: result.rows.map(productMetadata) };
  }

  async publicProduct(id: string): Promise<PublicCatalogProduct | null> {
    const result = await sql<ProductMetadataRow>`select sp.id::text, sp.name, sp.platform, sp.aliases,
      ${catalogPlatformGroup()} as platform_group,
      sp.canonical_family as family, sp.canonical_product as product, sp.canonical_tier as tier, sp.merged_into_id::text
      from standard_products sp where sp.id = ${id}::bigint and (${publicStandard('sp')}
        or (sp.merged_into_id is not null and exists (select 1 from standard_products target where target.id = sp.merged_into_id and ${publicStandard('target')})))`.execute(this.database);
    return result.rows[0] ? productMetadata(result.rows[0]) : null;
  }

  async resolvePublicProductIdentity(identity: PublicProductIdentity): Promise<PublicCatalogProduct | null> {
    const products = await this.resolvePublicProductIdentities(identity);
    return products.length === 1 ? products[0]! : null;
  }

  async resolvePublicProductIdentities(identity: PublicProductIdentity): Promise<PublicCatalogProduct[]> {
    const result = await sql<ProductMetadataRow>`select sp.id::text, sp.name, sp.platform, sp.aliases,
      ${catalogPlatformGroup()} as platform_group,
      sp.canonical_family as family, sp.canonical_product as product, sp.canonical_tier as tier,
      null::text as merged_into_id
      from standard_products sp where sp.canonical_family = ${identity.platform}
        and sp.canonical_product = ${identity.product} and sp.canonical_tier = ${identity.tier}
        and ${publicStandard('sp')} order by sp.id`.execute(this.database);
    return result.rows.map(productMetadata);
  }

  async search(input: CatalogQuery): Promise<CatalogPage> {
    const query = input;
    const result = (await this.runRead(database => buildCatalogQuery(input, this.policy).execute(database))).rows[0]!;
    const { entries: visible, platform_facets: platformFacets, total, has_next: hasNext } = result;
    const ratings = new Map(result.shop_ratings.map(rating => [rating.shop_id, rating]));
    const withRating = (offer: CatalogOffer): CatalogOffer => {
      const rating = ratings.get(offer.shopId);
      return { ...publicOffer(offer), shopScore: rating?.score ?? null,
        shopScoreDetails: rating?.details ?? null, shopScoreExpiresAt: null };
    };
    const items = visible.map(({ sortOrder: _sortOrder, sortValue: _sortValue, ...item }): CatalogItem => {
      const groups = result.membership_groups[item.id];
      const detail = item.detail?.kind === 'shops' ? { ...item.detail, entries: item.detail.entries.map(entry => ({ ...entry, offer: withRating(entry.offer) })) }
        : item.detail ? { ...item.detail, entries: item.detail.entries.map(withRating) } : undefined;
      return { ...item, offers: item.offers.map(withRating),
        ...(item.minOffer ? { minOffer: withRating(item.minOffer) } : {}),
        ...(groups ? { membershipGroups: groups.map(group => ({ ...group, offers: group.offers.map(withRating),
          ...(group.minOffer ? { minOffer: withRating(group.minOffer) } : {}) })) } : {}),
        ...(detail ? { detail } : {}), name: standardProductDisplayName(item.name), standardProductId: item.id,
        minPrice: (item.minOffer ?? item.offers[0]!).price };
    });
    const last = visible.at(-1);
    return { items, nextExpiryAt: null, platformFacets: groupCatalogPlatforms(platformFacets), total: Number(total), offerTotal: Number(result.offer_total),
      appliedQuery: { text: query.search ?? '', tags: query.tags, ...(query.membershipKinds ? { membershipKinds: query.membershipKinds } : {}) },
      ...(hasNext && last ? { nextCursor: encodeCatalogCursor({ sortOrder: BigInt(last.sortOrder), standardProductId: BigInt(last.id),
        ...(query.sort && query.sort !== 'default' ? { sort: query.sort, sortValue: last.sortValue } : {}) }) } : {}) };
  }

  async referenceOffers(input: CatalogQuery): Promise<CatalogOffer[]> {
    const ai = sql<boolean>`sp.is_ai_membership`;
    const kind = catalogFeature('sp', membershipGroupKind(sql<MembershipKind | null>`mk.kind`));
    const failed = sql<boolean>`(select ${failedMembershipFeatures('p', 'source_shop')}
      from products p join shops source_shop on source_shop.id = p.shop_id where p.id = r.product_id)`;
    const verified = sql`r.settlement_price is not null and r.settlement_price >= 0 and r.settlement_price < 'Infinity'::numeric
      and r.settlement_verified_at is not null and nullif(btrim(r.settlement_payment_method), '') is not null`;
    const settlementVerified = sql`r.settlement_kind = 'verified'`;
    const price = sql`case when ${verified} then r.settlement_price else r.listed_price end`;
    // Reference quotes need no freshness gate, catalog totals or merchant-review hydration.
    const result = await sql<CatalogOffer>`with reference_standard as materialized (
        select sp.id, sp.canonical_family, sp.canonical_product, sp.canonical_tier,
          ${groupedStandard('sp')} as is_ai_membership
        from standard_products sp where sp.id = ${input.standardProductId}::bigint and ${publicStandard('sp')}
      )
      select r.product_id::text as "productId", r.shop_id::text as "shopId",
      r.product_name as name, sh.name as shop, r.product_url as "productUrl", r.product_spec as spec,
      ${publicPurchaseTags()} as tags, ${kind} as "membershipKind",
      (${price})::text as price, r.currency, r.listed_price::text as "listedPrice",
      case when ${verified} and ${settlementVerified} then 'verified' else 'estimated' end as "priceStatus",
      case when ${verified} and ${settlementVerified}
        then to_char(r.settlement_verified_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end as "priceVerifiedAt",
      case when ${verified} then r.settlement_quantity else 1 end as "settlementQuantity",
      ${checkoutTotal} as "settlementTotalAmount",
      ${merchantMinimum} as "merchantMinimum",
      case when ${verified} then r.settlement_payment_method else '支付价（预估：售价）' end as "paymentMethod",
      to_char(r.captured_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "capturedAt",
      null::text as "priceExpiresAt", r.is_stale as stale, r.stock_available as "inStock",
      r.stock_quantity::float8 as "stockQuantity",
      r.sold_count::float8 as "soldCount",
      (sh.protocol is distinct from 'liandong' and sh.protocol is distinct from '16688') as "independentShop"
      from catalog_read_offers r
      join reference_standard sp on sp.id = r.standard_product_id
      join lateral (
        select sh.id, sh.name, sh.protocol from shops sh
        where sh.id = r.shop_id and sh.enabled = true and sh.deleted_at is null limit 1
      ) sh on true
      left join catalog_membership_kinds mk on ${ai} and mk.product_id = r.product_id
        and mk.policy_version = ${MEMBERSHIP_POLICY_VERSION}
      where r.standard_product_id = ${input.standardProductId}::bigint
        and ${membershipScope(input, ai, kind, failed)}
        and ${price} >= 0 and ${price} < 'Infinity'::numeric
        ${input.currency ? sql`and r.currency = ${input.currency}` : sql``}
        ${input.priceMax !== undefined ? sql`and ${price} <= ${input.priceMax}::numeric` : sql``}
        ${input.tags.length ? sql`and ${sql.join(tagConditions(input.tags, sql`r.tags`, supportsAntigravity).map(tag => tag.condition), sql` and `)}` : sql``}
      order by r.product_id`.execute(this.database);
    return result.rows.map(publicOffer);
  }

  async facets(input: CatalogFacetsQuery): Promise<CatalogFacets> {
    const result = await this.runRead(database => buildCatalogQuery({ ...input, limit: 1 }, this.policy, true).execute(database));
    return { tagFacets: result.rows[0]!.tag_facets, nextExpiryAt: result.rows[0]!.next_expiry_at };
  }

  async explainFacets(input: CatalogFacetsQuery, timing = true): Promise<unknown> {
    const result = await this.runRead(database => sql<{ 'QUERY PLAN': unknown }>`
      explain (analyze, buffers, timing ${sql.lit(timing)}, format json) ${buildCatalogQuery({ ...input, limit: 1 }, this.policy, true)}
    `.execute(database));
    return result.rows[0]?.['QUERY PLAN'] ?? [];
  }

  async explain(input: CatalogQuery, timing = true): Promise<unknown> {
    const result = await this.runRead(database => sql<{ 'QUERY PLAN': unknown }>`
      explain (analyze, buffers, timing ${sql.lit(timing)}, format json) ${buildCatalogQuery(input, this.policy)}
    `.execute(database));
    return result.rows[0]?.['QUERY PLAN'] ?? [];
  }

  private async runRead<T>(run: (database: Kysely<DatabaseSchema>) => Promise<T>, database = this.database): Promise<T> {
    if (!database.isTransaction) return database.transaction().execute(async tx => {
      await sql`set local jit = off`.execute(tx);
      return run(tx);
    });
    // Preserve callers that explicitly enable JIT inside their transaction.
    const setting = await sql<{ jit: string }>`show jit`.execute(database);
    await sql`set local jit = off`.execute(database);
    let failed = false;
    try { return await run(database); }
    catch (error) { failed = true; throw error; }
    finally {
      const restore = sql`select set_config('jit', ${setting.rows[0]!.jit}, true)`.execute(database);
      if (failed) await restore.catch(() => {});
      else await restore;
    }
  }
}

type FacetResult = { tag_facets: CatalogFacets['tagFacets']; next_expiry_at: string | null };
function buildCatalogQuery(input: CatalogQuery, policy: QuotePolicy, optionsOnly: true): RawBuilder<FacetResult>;
function buildCatalogQuery(input: CatalogQuery, policy: QuotePolicy, optionsOnly?: false): RawBuilder<CatalogResult>;
function buildCatalogQuery(input: CatalogQuery, _policy: QuotePolicy, optionsOnly = false): RawBuilder<CatalogResult> | RawBuilder<FacetResult> {
  const needsSales = input.offerSort === 'sales';
  const customOfferSort = input.offerSort !== undefined && input.offerSort !== 'price';
  const scopedSearch = Boolean(input.standardProductId && input.search && (input.detailKind || input.searchOffers));
  const offerSearch = scopedSearch || input.antigravity;
  const pricesOnly = !optionsOnly && !offerSearch && input.quantity === undefined;
  const membershipFiltered = Boolean(input.newcomer || input.membershipKinds?.length || input.membershipSearch);
  const needsMembership = !optionsOnly || membershipFiltered;
  const ai = sql<boolean>`cs.is_ai_membership`;
  const kind = catalogFeature('cs', membershipGroupKind(sql<MembershipKind | null>`mk.kind`, 'cs'));
  const failed = sql<boolean>`(select ${failedMembershipFeatures('p', 'source_shop')}
    from products p join shops source_shop on source_shop.id = p.shop_id where p.id = r.product_id)`;
  const verified = sql`r.settlement_price is not null and r.settlement_price >= 0 and r.settlement_price < 'Infinity'::numeric
    and r.settlement_verified_at is not null and nullif(btrim(r.settlement_payment_method), '') is not null`;
  const settlementVerified = sql`r.settlement_kind = 'verified'`;
  const price = pricesOnly ? sql`r.price` : sql`case when ${verified} then r.settlement_price else r.listed_price end`;
  const payloadFields = sql`r.product_name, r.product_url, r.product_spec, sh.name as shop_name,
    (sh.protocol is distinct from 'liandong' and sh.protocol is distinct from '16688') as independent_shop,
    ${publicPurchaseTags()} as tags, r.listed_price, r.currency, r.stock_quantity, r.sold_count,
    case when ${verified} and ${settlementVerified} then 'verified' else 'estimated' end as price_status,
    case when ${verified} and ${settlementVerified} then r.settlement_verified_at end as price_verified_at,
    null::timestamptz as price_expires_at, null::timestamptz as inventory_expires_at,
    case when ${verified} then r.settlement_payment_method else '支付价（预估：售价）' end as payment_method,
    case when ${verified} then r.settlement_quantity else 1 end as settlement_quantity,
    ${checkoutTotal} as settlement_total_amount, ${merchantMinimum} as merchant_minimum`;
  const selectedQuote = (id: RawBuilder<unknown>) => sql`
    select r.product_id, r.standard_product_id, r.shop_id, r.captured_at,
      case when ${verified} then r.settlement_price else r.listed_price end as price,
      ${kind} as membership_kind, ${payloadFields}
    from catalog_read_offers r join shops sh on sh.id = r.shop_id
    join visible_page cs on cs.standard_product_id = r.standard_product_id
    left join catalog_membership_kinds mk on cs.is_ai_membership and mk.product_id = r.product_id
      and mk.policy_version = ${MEMBERSHIP_POLICY_VERSION}
    where r.product_id = ${id} and r.available offset 0`;
  const limit = catalogPageLimit(input.limit);
  const conditions = [sql`r.available = true`, membershipScope(input, ai, kind, failed)];
  if (scopedSearch) conditions.push(sql`r.standard_product_id = ${input.standardProductId}::bigint`);
  if (input.antigravity) conditions.push(sql`(cs.canonical_family = 'google' and (
    (cs.canonical_product in ('antigravity_account', 'antigravity_activation_service') and cs.canonical_tier = 'standard')
    or (cs.canonical_product = 'gemini' and (cs.canonical_tier = 'tutorial' or ${supportsAntigravity}))))`);
  if (input.shopId) conditions.push(sql`r.shop_id = ${input.shopId}::bigint`);
  if (input.shopQuery) conditions.push(sql`r.shop_id in (select shop_id from catalog_shops
    where search_text like lower(${`%${input.shopQuery.replace(/[\\%_]/gu, '\\$&')}%`}))`);
  if (input.priceMin !== undefined) conditions.push(sql`${price} >= ${input.priceMin}::numeric`);
  if (input.quantity !== undefined) conditions.push(sql`${verified} and ${settlementVerified} and r.settlement_quantity = ${input.quantity}
    and r.captured_at <= now() and r.settlement_verified_at <= now()
    and (r.stock_quantity is null or r.stock_quantity >= ${input.quantity})`);
  if (input.priceMax !== undefined) conditions.push(sql`${price} <= ${input.priceMax}::numeric`);
  const currency = input.currency ?? 'CNY';
  if (currency) conditions.push(sql`r.currency = ${currency}`);
  // Normalized detail requests target one standard product; cap rows before JSON construction.
  const detailPage = input.detailPage ?? 0;
  const detailPageSize = Math.min(Math.max(Math.trunc(input.detailPageSize ?? 4), 1), 50);
  const quoteOrder = (alias: string) => {
    const row = sql.table(alias);
    // Available quotes always have a valid price; keep this order aligned with the sales index.
    return sql`${input.offerSort === 'sales' ? sql`${row}.sales_count_sort desc nulls last, ${row}.price`
      : input.offerSort === 'updated' ? sql`${row}.captured_at desc, ${row}.price`
      : input.offerSort === 'priceDesc' ? sql`${row}.price desc nulls last` : sql`${row}.price nulls last`},
      ${row}.shop_id, ${row}.product_id`;
  };
  // Numeric tuples preserve exact prices/IDs; unknown counts sort after every nonnegative count.
  const minimumPick = sql`min(array[e.price, e.product_id::numeric])`;
  const salesPick = sql`coalesce(
    min(array[-e.sales_count_sort::numeric, e.price, e.product_id::numeric]) filter (where e.sales_count_sort is not null),
    array[1::numeric, (${minimumPick})[1], (${minimumPick})[2]]
  )`;
  const minimumId = sql`(${minimumPick})[2]::bigint`;
  const quoteWinnerId = needsSales ? sql`(${salesPick})[3]::bigint`
    : sql`(array_agg(e.product_id order by ${quoteOrder('e')}))[1]`;
  const detailOrder = quoteOrder('d');
  const platformGroup = catalogPlatformGroup();
  const requestedPlatform = input.platform ? normalizeCatalogPlatform(input.platform) : undefined;
  const isGroup = requestedPlatform === 'other' || CATALOG_PLATFORMS.some(group => group.id === requestedPlatform);
  const platformCondition = !requestedPlatform ? sql`true` : sql`e.standard_product_id in (
    select sp.id from catalog_standards sp where ${isGroup
    ? sql`sp.platform_group = ${requestedPlatform}` : sql`lower(btrim(sp.platform)) = ${requestedPlatform}`})`;
  const searchWords = (text: string) => [...new Set(text.normalize('NFKC').trim().split(/[\s/]+/u).filter(Boolean))];
  const words = searchWords(input.search ?? '');
  const standardSearchText = words.length ? sql`lower(normalize(concat_ws(' ', sp.name, sp.platform,
    sp.canonical_family, sp.canonical_product, sp.canonical_tier,
    ${PRODUCT_SEARCH_LABELS}::jsonb ->> lower(btrim(sp.canonical_product)),
    ${FAMILY_SEARCH_LABELS}::jsonb ->> lower(btrim(sp.canonical_family)),
    ${IDENTITY_SEARCH_LABELS}::jsonb ->> concat_ws('/', lower(btrim(sp.canonical_family)), lower(btrim(sp.canonical_product)), lower(btrim(sp.canonical_tier))),
    coalesce(${TIER_SEARCH_LABELS}::jsonb ->> lower(btrim(sp.canonical_tier)),
      (select string_agg(coalesce(${TIER_TERM_SEARCH_LABELS}::jsonb ->> term, term), ' ' order by ordinal)
        from regexp_split_to_table(lower(btrim(sp.canonical_tier)), '[_[:space:]]+')
          with ordinality as tier_terms(term, ordinal))),
    array_to_string(sp.aliases, ' ')), NFKC))` : sql`null::text`;
  const wordCondition = (word: string) => {
    const term = `%${word.replace(/[\\%_]/gu, '\\$&')}%`;
    const identity = sql`cs.search_text like lower(${term})`;
    return scopedSearch ? sql`(${identity} or lower(normalize(r.product_name, NFKC)) like lower(${term}) or sh.search_text like lower(${term}))` : identity;
  };
  const standardWords = !scopedSearch && !input.membershipSearch ? words : [];
  const aiSearch = input.membershipSearch?.terms.reduce((text, term) => text.replaceAll(term, ''), input.search ?? '')
    .replace(/\(\s*\)/gu, '');
  if (aiSearch !== undefined && aiSearch !== (input.search ?? '')) {
    const aiWords = searchWords(aiSearch);
    conditions.push(sql`(
      (${ai} and ${aiWords.length ? sql.join(aiWords.map(wordCondition), sql` and `) : sql`true`})
      or (not (${ai}) and ${words.length ? sql.join(words.map(wordCondition), sql` and `) : sql`true`}))`);
  } else if (!standardWords.length) conditions.push(...words.map(wordCondition));
  const tags = tagConditions(input.tags, sql`r.tags`, supportsAntigravity);
  const matchedPrices = pricesOnly && tags.length > 0;
  const filters = tags.length ? sql.join(tags.map(({ condition }) => condition), sql` and `) : sql`true`;
  const cursor = input.cursor ? decodeCatalogCursor(input.cursor) : undefined;
  const sort = input.sort ?? 'default';
  if (cursor && (cursor.sort ?? 'default') !== sort) throw new DomainValidationError('INVALID_CURSOR', '分页游标与排序方式不一致');
  const sortValue = sort === 'price' ? sql`coalesce(min_price, 'Infinity'::numeric)` : sort === 'updated' ? sql`-extract(epoch from latest_captured_at)` : sql`0::numeric`;
  const afterCursor = !cursor ? sql`true` : sort === 'default'
    ? sql`(sort_order, standard_product_id) > (${cursor.sortOrder}, ${cursor.standardProductId})`
    : sql`(${sortValue}, sort_order, standard_product_id) > (${cursor.sortValue}::numeric, ${cursor.sortOrder}, ${cursor.standardProductId})`;
  const unfilteredPrices = !offerSearch && !tags.length && input.quantity === undefined && input.priceMin === undefined && input.priceMax === undefined;
  const preparedTotals = unfilteredPrices && !input.detailKind && !input.membershipSearch;
  const preparedSales = needsSales && unfilteredPrices;
  const salesSummary = preparedSales && preparedTotals;
  const preparedMembership = (!customOfferSort || needsSales) && unfilteredPrices;
  const materializeSkus = customOfferSort && !preparedSales
    || !preparedTotals && Boolean(offerSearch || requestedPlatform || tags.length || membershipFiltered);
  // Source changes use live rows until the worker publishes all totals in the same transaction.
  const membershipPublished = (id: RawBuilder<unknown>) => sql<boolean>`exists (
    select 1 from catalog_read_shop_totals ready where ready.standard_product_id = ${id}
      and ready.membership_policy_version = ${membershipGroupingVersion()}
      ${needsSales ? sql`and ready.sales_winner_id is not null` : sql``}
  ) and not exists (select 1 from catalog_projection_changes pending where pending.standard_product_id = ${id})`;
  const preparedScope = membershipFiltered ? sql`(
      select t.standard_product_id, t.shop_id, t.currency, min(t.min_price) as min_price,
        max(t.latest_captured_at) as latest_captured_at, sum(t.product_count)::int as product_count,
        (array_agg(t.winner_id order by t.min_price, t.winner_id))[1] as winner_id
        ${salesSummary ? sql`, (array_agg(t.sales_winner_id order by t.sales_count desc nulls last,
          t.sales_price, t.sales_winner_id))[1] as sales_winner_id,
          (array_agg(t.sales_count order by t.sales_count desc nulls last, t.sales_price, t.sales_winner_id))[1] as sales_count,
          (array_agg(t.sales_price order by t.sales_count desc nulls last, t.sales_price, t.sales_winner_id))[1] as sales_price` : sql``}
      from catalog_read_membership_totals t join catalog_standards cs on cs.id = t.standard_product_id
      where cs.is_ai_membership and ${membershipPublished(sql`cs.id`)}
        and ${membershipScope(input, sql<boolean>`true`, sql<MembershipKind | null>`nullif(t.membership_kind, 'unclassified')`, sql<boolean>`true`)}
      group by t.standard_product_id, t.shop_id, t.currency
      union all
      select e.standard_product_id, e.shop_id, ${currency}::text, min(e.price), max(e.captured_at), count(*)::int,
        (array_agg(e.product_id order by e.price, e.product_id))[1]
        ${salesSummary ? sql`, (array_agg(e.product_id order by ${quoteOrder('e')}))[1],
          (array_agg(e.sales_count_sort order by ${quoteOrder('e')}))[1],
          (array_agg(e.price order by ${quoteOrder('e')}))[1]` : sql``}
      from filtered_skus e join catalog_standards cs on cs.id = e.standard_product_id
      where cs.is_ai_membership and not (${membershipPublished(sql`cs.id`)} )
      group by e.standard_product_id, e.shop_id
      ${input.newcomer && !input.membershipKinds?.length ? sql`union all
      select t.standard_product_id, t.shop_id, t.currency, t.min_price, t.latest_captured_at, t.product_count, t.winner_id
        ${salesSummary ? sql`, t.sales_winner_id, t.sales_count, t.sales_price` : sql``}
      from catalog_read_shop_totals t join catalog_standards cs on cs.id = t.standard_product_id
      where not cs.is_ai_membership` : sql``}
    )` : sql`catalog_read_shop_totals`;
  const rankingCtes = sql`${preparedTotals ? sql`prepared_totals as materialized (
      select e.standard_product_id, e.shop_id, e.currency, e.min_price, e.latest_captured_at, e.product_count, e.winner_id
      from ${preparedScope} e
      where e.currency = ${currency} and e.standard_product_id in (select id from catalog_standards)
        and e.shop_id in (select shop_id from catalog_shops)
        ${input.shopId ? sql`and e.shop_id = ${input.shopId}::bigint` : sql``}
        ${input.shopQuery ? sql`and e.shop_id in (select shop_id from catalog_shops
          where search_text like lower(${`%${input.shopQuery.replace(/[\\%_]/gu, '\\$&')}%`}))` : sql``}
    ),` : sql``} shop_totals as ${preparedTotals ? sql`not materialized` : sql`materialized`} (
      ${preparedTotals ? sql`select * from prepared_totals e where ${platformCondition}` : sql`
      select standard_product_id, shop_id, min(price) as min_price,
        max(captured_at) as latest_captured_at, count(*)::int as product_count
        ${customOfferSort ? sql`, ${minimumId} as winner_id,
          ${quoteWinnerId} as quote_winner_id` : sql``}
      from filtered_skus e group by standard_product_id, shop_id`}
    ), product_totals as materialized (
      select standard_product_id, min(min_price) as min_price, max(latest_captured_at) as latest_captured_at,
        sum(product_count)::int as product_count, count(*)::int as shop_count
        ${customOfferSort ? sql`, (min(array[min_price, winner_id::numeric]))[2]::bigint as minimum_id` : sql``}
      from shop_totals group by standard_product_id
    ), page as (
      select t.*, sp.sort_order, sp.name as standard_product_name, sp.platform, sp.is_ai_membership,
        sp.canonical_family, sp.canonical_product, sp.canonical_tier, ${sortValue} as sort_value
      from product_totals t join catalog_standards sp on sp.id = t.standard_product_id
      where ${afterCursor}
      order by sort_value, sort_order, standard_product_id limit ${limit + 1}
    ), visible_page as materialized (
      select * from page
      order by sort_value, sort_order, standard_product_id limit ${limit}
    )${salesSummary ? sql`, prepared_sales_page as materialized (
      select * from visible_page page where ${membershipPublished(sql`page.standard_product_id`)}
    ), live_sales_page as materialized (
      select * from visible_page page where not exists (
        select 1 from prepared_sales_page prepared where prepared.standard_product_id = page.standard_product_id
      )
    ), live_sales_prices as materialized (
      select r.product_id, r.standard_product_id, r.shop_id, r.captured_at, r.price, r.sold_count, r.currency, r.available
      from catalog_read_offer_prices r join live_sales_page page using (standard_product_id)
      where r.available and r.currency = ${currency}
    ), live_sales_skus as materialized (
      ${eligibleSkus('live_sales_prices')}
    ), live_sales_classified as materialized (
      select e.*, page.is_ai_membership and (e.membership_kind is not null or (
        select ${failedMembershipFeatures('p', 'source_shop')}
        from products p join shops source_shop on source_shop.id = p.shop_id where p.id = e.product_id
      )) as membership_eligible
      from live_sales_skus e join live_sales_page page using (standard_product_id)
    ), live_sales_groups as materialized (
      select standard_product_id, shop_id, membership_kind, membership_eligible,
        count(*)::int as product_count, min(price) as min_price, max(price) as max_price,
        max(captured_at) as latest_captured_at,
        ${minimumPick} as minimum_pick, ${salesPick} as sales_pick
      from live_sales_classified e
      group by standard_product_id, shop_id, membership_kind, membership_eligible
    ), live_sales_shop_totals as materialized (
      select standard_product_id, shop_id, min(min_price) as min_price,
        (min(minimum_pick))[2]::bigint as minimum_id,
        (min(sales_pick))[3]::bigint as quote_winner_id, (min(sales_pick))[2] as price,
        nullif(-(min(sales_pick))[1], -1)::bigint as sales_count_sort,
        max(latest_captured_at) as latest_captured_at
      from live_sales_groups group by standard_product_id, shop_id
    )` : sql``}${input.detailKind !== 'shops' && !customOfferSort ? sql`, preview_shop_totals as materialized (
      select * from (
        select s.*, row_number() over (partition by s.standard_product_id order by s.min_price, s.shop_id) as shop_rank
        from shop_totals s join visible_page using (standard_product_id)
      ) ranked where shop_rank <= 4
    )` : sql``}${salesSummary ? sql`` : sql`, shop_winner_ids as (
      ${customOfferSort && !preparedTotals ? sql`
      select quote_winner_id as product_id
        ${input.detailKind === 'shops' ? sql`, s.product_count as shop_product_count` : sql``}
      from shop_totals s join visible_page using (standard_product_id)` : sql`
      ${customOfferSort ? sql`
      select * from (
      select distinct on (e.standard_product_id, e.shop_id) e.product_id
        ${input.detailKind === 'shops' ? sql`, s.product_count as shop_product_count` : sql``}
      from visible_page page cross join lateral (
        select * from filtered_skus e where e.standard_product_id = page.standard_product_id offset 0
      ) e join shop_totals s on s.standard_product_id = e.standard_product_id and s.shop_id = e.shop_id
      order by e.standard_product_id, e.shop_id, ${quoteOrder('e')}) live_winners`
        : preparedTotals ? sql`select winner_id as product_id from preview_shop_totals` : sql`
      select min(e.product_id) as product_id${input.detailKind === 'shops' ? sql`, max(s.product_count)::int as shop_product_count` : sql``}
      from filtered_skus e join ${sql.table(input.detailKind !== 'shops' ? 'preview_shop_totals' : 'shop_totals')} s using (standard_product_id, shop_id)
      join visible_page using (standard_product_id) where e.price = s.min_price
      group by e.standard_product_id, e.shop_id`}`}
    )`}, shop_winners as (
      ${salesSummary ? sql`
      select t.sales_winner_id as product_id, t.latest_captured_at as captured_at, t.standard_product_id,
        t.sales_price as price, t.shop_id, null::text as membership_kind, t.sales_count as sales_count_sort
      from ${preparedScope} t join prepared_sales_page page using (standard_product_id)
      join catalog_shops sh on sh.shop_id = t.shop_id where t.currency = ${currency}
        ${input.shopId ? sql`and t.shop_id = ${input.shopId}::bigint` : sql``}
        ${input.shopQuery ? sql`and sh.search_text like lower(${`%${input.shopQuery.replace(/[\\%_]/gu, '\\$&')}%`})` : sql``}
      union all
      select t.quote_winner_id, t.latest_captured_at, t.standard_product_id, t.price, t.shop_id,
        null::text, t.sales_count_sort
      from live_sales_shop_totals t` : sql`
      select e.product_id, e.captured_at, e.standard_product_id, e.price, e.shop_id, e.membership_kind${input.detailKind === 'shops' ? sql`, w.shop_product_count` : sql``}
        ${needsSales ? sql`, e.sales_count_sort` : sql``}
      from shop_winner_ids w join filtered_skus e using (product_id)`}
    ), ranked_shops as (
      select w.*, row_number() over (partition by standard_product_id order by ${quoteOrder('w')}) as preview_rank
      from shop_winners w
    )`;
  function eligibleSkus(source: string) {
    return sql`
      select r.standard_product_id,
        ${optionsOnly ? sql`r.facet_tags, ${supportsAntigravity} as supports_antigravity` : sql`r.product_id, r.captured_at, ${kind} as membership_kind,
          ${price} as price, r.shop_id${needsSales ? sql`, r.sold_count as sales_count_sort` : sql``}`}
      from ${sql.table(source)} r
      join catalog_standards cs on cs.id = r.standard_product_id
      join catalog_shops sh on sh.shop_id = r.shop_id
      ${needsMembership ? sql`left join catalog_membership_kinds mk on cs.is_ai_membership and mk.product_id = r.product_id
        and mk.policy_version = ${MEMBERSHIP_POLICY_VERSION}` : sql``}
      where ${sql.join(conditions, sql` and `)}`;
  }
  const eligibleCte = sql`catalog_groups as materialized (
      select sp.id, sp.name, sp.platform, sp.sort_order, sp.canonical_family, sp.canonical_product, sp.canonical_tier,
        ${platformGroup} as platform_group, ${standardSearchText} as search_text
      from standard_products sp
      where sp.hidden = false and sp.merged_into_id is null and sp.verification_state = 'verified'
        ${input.standardProductId ? sql`and sp.id = ${input.standardProductId}::bigint` : sql``}
    ), catalog_standards as materialized (
      select cs.id, cs.name, cs.platform, cs.sort_order, cs.platform_group, cs.search_text,
        cs.canonical_family, cs.canonical_product, cs.canonical_tier,
        ${groupedStandard('cs')} as is_ai_membership
      from catalog_groups cs
      ${standardWords.length ? sql`where ${sql.join(standardWords.map(wordCondition), sql` and `)}` : sql``}
    ), catalog_shops as ${scopedSearch ? sql`not materialized` : sql`materialized`} (
      select sh.id as shop_id,
        ${scopedSearch || input.shopQuery ? sql`lower(normalize(sh.name, NFKC))` : sql`null::text`} as search_text
      from shops sh where sh.enabled = true and sh.deleted_at is null
    ), eligible_skus as not materialized (
      ${eligibleSkus(pricesOnly ? 'catalog_read_offer_prices' : 'catalog_read_offers')}
    )`;
  const scopeCtes = sql`scoped_skus as not materialized (
      select * from eligible_skus e where ${platformCondition}
    )`;
  const facetOptionsCtes = sql`facet_sets as materialized (
      ${input.newcomer || input.membershipKinds?.length || input.membershipSearch ? sql`
      select facet_tags::jsonb as tags, count(*)::int as weight from scoped_skus group by facet_tags`
        : sql`select f.facet_tags::jsonb as tags, f.product_count as weight
      from catalog_read_facet_counts f
      where f.facet_tags in (select facet_tags from scoped_skus)`}
    ), facet_tags as materialized (
      select t->>'name' as name, t->'value' as value, sum(e.weight)::int as priority
      from facet_sets e cross join lateral jsonb_array_elements(e.tags) t
      where t->>'name' = any(${PURCHASE_TAG_NAMES}::text[])
        and t <> ${supportTag}->0
      group by t->>'name', t->'value'
    ), facet_options as (
      select distinct name, value from facet_tags
      union
      select 'supported_client', '"antigravity"'::jsonb where exists (
        select 1 from scoped_skus where standard_product_id in (${geminiPlans}) and supports_antigravity)
      union
      select s->>'name', s->'value' from jsonb_array_elements(${JSON.stringify(input.tags.filter(tag => !minimumDaysDimension(tag.name)).map(({ name, value }) => ({ name, value })))}::jsonb) s
    )`;
  if (optionsOnly) {
    // Priority uses prepared-set frequency, not a count of matching offers.
    return sql<FacetResult>`with ${eligibleCte}, ${scopeCtes}, ${facetOptionsCtes}
      select coalesce(json_agg(json_build_object('name', name, 'value', value, 'priority', coalesce(t.priority, 0))
        order by name, value), '[]'::json) as tag_facets,
        null::text as next_expiry_at
      from facet_options f left join facet_tags t using (name, value)`;
  }
  const navigationIds = preparedTotals ? sql`select distinct standard_product_id from prepared_totals` : requestedPlatform || tags.length
    ? sql`select distinct standard_product_id from eligible_skus`
    : sql`select standard_product_id from product_totals`;
  return sql<CatalogResult>`with ${eligibleCte}, ${tags.length ? sql`purchase_matches as materialized (
      select r.product_id${matchedPrices ? sql`, r.standard_product_id, r.shop_id, r.captured_at, r.available, r.currency,
        ${needsSales ? sql`r.sold_count,` : sql``}
        case when ${verified} then r.settlement_price else r.listed_price end as price` : sql``}
      from catalog_read_offers r where ${filters}
    ),` : sql``} filtered_skus as ${materializeSkus ? sql`materialized` : sql`not materialized`} (
      select e.* from ${matchedPrices ? sql`(${eligibleSkus('purchase_matches')})` : sql`eligible_skus`} e
      where ${platformCondition}
      ${tags.length && !matchedPrices ? sql`and e.product_id in (select product_id from purchase_matches)` : sql``}
    ), ${rankingCtes}, preview_skus as materialized (
      select w.preview_rank, payload.*
      from (select * from ranked_shops where preview_rank <= 4) w
      cross join lateral (${selectedQuote(sql`w.product_id`)}) payload
    )${input.detailKind ? sql`, detail_skus as materialized (
      select detail.* from visible_page page cross join lateral (
        select d.*
        from ${sql.table(input.detailKind === 'shops' ? 'ranked_shops' : 'filtered_skus')} d
        where d.standard_product_id = page.standard_product_id
        order by ${detailOrder} limit ${detailPageSize} offset ${detailPage * detailPageSize}
      ) detail
    ), detail_entries as (
      select d.*, ${payloadFields}
      from detail_skus d join catalog_read_offers r using (product_id)
      join shops sh on sh.id = r.shop_id
    ), detail_payload as (
      select d.standard_product_id, coalesce(json_agg(${input.detailKind === 'shops' ? sql`json_build_object(
        'key', d.shop_id::text, 'name', d.shop_name, 'count', d.shop_product_count, 'offer',` : sql``}
        ${offerPayload('d')}${input.detailKind === 'shops' ? sql`)` : sql``}
        order by ${detailOrder}), '[]'::json) as entries
      from detail_entries d group by d.standard_product_id
    )` : sql``}${customOfferSort ? sql`, minimum_quote_ids as (
      ${!preparedTotals ? sql`select minimum_id as product_id from visible_page` : sql`
      ${salesSummary ? sql`select minimum_id as product_id from prepared_sales_page union all` : sql``}
      ${salesSummary ? sql`select product_id from (
        select (min(array[min_price, minimum_id::numeric]))[2]::bigint as product_id from live_sales_shop_totals
        group by standard_product_id
      ) live_minimum` : sql`select e.product_id from visible_page page
      cross join lateral (
        select product_id from filtered_skus e where e.standard_product_id = page.standard_product_id
        order by price, product_id limit 1
      ) e`}`}
    ), minimum_quotes as materialized (
      select payload.* from minimum_quote_ids winner
      cross join lateral (${selectedQuote(sql`winner.product_id`)}) payload
    )` : sql``}, catalog_items as (
      select page.sort_order, page.standard_product_id, page.standard_product_name, page.platform, page.is_ai_membership, page.sort_value,
        page.canonical_family, page.canonical_product, page.canonical_tier,
        page.product_count, page.shop_count, page.latest_captured_at, json_agg(${offerPayload('w')} order by w.preview_rank) as offers
        ${customOfferSort ? sql`, (select ${offerPayload('lowest')} from minimum_quotes lowest
          where lowest.standard_product_id = page.standard_product_id) as min_offer` : sql``}
      from visible_page page join preview_skus w using (standard_product_id)
      group by page.sort_order, page.standard_product_id, page.standard_product_name, page.platform, page.is_ai_membership, page.sort_value,
        page.canonical_family, page.canonical_product, page.canonical_tier,
        page.product_count, page.shop_count, page.latest_captured_at
    ), prepared_membership_page as materialized (
      select page.* from visible_page page where page.is_ai_membership and ${preparedMembership}
        and ${membershipPublished(sql`page.standard_product_id`)}
    ), live_membership_page as materialized (
      select page.* from visible_page page
      where page.is_ai_membership
        and not exists (select 1 from prepared_membership_page p where p.standard_product_id = page.standard_product_id)
    ), membership_candidates as materialized (
      select e.* from live_membership_page page
      ${salesSummary ? sql`join live_sales_skus e using (standard_product_id)`
        : materializeSkus ? sql`join filtered_skus e using (standard_product_id)` : sql`cross join lateral (
        select e.* from filtered_skus e where e.standard_product_id = page.standard_product_id offset 0
      ) e`}
    ), membership_skus as materialized (
      select e.* from membership_candidates e
      where e.membership_kind is not null or (select ${failedMembershipFeatures('p', 'source_shop')}
          from products p join shops source_shop on source_shop.id = p.shop_id where p.id = e.product_id)
    ), membership_shop_totals as materialized (
      ${salesSummary ? sql`
      select standard_product_id, membership_kind, shop_id, product_count, min_price, max_price,
        latest_captured_at, sales_pick[3]::bigint as winner_id, minimum_pick,
        sales_pick[2] as winner_price, nullif(-sales_pick[1], -1)::bigint as sales_count_sort
      from live_sales_groups where membership_eligible` : sql`
      select standard_product_id, membership_kind, shop_id, count(*)::int as product_count,
        min(price) as min_price, max(price) as max_price, max(captured_at) as latest_captured_at,
        ${quoteWinnerId} as winner_id,
        ${minimumPick} as minimum_pick
        ${needsSales ? sql`, (${salesPick})[2] as winner_price,
          nullif(-(${salesPick})[1], -1)::bigint as sales_count_sort` : sql``}
      from membership_skus e group by standard_product_id, membership_kind, shop_id`}
      union all
      select t.standard_product_id, nullif(t.membership_kind, 'unclassified'), t.shop_id,
        t.product_count, t.min_price, t.max_price, t.latest_captured_at,
        ${needsSales ? sql`t.sales_winner_id, array[t.min_price, t.winner_id::numeric], t.sales_price, t.sales_count`
          : sql`t.winner_id, array[t.min_price, t.winner_id::numeric]`}
      from catalog_read_membership_totals t join prepared_membership_page page using (standard_product_id)
      join catalog_shops sh on sh.shop_id = t.shop_id
      where t.currency = ${currency}
        and ${membershipScope(input, sql<boolean>`true`, sql<MembershipKind | null>`nullif(t.membership_kind, 'unclassified')`, sql<boolean>`true`)}
        ${input.shopId ? sql`and t.shop_id = ${input.shopId}::bigint` : sql``}
        ${input.shopQuery ? sql`and sh.search_text like lower(${`%${input.shopQuery.replace(/[\\%_]/gu, '\\$&')}%`})` : sql``}
    ), membership_counts as (
      select standard_product_id, membership_kind, count(*)::int as shop_count, sum(product_count)::int as product_count,
        min(min_price)::text as min_price, max(max_price)::text as max_price, max(latest_captured_at) as latest_captured_at,
        (min(minimum_pick))[2]::bigint as minimum_id
      from membership_shop_totals group by standard_product_id, membership_kind
    )${customOfferSort ? sql`, membership_minimum_quotes as materialized (
      select payload.* from (select distinct minimum_id from membership_counts) winner
      cross join lateral (${selectedQuote(sql`winner.minimum_id`)}) payload
    )` : sql``}, membership_shop_winners as (
      ${needsSales ? sql`
      select standard_product_id, membership_kind, shop_id, winner_id as product_id,
        winner_price as price, latest_captured_at as captured_at, sales_count_sort from membership_shop_totals`
        : customOfferSort ? sql`select e.* from membership_shop_totals t join membership_skus e
        on e.product_id = t.winner_id` : sql`
      select standard_product_id, membership_kind, shop_id, winner_id as product_id,
        min_price as price, latest_captured_at as captured_at from membership_shop_totals`}
    ), membership_ranked as (
      select e.*, row_number() over (partition by standard_product_id, membership_kind
        order by ${quoteOrder('e')}) as group_rank
      from membership_shop_winners e
    ), membership_preview as materialized (
      select g.standard_product_id, g.membership_kind, g.shop_id, g.price, g.group_rank,
        payload.* from (select * from membership_ranked where group_rank <= 4) g
      cross join lateral (
        select r.product_id, r.captured_at, ${payloadFields} from catalog_read_offers r
        join shops sh on sh.id = r.shop_id where r.product_id = g.product_id offset 0
      ) payload
    ), membership_payloads as (
      select g.standard_product_id, g.membership_kind,
        json_agg(${offerPayload('g')} order by g.group_rank) as offers
      from membership_preview g group by g.standard_product_id, g.membership_kind
    ), membership_groups as materialized (
      select c.standard_product_id, json_agg(json_build_object(
        'kind', coalesce(c.membership_kind, 'unclassified'), 'shopCount', c.shop_count, 'productCount', c.product_count,
        'minPrice', c.min_price, 'maxPrice', c.max_price, 'latestCapturedAt', c.latest_captured_at,
        'offers', g.offers
        ${customOfferSort ? sql`, 'minOffer', (select ${offerPayload('lowest')}
          from membership_minimum_quotes lowest where lowest.product_id = c.minimum_id)` : sql``}
      ) order by array_position(${[...MEMBERSHIP_GROUPS]}::text[], coalesce(c.membership_kind, 'unclassified'))) as groups
      from membership_counts c left join membership_payloads g on g.standard_product_id = c.standard_product_id
        and g.membership_kind is not distinct from c.membership_kind
      group by c.standard_product_id
    ), returned_shop_ids as materialized (
      select distinct shop_id from preview_skus
      union select shop_id from membership_preview
      ${customOfferSort ? sql`
      union select shop_id from minimum_quotes
      union select shop_id from membership_minimum_quotes` : sql``}
      ${input.detailKind ? sql`union select shop_id from detail_skus` : sql``}
    ), catalog_page as (
    select
      (select count(*) > ${limit} from page) as has_next,
      (select coalesce(json_agg(${input.detailKind ? sql`jsonb_build_object` : sql`json_build_object`}(
        'id', standard_product_id::text, 'name', standard_product_name, 'platform', platform, 'isAiMembership', is_ai_membership and not ${googleMailStandard('catalog_items')},
        'identity', json_build_object('family', canonical_family, 'product', canonical_product, 'tier', canonical_tier),
        'sortOrder', sort_order::text, 'sortValue', sort_value::text, 'offers', offers,
        ${customOfferSort ? sql`'minOffer', min_offer,` : sql``}
        'shopCount', shop_count, 'productCount', product_count, 'latestCapturedAt', latest_captured_at
      )${input.detailKind ? sql` || jsonb_build_object('detail', jsonb_build_object(
        'kind', ${input.detailKind}::text, 'page', ${detailPage}::bigint, 'pageSize', ${detailPageSize}::int,
        'total', ${input.detailKind === 'shops' ? sql`shop_count` : sql`product_count`},
        'entries', coalesce((select entries from detail_payload d where d.standard_product_id = catalog_items.standard_product_id), '[]'::json)
      ))` : sql``} order by sort_value, sort_order, standard_product_id), '[]'::json)
        from catalog_items) as entries,
      (select coalesce(json_object_agg(standard_product_id::text, groups), '{}'::json)
        from membership_groups) as membership_groups,
      (select coalesce(json_agg(platform order by platform), '[]'::json)
       from (select distinct sp.platform_group as platform from (${navigationIds}) e
         join catalog_standards sp on sp.id = e.standard_product_id) platforms) as platform_facets,
      (select count(*)::int from product_totals) as total,
      (select coalesce(sum(product_count), 0)::int from product_totals) as offer_total,
      null::text as next_expiry_at
    ) select p.*, coalesce((select json_agg(json_build_object(
      'shop_id', r.shop_id::text, 'score', r.score, 'details', r.details))
      from catalog_shop_ratings r join returned_shop_ids s using (shop_id)), '[]'::json) as shop_ratings
    from catalog_page p
  `;
}

function catalogPageLimit(value: number): number {
  return Math.min(Math.max(Math.trunc(value || DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE);
}
