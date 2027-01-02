import { Inject, Injectable } from '@nestjs/common';
import { CACHE, type Cache } from '../cache/cache.js';
import { CatalogRepository, type CatalogFacets, type CatalogFacetsQuery, type CatalogPage, type CatalogQuery, type CatalogSort, type CatalogTag, type PublicCatalogProduct, type PublicProductIdentity } from './catalog.repository.js';
import { DomainValidationError } from '../common/errors.js';
import { normalizeCatalogFilter, parseOfferSearch, tagValueKey } from '@price-comparison/catalog/purchase-attributes';
import { normalizeCatalogPlatform } from '@price-comparison/catalog/platform-groups';
import { MEMBERSHIP_GROUPS, TEAM_MEMBERSHIP_IDENTITIES, TEAM_MEMBERSHIP_KINDS, isTeamMembershipSearch, membershipSearchKinds, membershipSearchPattern, membershipGroupingVersion, googleMailSearch, isGoogleMail, type MembershipGroup } from '@price-comparison/catalog/membership-policy';

const membershipWords = new RegExp(membershipSearchPattern(), 'giu');
const membershipNegation = new RegExp(`(?:不(?:要|需要|想要?|接受|支持|提供|适合|能|是)?|没有|未明确|未说明|无需|禁止|非(?!轮转)|是否|可能|或许|不确定)\\s*(?:是|为)?\\s*(?:${membershipWords.source})|(?:${membershipWords.source})\\s*(?:状态)?\\s*(?:不(?:要|支持|提供|可用|确定|保证)|未说明|未知)`, 'iu');

export interface CatalogQueryInput {
  readonly sort?: string;
  readonly standardProductId?: unknown;
  readonly shopQuery?: unknown;
  readonly shopId?: unknown;
  readonly priceMin?: unknown;
  readonly quantity?: unknown;
  readonly checkoutKey?: unknown;
  readonly priceMax?: unknown;
  readonly currency?: unknown;
  readonly offerSort?: unknown;
  readonly detailKind?: unknown;
  readonly offerCondition?: unknown;
  readonly groupByName?: unknown;
  readonly sameNameAs?: unknown;
  readonly detailPage?: unknown;
  readonly detailPageSize?: unknown;
  readonly platform?: string;
  readonly q?: string;
  readonly search?: string;
  readonly searchMode?: unknown;
  readonly tags?: readonly CatalogTag[];
  readonly tag?: readonly CatalogTag[] | CatalogTag | string | readonly string[];
  readonly cursor?: string;
  readonly limit?: number;
  readonly newcomer?: unknown;
  readonly membershipKind?: unknown;
  readonly membershipKinds?: unknown;
}

export function checkoutQuantity(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^[1-9][0-9]{0,9}$/u.test(String(value)) || Number(value) > 2147483647) {
    throw new DomainValidationError('INVALID_QUANTITY', '结算数量须为正整数');
  }
  return Number(value);
}

