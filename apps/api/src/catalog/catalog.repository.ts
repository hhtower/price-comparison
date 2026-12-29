import { sharedProtocols } from '#source-hosts';
import { tagConditions } from './tag-conditions.js';
import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { DATABASE } from '../database/database.providers.js';
import { DomainValidationError } from '../common/errors.js';
import { normalizedProductName } from '../products/product-name-deletion.js';
import type { DatabaseSchema } from '../database/types.js';
import { type ShopRatingDetails } from '../shops/shop-rating.js';
import { CATALOG_PLATFORMS, groupCatalogPlatforms, normalizeCatalogPlatform } from '@price-comparison/catalog/platform-groups';
import { catalogPlatformGroup } from './catalog-order.js';
import { CATALOG_QUOTE_POLICY, checkoutKey, checkoutTotal, commonPriceRanges, defaultQuotePolicy, verifiedCheckout, verifiedTotal, type QuotePolicy } from './quote-policy.js';
import { sanitizeOfferName, standardProductDisplayName, standardProductKind } from '@price-comparison/catalog/catalog-display';
import { offerDetailText, searchWords, standardSearchText, wordCondition } from './offer-search.js';
import { catalogIdentityNames } from '@price-comparison/catalog/catalog-search';
import { PriceHistoryRepository, type PriceHistoryScope } from './price-history.repository.js';
import { catalogFeature, googleMailStandard, groupedStandard } from './google-mail.js';
import { GOOGLE_MAIL_KINDS, isAiMembership, MEMBERSHIP_GROUPS, MEMBERSHIP_POLICY_VERSION,
  newcomerMembershipKinds, type CatalogFeatureKind, type MembershipGroup, type MembershipKind } from '@price-comparison/catalog/membership-policy';