export function normalizeCatalogQuery(input: CatalogQueryInput, identity?: PublicCatalogProduct['identity']): CatalogQuery {
  if ('warrantyDaysMin' in input) {
    throw new DomainValidationError('INVALID_FILTER', '质保天数筛选已移除，请使用订阅保障或使用保障标签');
  }
  const kinds = input.membershipKinds ?? input.membershipKind;
  const membershipKinds = kinds === undefined ? undefined : Array.isArray(kinds) ? kinds : [kinds];
  if ((input.membershipKinds !== undefined && input.membershipKind !== undefined)
    || input.membershipKind === null || input.membershipKinds === null
    || (input.membershipKinds !== undefined && !Array.isArray(input.membershipKinds))
    || (membershipKinds && (!membershipKinds.length || membershipKinds.length > MEMBERSHIP_GROUPS.length
      || membershipKinds.some(kind => !MEMBERSHIP_GROUPS.includes(kind))))) {
    throw new DomainValidationError('INVALID_MEMBERSHIP_KIND', `会员商品分组须为${MEMBERSHIP_GROUPS.join('、')}`);
  }
  if (input.newcomer !== undefined && ![true, false, 'true', 'false'].includes(input.newcomer as boolean | string)) {
    throw new DomainValidationError('INVALID_NEWCOMER_MODE', '新手模式参数无效');
  }
  if (input.sort !== undefined && !['default', 'price', 'updated'].includes(input.sort)) {
    throw new DomainValidationError('INVALID_SORT', '排序方式无效');
  }
  const standardProductId = input.standardProductId;
  if (standardProductId !== undefined && (typeof standardProductId !== 'string' || !/^[1-9][0-9]{0,18}$/u.test(standardProductId) || BigInt(standardProductId) >= 2n ** 63n)) {
    throw new DomainValidationError('INVALID_STANDARD_PRODUCT', '商品编号无效');
  }
  const shopId = input.shopId;
  if (shopId !== undefined && (typeof shopId !== 'string' || !/^[1-9][0-9]{0,18}$/u.test(shopId) || BigInt(shopId) >= 2n ** 63n)) {
    throw new DomainValidationError('INVALID_SHOP', '店铺编号无效');
  }
  if (input.shopQuery !== undefined && typeof input.shopQuery !== 'string') {
    throw new DomainValidationError('INVALID_SHOP_QUERY', '店铺搜索内容无效');
  }
  const shopQuery = input.shopQuery?.normalize('NFKC').trim();
  if (shopQuery && shopQuery.length > 100) throw new DomainValidationError('INVALID_SHOP_QUERY', '店铺搜索不能超过100个字符');
  const priceBound = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if ((typeof value !== 'string' && typeof value !== 'number') || !/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/u.test(String(value))) {
      throw new DomainValidationError('INVALID_PRICE_RANGE', '价格须为0至999999999999.99之间、最多两位小数的金额');
    }
    return Number(value).toFixed(2);
  };
  const quantity = checkoutQuantity(input.quantity);
  const checkoutKey = input.checkoutKey;
  if (checkoutKey !== undefined && (!standardProductId || !quantity || typeof checkoutKey !== 'string' || !/^[a-f0-9]{64}$/u.test(checkoutKey))) {
    throw new DomainValidationError('INVALID_FILTER', '报价条件无效，请重新选择');
  }
  const priceMin = priceBound(input.priceMin);
  const priceMax = priceBound(input.priceMax);
  if (priceMin !== undefined && priceMax !== undefined && Number(priceMin) > Number(priceMax)) {
    throw new DomainValidationError('INVALID_PRICE_RANGE', '最低价格不能高于最高价格');
  }
  const currency = input.currency ?? (priceMin !== undefined || priceMax !== undefined ? 'CNY' : undefined);
  if (input.currency === null || (currency !== undefined && (typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency)))) {
    throw new DomainValidationError('INVALID_CURRENCY', '币种须为三位大写字母');
  }
  const offerSort = input.offerSort;
  if (offerSort !== undefined && offerSort !== 'price' && offerSort !== 'priceDesc' && offerSort !== 'updated' && offerSort !== 'sales') {
    throw new DomainValidationError('INVALID_OFFER_SORT', '报价排序方式无效');
  }
  const hasDetail = input.detailKind !== undefined || input.detailPage !== undefined || input.detailPageSize !== undefined;
  const detailInteger = (value: unknown, fallback: number): number => value === undefined ? fallback
    : typeof value === 'number' ? value : typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value) ? Number(value) : Number.NaN;
  const detailPage = detailInteger(input.detailPage, 0);
  const detailPageSize = detailInteger(input.detailPageSize, 4);
  const { sameNameAs } = input;
  const groupByName = input.groupByName === true || input.groupByName === 'true';
  if ((input.groupByName !== undefined && (!groupByName || input.detailKind !== 'offers'))
    || (sameNameAs !== undefined && (groupByName || input.detailKind !== 'offers' || typeof sameNameAs !== 'string'
      || !/^[1-9][0-9]{0,18}$/u.test(sameNameAs) || BigInt(sameNameAs) >= 2n ** 63n))) {
    throw new DomainValidationError('INVALID_DETAIL_QUERY', '同名报价参数无效');
  }
  if (hasDetail && (!standardProductId || (input.detailKind !== 'offers' && input.detailKind !== 'shops')
    || !Number.isSafeInteger(detailPage) || detailPage < 0 || !Number.isSafeInteger(detailPageSize) || detailPageSize < 1 || detailPageSize > 50
    || !Number.isSafeInteger(detailPage * detailPageSize))) {
    throw new DomainValidationError('INVALID_DETAIL_QUERY', '详情分页需要有效商品、详情类型和分页参数');
  }
  const search = String(input.search ?? input.q ?? '').normalize('NFKC').trim();
  if (search.length > 500) throw new DomainValidationError('INVALID_SEARCH', '搜索内容不能超过500个字符');
  if (input.searchMode !== undefined && input.searchMode !== 'literal') {
    throw new DomainValidationError('INVALID_SEARCH_MODE', '搜索模式无效');
  }
  const negatedMembership = membershipNegation.test(search);
  const mail = input.searchMode === 'literal' ? undefined : googleMailSearch(search, identity);
  const parsed = input.searchMode === 'literal' || negatedMembership
    ? { text: search, tags: [], clients: [] } : parseOfferSearch(search);
  const tagsInput = input.tags ?? input.tag;
  const supplied = Array.isArray(tagsInput) ? tagsInput : tagsInput ? [tagsInput] : [];
  if (supplied.length > 50) throw new DomainValidationError('INVALID_FILTER', '筛选条件不能超过50项');
  const explicit = supplied.flatMap((raw) => {
    let tag: unknown = raw;
    if (typeof tag === 'string') {
      try { tag = JSON.parse(tag); } catch { throw new DomainValidationError('INVALID_FILTER', '筛选条件格式无效'); }
    }
    if (!tag || typeof tag !== 'object' || !('name' in tag) || !('value' in tag)
      || typeof tag.name !== 'string' || tag.name.length > 80
      || tag.value === undefined || JSON.stringify(tag.value).length > 500) {
      throw new DomainValidationError('INVALID_FILTER', '筛选条件必须包含有效属性和值');
    }
    const normalized = normalizeCatalogFilter({ name: tag.name.trim(), value: tag.value as CatalogTag['value'] });
    if (!normalized.length) {
      throw new DomainValidationError('INVALID_FILTER', '筛选条件包含已移除的属性或无效值');
    }
    return normalized;
  });
  const explicitNames = new Set(explicit.map(tag => tag.name));
  const teamSearch = isTeamMembershipSearch(parsed.text, identity)
    && (!input.platform || TEAM_MEMBERSHIP_IDENTITIES.some(item => item.family === normalizeCatalogPlatform(input.platform!)));
  const membershipTerms = input.searchMode === 'literal' || negatedMembership
    ? [] : [...new Set(search.toLowerCase().match(membershipWords) ?? [])].filter(term =>
      membershipSearchKinds(term).some(kind => (TEAM_MEMBERSHIP_KINDS as readonly string[]).includes(kind)) === teamSearch);
  const inferredKinds = [...new Set(membershipTerms.flatMap(membershipSearchKinds))].sort();
  const tags = [...parsed.tags.filter(tag => !explicitNames.has(tag.name)), ...explicit]
    .map(({ name, value }) => ({ name, value }))
    .sort((a, b) => a.name.localeCompare(b.name) || (typeof a.value === 'number' && typeof b.value === 'number'
      ? a.value - b.value : tagValueKey(a.value).localeCompare(tagValueKey(b.value))));
  const uniqueTags = tags.filter((tag, index) => index === tags.findIndex((candidate) =>
    candidate.name === tag.name && tagValueKey(candidate.value) === tagValueKey(tag.value)));
  const limit = Number.isSafeInteger(input.limit) ? Number(input.limit) : 20;
  return {
    ...(input.sort && input.sort !== 'default' ? { sort: input.sort as CatalogSort } : {}),
    ...(standardProductId ? { standardProductId } : {}),
    ...(shopQuery ? { shopQuery } : {}),
    ...(shopId ? { shopId } : {}),
    ...(priceMin !== undefined ? { priceMin } : {}),
    ...(quantity !== undefined ? { quantity } : {}),
    ...(checkoutKey ? { checkoutKey } : {}),
    ...(priceMax !== undefined ? { priceMax } : {}),
    ...(currency ? { currency } : {}),
    ...(offerSort && offerSort !== 'price' ? { offerSort } : {}),
    ...(hasDetail ? { detailKind: input.detailKind as 'offers' | 'shops', detailPage, detailPageSize } : {}),
    ...(groupByName ? { groupByName } : {}),
    ...(sameNameAs ? { sameNameAs } : {}),
    ...(input.platform?.trim() ? { platform: normalizeCatalogPlatform(input.platform) } : {}),
    ...((mail?.text ?? parsed.text) ? { search: mail?.text ?? parsed.text } : {}),
    ...(parsed.clients.length ? { clients: parsed.clients } : {}),
    ...(parsed.text && standardProductId && input.searchMode === 'literal' ? { searchOffers: true } : {}),
    tags: uniqueTags,
    ...(input.newcomer === true || input.newcomer === 'true' ? { newcomer: true } : {}),
    ...(membershipKinds ? { membershipKinds: [...new Set(membershipKinds)].sort() as MembershipGroup[] } : mail ? { membershipKinds: mail.kinds } : {}),
    ...(inferredKinds.length ? { membershipSearch: { kinds: inferredKinds, terms: membershipTerms } } : {}),
    ...(input.cursor?.trim() ? { cursor: input.cursor.trim() } : {}),
    limit: Math.min(Math.max(limit, 1), 100),
  };
}

@Injectable()
export class CatalogService {
  pageSource?: (query: CatalogQuery & { readonly offerCondition?: string }) => Promise<CatalogPage | undefined>;
  facetSource?: (query: CatalogFacetsQuery) => Promise<CatalogFacets | undefined>;

  constructor(
    @Inject(CatalogRepository) private readonly repository: CatalogRepository,
    @Inject(CACHE) private readonly cache: Cache,
  ) {}

  getProducts() { return this.repository.publicProducts(); }

  resolvePublicProductIdentity(identity: PublicProductIdentity): Promise<PublicCatalogProduct | null> {
    if (!identity || ![identity.platform, identity.product, identity.tier]
      .every(value => typeof value === 'string' && value.length > 0 && value.length <= 250)) return Promise.resolve(null);
    return this.repository.resolvePublicProductIdentity(identity);
  }

  resolvePublicProductIdentities(identity: PublicProductIdentity): Promise<PublicCatalogProduct[]> {
    if (!identity || ![identity.platform, identity.product, identity.tier]
      .every(value => typeof value === 'string' && value.length > 0 && value.length <= 250)) return Promise.resolve([]);
    return this.repository.resolvePublicProductIdentities(identity);
  }

  getCoverage() {
    return this.readCached('catalog:coverage:v2', () => this.repository.coverage());
  }