import { failedMembershipFeatures, membershipGroupKind, membershipGroupingFingerprint } from '../standardization/membership-classification.js';
import { supportedClients, minimumDaysDimension, type PurchaseTag } from '@price-comparison/catalog/purchase-attributes';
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
      and m.publication_state = 'published' and p.deleted_at is null and sh.deleted_at is null and sh.enabled = true offset 0)`;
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
  readonly checkoutKey?: string;
  readonly priceMax?: string;
  readonly currency?: string;
  readonly offerSort?: CatalogOfferSort;
  readonly detailKind?: 'offers' | 'shops';
  readonly groupByName?: true;
  readonly sameNameAs?: string;
  readonly detailPage?: number;
  readonly detailPageSize?: number;
  readonly platform?: string;
  readonly search?: string;
  readonly searchOffers?: true;
  readonly clients?: readonly string[];
  readonly newcomer?: boolean;
  readonly membershipKinds?: readonly MembershipGroup[];
  readonly membershipSearch?: { readonly kinds: readonly MembershipKind[]; readonly terms: readonly string[] };
  readonly tags: readonly CatalogTag[];
  readonly cursor?: string;
  readonly limit: number;
}

export interface CatalogOffer {
  readonly sameNameCount?: number;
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

export type CatalogDetail = {
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly commonPrice?: readonly [string, string] | null;
} & (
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

export type CatalogFacetsQuery = Pick<CatalogQuery, 'platform' | 'search' | 'searchOffers' | 'clients' | 'tags' | 'newcomer' | 'membershipKinds' | 'membershipSearch'
  | 'standardProductId' | 'shopQuery' | 'shopId' | 'priceMin' | 'priceMax' | 'currency' | 'quantity' | 'checkoutKey'>;
export interface CatalogFacets { readonly nextExpiryAt?: string | null; readonly tagFacets: readonly (Pick<CatalogTag, 'name' | 'value'> & { readonly priority: number })[] }

interface CatalogResult {
  has_next: boolean;
  shop_ratings: { shop_id: string; score: string | null; details: ShopRatingDetails | null }[];
  membership_groups: Record<string, readonly CatalogMembershipGroup[]>;
  entries: (Omit<CatalogItem, 'standardProductId'> & { sortOrder: string; sortValue: string })[];
  platform_facets: string[];
  total: number;
  offer_total: number;
  next_expiry_at: string | null;
}

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;
const PURCHASE_TAG_NAMES = Object.keys(PRODUCT_TAG_RULES);
function publicPurchaseTags(): RawBuilder<unknown> {
  return sql`(select coalesce(jsonb_agg(tag order by ordinal), '[]'::jsonb)
    from jsonb_array_elements(r.tags) with ordinality entries(tag, ordinal)
    where tag->>'name' = any(${PURCHASE_TAG_NAMES}::text[]))`;
}

function offerPriceText(alias: string): RawBuilder<string | null> {
  const offer = sql.table(alias);
  return sql<string | null>`(case when ${offer}.settlement_quantity = 1 then round(${offer}.price, 2) else ${offer}.price end)::text`;
}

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
  commonPriceSource?: (standardProductId: string, feature?: MembershipGroup) => RawBuilder<unknown>;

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
    const result = (await this.runRead(database => buildCatalogQuery(input, this.commonPriceSource).execute(database))).rows[0]!;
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
        ...(detail ? { detail } : {}), name: standardProductDisplayName(item.name), standardProductId: item.id };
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
      (${checkoutTotal})::text as "settlementTotalAmount",
      r.merchant_minimum as "merchantMinimum",
      case when ${verified} then r.settlement_payment_method else '支付价（预估：售价）' end as "paymentMethod",
      to_char(r.captured_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "capturedAt",
      null::text as "priceExpiresAt", r.is_stale as stale, r.stock_available as "inStock",
      r.stock_quantity::float8 as "stockQuantity",
      r.sold_count::float8 as "soldCount",
      (sh.protocol is null or sh.protocol <> all(${sharedProtocols}::text[])) as "independentShop"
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
        ${input.quantity !== undefined ? sql`and ${verifiedCheckout(input.quantity)}` : sql``}
        and ${price} >= 0 and ${price} < 'Infinity'::numeric
        ${input.currency ? sql`and r.currency = ${input.currency}` : sql``}
        ${input.priceMax !== undefined ? sql`and ${price} <= ${input.priceMax}::numeric` : sql``}
        ${input.tags.length ? sql`and ${sql.join(tagConditions(input.tags, sql`r.tags`).map(tag => tag.condition), sql` and `)}` : sql``}
      order by r.product_id`.execute(this.database);
    return result.rows.map(publicOffer);
  }

  async facets(input: CatalogFacetsQuery): Promise<CatalogFacets> {
    const result = await this.runRead(database => buildCatalogQuery({ ...input, limit: 1 }, undefined, true).execute(database));
    return { tagFacets: result.rows[0]!.tag_facets, nextExpiryAt: result.rows[0]!.next_expiry_at };
  }

  async explainFacets(input: CatalogFacetsQuery, timing = true): Promise<unknown> {
    const result = await this.runRead(database => sql<{ 'QUERY PLAN': unknown }>`
      explain (analyze, buffers, timing ${sql.lit(timing)}, format json) ${buildCatalogQuery({ ...input, limit: 1 }, undefined, true)}
    `.execute(database));
    return result.rows[0]?.['QUERY PLAN'] ?? [];
  }

  async explain(input: CatalogQuery, timing = true): Promise<unknown> {
    const result = await this.runRead(database => sql<{ 'QUERY PLAN': unknown }>`
      explain (analyze, buffers, timing ${sql.lit(timing)}, format json) ${buildCatalogQuery(input, this.commonPriceSource)}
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
function buildCatalogQuery(input: CatalogQuery, source: undefined, optionsOnly: true): RawBuilder<FacetResult>;
function buildCatalogQuery(input: CatalogQuery, source: CatalogRepository['commonPriceSource'], optionsOnly?: false): RawBuilder<CatalogResult>;
function buildCatalogQuery(input: CatalogQuery, source: CatalogRepository['commonPriceSource'], optionsOnly = false): RawBuilder<CatalogResult> | RawBuilder<FacetResult> {
  const needsSales = input.offerSort === 'sales';
  const customOfferSort = input.offerSort !== undefined && input.offerSort !== 'price';
  const scopedSearch = Boolean(input.standardProductId && input.search && (input.detailKind || input.searchOffers));
  const offerSearch = scopedSearch || input.clients?.length;
  const pricesOnly = !optionsOnly && !offerSearch && !input.groupByName && !input.sameNameAs && input.quantity === undefined;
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
  const checkoutPrice = input.quantity === undefined ? sql`case when ${verifiedCheckout(1)} then r.settlement_price end` : verifiedTotal(input.quantity);
  const payloadFields = sql`r.product_name, r.product_url, r.product_spec, sh.name as shop_name,
    (sh.protocol is null or sh.protocol <> all(${sharedProtocols}::text[])) as independent_shop,
    ${publicPurchaseTags()} as tags, r.listed_price, r.currency, r.stock_quantity, r.sold_count,
    case when ${verified} and ${settlementVerified} then 'verified' else 'estimated' end as price_status,
    case when ${verified} and ${settlementVerified} then r.settlement_verified_at end as price_verified_at,
    null::timestamptz as price_expires_at, null::timestamptz as inventory_expires_at,
    case when ${verified} then r.settlement_payment_method else '支付价（预估：售价）' end as payment_method,
    case when ${verified} then r.settlement_quantity else 1 end as settlement_quantity,
    (${checkoutTotal})::text as settlement_total_amount, r.merchant_minimum`;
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
  if (input.standardProductId) conditions.push(sql`r.standard_product_id = ${input.standardProductId}::bigint`);
  for (const client of supportedClients) {
    if (!input.clients?.includes(client.value)) continue;
    const names = client.terms.map(term => wordCondition(term, sql`cs.search_text`));
    const tag = { name: 'supported_client', value: client.value };
    conditions.push(sql`(${sql.join(names, sql` or `)} or r.tags @> ${JSON.stringify([tag])}::jsonb)`);
  }
  if (input.shopId) conditions.push(sql`r.shop_id = ${input.shopId}::bigint`);
  if (input.sameNameAs) conditions.push(sql`${normalizedProductName('r.product_name')} = (
    select nullif(${normalizedProductName('anchor.product_name')}, '') from catalog_read_offers anchor
    where anchor.product_id = ${input.sameNameAs}::bigint and anchor.standard_product_id = ${input.standardProductId}::bigint
      and anchor.available and anchor.shop_id in (select shop_id from catalog_shops))`);
  if (input.shopQuery) conditions.push(sql`r.shop_id in (select shop_id from catalog_shops
    where search_text like lower(${`%${input.shopQuery.replace(/[\\%_]/gu, '\\$&')}%`}))`);
  if (input.priceMin !== undefined) conditions.push(sql`${price} >= ${input.priceMin}::numeric`);
  if (input.quantity !== undefined) conditions.push(verifiedCheckout(input.quantity));
  if (input.checkoutKey) conditions.push(sql`${checkoutKey()} = ${input.checkoutKey}`);
  if (input.priceMax !== undefined) conditions.push(sql`${price} <= ${input.priceMax}::numeric`);
  const currency = input.currency ?? 'CNY';
  if (currency) conditions.push(sql`r.currency = ${currency}`);
  // Normalized detail requests target one standard product; cap rows before JSON construction.
  const detailPage = input.detailPage ?? 0;
  const detailPageSize = Math.min(Math.max(Math.trunc(input.detailPageSize ?? 4), 1), 50);
  let commonPrice = sql``;
  if (input.detailKind && detailPage === 0 && !input.shopId && !input.sameNameAs && (input.quantity ?? 1) === 1) {
    const cached = input.standardProductId && currency === 'CNY' && !input.tags.length && !input.checkoutKey
      && !input.search && !input.clients?.length && !input.shopQuery && !input.priceMin && !input.priceMax
      && !input.newcomer && !input.membershipSearch && (input.membershipKinds?.length ?? 0) <= 1
      ? source?.(input.standardProductId, input.membershipKinds?.[0]) : undefined;
    const ranges = commonPriceRanges(sql`select e.standard_product_id as sku, e.shop_id, r.settlement_price as price
      from filtered_skus e join catalog_read_offers r using (product_id)
      where e.standard_product_id = catalog_items.standard_product_id and ${verifiedCheckout(1)}`);
    commonPrice = sql`'commonPrice', coalesce(${cached ?? sql`null::jsonb`}, (select to_jsonb(common) from (${ranges}) ranges)),`;
  }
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
  const quoteWinnerId = needsSales ? sql`(${salesPick})[3]::bigint`
    : sql`(array_agg(e.product_id order by ${quoteOrder('e')}))[1]`;
  const detailOrder = quoteOrder('d');
  const namePartition = sql`name_key, case when name_key = '' then product_id end`;
  const platformGroup = catalogPlatformGroup();
  const requestedPlatform = input.platform ? normalizeCatalogPlatform(input.platform) : undefined;
  const isGroup = requestedPlatform === 'other' || CATALOG_PLATFORMS.some(group => group.id === requestedPlatform);
  const platformCondition = !requestedPlatform ? sql`true` : sql`e.standard_product_id in (
    select sp.id from catalog_standards sp where ${isGroup
    ? sql`sp.platform_group = ${requestedPlatform}` : sql`lower(btrim(sp.platform)) = ${requestedPlatform}`})`;
  const words = searchWords(input.search ?? '');
  const matchWord = (word: string) => scopedSearch
    ? wordCondition(word, sql`cs.search_text`, sql`concat_ws(' ', r.product_name, copy.detail_text)`)
    : wordCondition(word, sql`cs.search_text`);
  const standardWords = !scopedSearch && !input.membershipSearch ? words : [];
  const aiSearch = input.membershipSearch?.terms.reduce((text, term) => text.replaceAll(term, ''), input.search ?? '')
    .replace(/\(\s*\)/gu, '');
  if (aiSearch !== undefined && aiSearch !== (input.search ?? '')) {
    const aiWords = searchWords(aiSearch);
    conditions.push(sql`(
      (${ai} and ${aiWords.length ? sql.join(aiWords.map(matchWord), sql` and `) : sql`true`})
      or (not (${ai}) and ${words.length ? sql.join(words.map(matchWord), sql` and `) : sql`true`}))`);
  } else if (!standardWords.length) conditions.push(...words.map(matchWord));
  const tags = tagConditions(input.tags, sql`r.tags`);
  const matchedPrices = pricesOnly && tags.length > 0;
  const filters = tags.length ? sql.join(tags.map(({ condition }) => condition), sql` and `) : sql`true`;
  const cursor = input.cursor ? decodeCatalogCursor(input.cursor) : undefined;
  const sort = input.sort ?? 'default';
  if (cursor && (cursor.sort ?? 'default') !== sort) throw new DomainValidationError('INVALID_CURSOR', '分页游标与排序方式不一致');
  const sortValue = sort === 'price' ? sql`coalesce(lows.pick[1], 'Infinity'::numeric)` : sort === 'updated' ? sql`-extract(epoch from latest_captured_at)` : sql`0::numeric`;
  const afterCursor = !cursor ? sql`true` : sort === 'default'
    ? sql`(sort_order, standard_product_id) > (${cursor.sortOrder}, ${cursor.standardProductId})`
    : sql`(${sortValue}, sort_order, standard_product_id) > (${cursor.sortValue}::numeric, ${cursor.sortOrder}, ${cursor.standardProductId})`;
  const unfilteredPrices = !offerSearch && !input.sameNameAs && !tags.length && input.quantity === undefined && input.priceMin === undefined && input.priceMax === undefined;
  const preparedTotals = unfilteredPrices && !input.detailKind && !input.membershipSearch;
  const preparedSales = needsSales && unfilteredPrices;
  const salesSummary = preparedSales && preparedTotals;
  const preparedMembership = (!customOfferSort || needsSales) && unfilteredPrices;
  const materializeSkus = Boolean(input.detailKind) || customOfferSort && !preparedSales
    || !preparedTotals && Boolean(offerSearch || requestedPlatform || tags.length || membershipFiltered);
  // Source changes use live rows until the worker publishes all totals in the same transaction.
  const membershipPublished = (id: RawBuilder<unknown>) => sql<boolean>`exists (
    select 1 from catalog_read_shop_totals ready where ready.standard_product_id = ${id}
      and ready.membership_policy_version = ${membershipGroupingFingerprint()}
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
  const checkoutLows = sql`feature_lows as materialized (
      select e.standard_product_id, e.membership_kind, min(array[e.checkout_price, e.product_id::numeric]) as pick
      from filtered_skus e ${sort === 'price' ? sql`` : sql`join visible_page using (standard_product_id)`}
      where e.checkout_price is not null group by e.standard_product_id, e.membership_kind
    ), product_lows as materialized (
      select standard_product_id, min(pick) as pick from feature_lows group by standard_product_id
    )`;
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
        ${customOfferSort ? sql`, ${quoteWinnerId} as quote_winner_id`
          : input.detailKind === 'shops' ? sql`, (${minimumPick})[2]::bigint as quote_winner_id` : sql``}
      from filtered_skus e group by standard_product_id, shop_id`}
    ), product_totals as materialized (
      select standard_product_id, max(latest_captured_at) as latest_captured_at,
        sum(product_count)::int as product_count, count(*)::int as shop_count
      from shop_totals group by standard_product_id
    ), ${sort === 'price' ? sql`${checkoutLows},` : sql``} page as (
      select t.*, sp.sort_order, sp.name as standard_product_name, sp.platform, sp.is_ai_membership,
        sp.canonical_family, sp.canonical_product, sp.canonical_tier, ${sortValue} as sort_value
      from product_totals t join catalog_standards sp on sp.id = t.standard_product_id
      ${sort === 'price' ? sql`left join product_lows lows using (standard_product_id)` : sql``}
      where ${afterCursor}
      order by sort_value, sort_order, standard_product_id limit ${limit + 1}
    ), visible_page as materialized (
      select * from page
      order by sort_value, sort_order, standard_product_id limit ${limit}
    )${sort === 'price' ? sql`` : sql`, ${checkoutLows}`}${salesSummary ? sql`, prepared_sales_page as materialized (
      select * from visible_page page where ${membershipPublished(sql`page.standard_product_id`)}
    ), live_sales_page as materialized (
      select * from visible_page page where not exists (
        select 1 from prepared_sales_page prepared where prepared.standard_product_id = page.standard_product_id
      )
    ), live_sales_skus as materialized (
      select e.* from filtered_skus e join live_sales_page using (standard_product_id)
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
        ${salesPick} as sales_pick
      from live_sales_classified e
      group by standard_product_id, shop_id, membership_kind, membership_eligible
    ), live_sales_shop_totals as materialized (
      select standard_product_id, shop_id,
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
      ${input.detailKind === 'shops' || customOfferSort && !preparedTotals ? sql`
      select quote_winner_id as product_id
        ${input.detailKind === 'shops' ? sql`, s.product_count as shop_product_count` : sql``}
      from shop_totals s join visible_page using (standard_product_id)` : sql`
      ${customOfferSort ? sql`
      select * from (
      select distinct on (e.standard_product_id, e.shop_id) e.product_id
      from visible_page page cross join lateral (
        select * from filtered_skus e where e.standard_product_id = page.standard_product_id offset 0
      ) e join shop_totals s on s.standard_product_id = e.standard_product_id and s.shop_id = e.shop_id
      order by e.standard_product_id, e.shop_id, ${quoteOrder('e')}) live_winners`
        : preparedTotals ? sql`select winner_id as product_id from preview_shop_totals` : sql`
      select min(e.product_id) as product_id
      from filtered_skus e join preview_shop_totals s using (standard_product_id, shop_id)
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
        ${optionsOnly ? sql`r.facet_tags` : sql`r.product_id, r.captured_at, ${kind} as membership_kind,
          ${price} as price, r.shop_id,
          ${source === 'purchase_matches' ? sql`r.checkout_price` : checkoutPrice} as checkout_price
          ${input.groupByName ? sql`, ${normalizedProductName('r.product_name')} as name_key` : sql``}
          ${needsSales ? sql`, r.sold_count as sales_count_sort` : sql``}`}
      from ${sql.table(source)} r
      ${scopedSearch ? sql`cross join lateral (
        select ${offerDetailText(sql`r.product_spec`, sql`p.source_description`)} as detail_text
        from products p where p.id = r.product_id offset 0
      ) copy` : sql``}
      join catalog_standards cs on cs.id = r.standard_product_id
      join catalog_shops sh on sh.shop_id = r.shop_id
      ${needsMembership ? sql`left join catalog_membership_kinds mk on cs.is_ai_membership and mk.product_id = r.product_id
        and mk.policy_version = ${MEMBERSHIP_POLICY_VERSION}` : sql``}
      where ${sql.join(conditions, sql` and `)}`;
  }
  const eligibleCte = sql`catalog_groups as materialized (
      select sp.id, sp.name, sp.platform, sp.sort_order, sp.canonical_family, sp.canonical_product, sp.canonical_tier,
        ${platformGroup} as platform_group, ${words.length || input.clients?.length ? standardSearchText : sql`null::text`} as search_text
      from standard_products sp
      where sp.hidden = false and sp.merged_into_id is null and sp.verification_state = 'verified'
        ${input.standardProductId ? sql`and sp.id = ${input.standardProductId}::bigint` : sql``}
    ), catalog_standards as materialized (
      select cs.id, cs.name, cs.platform, cs.sort_order, cs.platform_group, cs.search_text,
        cs.canonical_family, cs.canonical_product, cs.canonical_tier,
        ${groupedStandard('cs')} as is_ai_membership
      from catalog_groups cs
      ${standardWords.length ? sql`where ${sql.join(standardWords.map(matchWord), sql` and `)}` : sql``}
    ), catalog_shops as materialized (
      select sh.id as shop_id,
        ${input.shopQuery ? sql`lower(normalize(sh.name, NFKC))` : sql`null::text`} as search_text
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
      group by t->>'name', t->'value'
    ), facet_options as (
      select distinct name, value from facet_tags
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
        ${needsSales ? sql`r.sold_count,` : sql``} ${checkoutPrice} as checkout_price,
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
    )${input.groupByName ? sql`, name_winners as materialized (
      select distinct on (${namePartition}) d.*, count(*) over (partition by ${namePartition}) as name_count
      from filtered_skus d order by ${namePartition}, ${detailOrder}
    )` : sql``}${input.detailKind ? sql`, detail_skus as materialized (
      select detail.* from visible_page page cross join lateral (
        select d.*
        from ${sql.table(input.detailKind === 'shops' ? 'ranked_shops' : input.groupByName ? 'name_winners' : 'filtered_skus')} d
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
        ${offerPayload('d')}${input.detailKind === 'shops' ? sql`)` : input.groupByName ? sql`::jsonb || jsonb_build_object('sameNameCount', d.name_count)` : sql``}
        order by ${detailOrder}), '[]'::json) as entries
      from detail_entries d group by d.standard_product_id
    )` : sql``}${customOfferSort ? sql`, minimum_quotes as materialized (
      select payload.* from product_lows winner join visible_page using (standard_product_id)
      cross join lateral (${selectedQuote(sql`winner.pick[2]::bigint`)}) payload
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
        latest_captured_at, sales_pick[3]::bigint as winner_id,
        sales_pick[2] as winner_price, nullif(-sales_pick[1], -1)::bigint as sales_count_sort
      from live_sales_groups where membership_eligible` : sql`
      select standard_product_id, membership_kind, shop_id, count(*)::int as product_count,
        min(price) as min_price, max(price) as max_price, max(captured_at) as latest_captured_at,
        ${quoteWinnerId} as winner_id
        ${needsSales ? sql`, (${salesPick})[2] as winner_price,
          nullif(-(${salesPick})[1], -1)::bigint as sales_count_sort` : sql``}
      from membership_skus e group by standard_product_id, membership_kind, shop_id`}
      union all
      select t.standard_product_id, nullif(t.membership_kind, 'unclassified'), t.shop_id,
        t.product_count, t.min_price, t.max_price, t.latest_captured_at,
        ${needsSales ? sql`t.sales_winner_id, t.sales_price, t.sales_count` : sql`t.winner_id`}
      from catalog_read_membership_totals t join prepared_membership_page page using (standard_product_id)
      join catalog_shops sh on sh.shop_id = t.shop_id
      where t.currency = ${currency}
        and ${membershipScope(input, sql<boolean>`true`, sql<MembershipKind | null>`nullif(t.membership_kind, 'unclassified')`, sql<boolean>`true`)}
        ${input.shopId ? sql`and t.shop_id = ${input.shopId}::bigint` : sql``}
        ${input.shopQuery ? sql`and sh.search_text like lower(${`%${input.shopQuery.replace(/[\\%_]/gu, '\\$&')}%`})` : sql``}
    ), membership_counts as (
      select standard_product_id, membership_kind, count(*)::int as shop_count, sum(product_count)::int as product_count,
        max(max_price)::text as max_price, max(latest_captured_at) as latest_captured_at
      from membership_shop_totals group by standard_product_id, membership_kind
    )${customOfferSort ? sql`, membership_minimum_quotes as materialized (
      select payload.* from feature_lows winner join visible_page page using (standard_product_id)
      cross join lateral (${selectedQuote(sql`winner.pick[2]::bigint`)}) payload where page.is_ai_membership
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
        'minPrice', round(lows.pick[1], 2)::text, 'maxPrice', c.max_price, 'latestCapturedAt', c.latest_captured_at,
        'offers', g.offers
        ${customOfferSort ? sql`, 'minOffer', (select ${offerPayload('lowest')}
          from membership_minimum_quotes lowest where lowest.product_id = lows.pick[2]::bigint)` : sql``}
      ) order by array_position(${[...MEMBERSHIP_GROUPS]}::text[], coalesce(c.membership_kind, 'unclassified'))) as groups
      from membership_counts c left join membership_payloads g on g.standard_product_id = c.standard_product_id
        and g.membership_kind is not distinct from c.membership_kind
      left join feature_lows lows on lows.standard_product_id = c.standard_product_id
        and lows.membership_kind is not distinct from c.membership_kind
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
        'minPrice', round(lows.pick[1], 2)::text,
        ${customOfferSort ? sql`'minOffer', min_offer,` : sql``}
        'shopCount', shop_count, 'productCount', product_count, 'latestCapturedAt', latest_captured_at
      )${input.detailKind ? sql` || jsonb_build_object('detail', jsonb_build_object(
        'kind', ${input.detailKind}::text, 'page', ${detailPage}::bigint, 'pageSize', ${detailPageSize}::int,
        'total', ${input.detailKind === 'shops' ? sql`shop_count` : input.groupByName ? sql`(select count(*) from name_winners)` : sql`product_count`},
        ${commonPrice}
        'entries', coalesce((select entries from detail_payload d where d.standard_product_id = catalog_items.standard_product_id), '[]'::json)
      ))` : sql``} order by sort_value, sort_order, standard_product_id), '[]'::json)
        from catalog_items left join product_lows lows using (standard_product_id)) as entries,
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