  getProduct(id: string) {
    if (!/^[1-9][0-9]{0,18}$/u.test(id) || BigInt(id) >= 2n ** 63n) return Promise.resolve(null);
    return this.repository.publicProduct(id);
  }

  async getPriceHistory(id: string, productId?: unknown, currency?: unknown,
    scope: Pick<CatalogQueryInput, 'membershipKind' | 'membershipKinds' | 'newcomer' | 'quantity' | 'checkoutKey' | 'tag' | 'shopId' | 'priceMin' | 'priceMax' | 'q'> = {}) {
    const query = normalizeCatalogQuery({ standardProductId: id, currency, quantity: scope.quantity, checkoutKey: scope.checkoutKey, tag: scope.tag,
      shopId: scope.shopId, priceMin: scope.priceMin, priceMax: scope.priceMax, q: scope.q, searchMode: 'literal',
      membershipKind: scope.membershipKind, membershipKinds: scope.membershipKinds, newcomer: scope.newcomer });
    const source = normalizeCatalogQuery({ standardProductId: productId });
    const product = await this.repository.publicProduct(id);
    if (!product || product.mergedIntoId) return null;
    return this.repository.priceHistory(id, source.standardProductId, query.currency ?? 'CNY', {
      ...(query.shopId ? { shopId: query.shopId } : {}),
      ...(query.search ? { search: query.search } : {}),
      ...(query.priceMin ? { priceMin: query.priceMin } : {}),
      ...(query.priceMax ? { priceMax: query.priceMax } : {}),
      ...(isGoogleMail(product.identity) ? { googleMail: true } : {}),
      ...(query.tags.length ? { tags: query.tags } : {}),
      ...(query.quantity ? { quantity: query.quantity } : {}),
      ...(query.checkoutKey ? { checkoutKey: query.checkoutKey } : {}),
      ...(query.membershipKinds ? { membershipKinds: query.membershipKinds } : {}),
      ...(query.newcomer ? { newcomer: true } : {}),
    });
  }

  async getFacets(input: Pick<CatalogQueryInput, 'platform' | 'q' | 'search' | 'searchMode' | 'tags' | 'tag' | 'newcomer' | 'quantity' | 'checkoutKey'
    | 'standardProductId' | 'shopQuery' | 'shopId' | 'priceMin' | 'priceMax' | 'currency' | 'offerSort' | 'membershipKind' | 'membershipKinds'>): Promise<CatalogFacets> {
    const { limit: _limit, offerSort: _offerSort, ...query } = await this.normalizeScopedQuery(input);
    const facets = await this.facetSource?.(query);
    if (facets) return facets;
    return this.readCached(`catalog:facets:v7:${membershipGroupingVersion()}:${JSON.stringify(query)}`, () => this.repository.facets(query));
  }

  async getCatalog(input: CatalogQueryInput): Promise<CatalogPage> {
    const query = await this.normalizeScopedQuery(input);
    const { offerCondition } = input;
    if (offerCondition !== undefined && (!query.detailKind || query.cursor || typeof offerCondition !== 'string' || !/^[a-z0-9_.-]{1,96}$/u.test(offerCondition))) {
      throw new DomainValidationError('INVALID_FILTER', '报价条件无效');
    }
    const page = await this.pageSource?.(offerCondition ? { ...query, offerCondition } : query);
    if (page) return page;
    if (offerCondition) throw new DomainValidationError('INVALID_FILTER', '不支持该报价条件');
    return this.readCached(`catalog:page:v9:${membershipGroupingVersion()}:${JSON.stringify(query)}`, () => this.repository.search(query));
  }

  getReferenceOffers(input: Pick<CatalogQueryInput, 'standardProductId' | 'currency' | 'priceMax' | 'quantity' | 'tags' | 'newcomer' | 'membershipKinds'>) {
    const query = normalizeCatalogQuery(input);
    if (!query.standardProductId) throw new DomainValidationError('INVALID_STANDARD_PRODUCT', '商品编号无效');
    return this.repository.referenceOffers(query);
  }

  private async normalizeScopedQuery(input: CatalogQueryInput): Promise<CatalogQuery> {
    const query = normalizeCatalogQuery(input);
    if (!query.standardProductId || input.searchMode === 'literal' || !query.search
      || (!query.search.match(membershipWords) && !/^(企业|人机|需申诉|仅收码|收件服务|个人)$/u.test(query.search))) return query;
    const product = await this.repository.publicProduct(query.standardProductId);
    return product?.identity ? normalizeCatalogQuery(input, product.identity) : query;
  }

  private readCached<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 5_000;
    return this.cache.wrap(key, loader, () => deadline - Date.now());
  }
}

export type { CatalogQuery, CatalogPage } from './catalog.repository.js';
