import { validateShoppingNeeds, type ShoppingNeeds } from '@price-comparison/catalog/assistant-contract';
import { catalogNameMatch } from '@price-comparison/catalog/catalog-search';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CATALOG_PLATFORMS, groupCatalogPlatforms, normalizeCatalogPlatform } from '@price-comparison/catalog/platform-groups';
import { purchaseTagLabel, tagValueKey, type TagValue } from '@price-comparison/catalog/purchase-attributes';
import { isCanonicalProductTag, PRODUCT_TAG_RULES } from '@price-comparison/catalog/product-tag-policy';
import { PURCHASE_GUIDE_FIELDS } from '@price-comparison/catalog/purchase-guide-content';
import type { CatalogOffer, PublicCatalogProduct } from '../catalog/catalog.repository.js';
import { capabilitySupportsPurpose, type CapabilityEvidence } from './assistant-capabilities.js';
import { isAiMembership, isGoogleMail, isNewcomerMembership, membershipKindLabel } from '@price-comparison/catalog/membership-policy';

export interface AssistantCandidate {
  standardProduct: PublicCatalogProduct;
  offer: CatalogOffer;
  capabilityEvidence: CapabilityEvidence[];
}

function tag(candidate: AssistantCandidate, name: string): TagValue | undefined {
  const values = candidate.offer.tags.filter(tag => tag.name === name && isCanonicalProductTag(tag)).map(tag => tag.value);
  return values.length && values.every(value => isDeepStrictEqual(value, values[0])) ? values[0] : undefined;
}

function isMembershipProduct(product: PublicCatalogProduct): boolean {
  return product.identity ? isAiMembership(product.identity)
    : product.isAiMembership === true;
}

export function isBeginnerRecommendation(candidate: AssistantCandidate, needs: ShoppingNeeds): boolean {
  const product = candidate.standardProduct;
  return needs.newcomer !== false && !needs.membershipKinds?.length && isMembershipProduct(product)
    && isNewcomerMembership(candidate.offer.membershipKind);
}

function matchesMembership(candidate: AssistantCandidate, needs: ShoppingNeeds): boolean {
  const { standardProduct: product, offer } = candidate;
  if (needs.membershipKinds?.length) return (isMembershipProduct(product) || isGoogleMail(product.identity))
    && needs.membershipKinds.includes(offer.membershipKind ?? 'unclassified');
  return needs.newcomer === false || !isMembershipProduct(product) || isNewcomerMembership(offer.membershipKind);
}

function matchesPlatform(product: PublicCatalogProduct, requested: string): boolean {
  const platform = normalizeCatalogPlatform(requested);
  const isGroup = platform === 'other' || CATALOG_PLATFORMS.some(group => group.id === platform);
  return isGroup ? (product.platformGroup ?? groupCatalogPlatforms([product.platform])[0]) === platform
    : product.platform.trim().toLowerCase() === platform;
}

export function matchesRequestedProduct(product: PublicCatalogProduct, needs: ShoppingNeeds): boolean {
  if (needs.platform && !matchesPlatform(product, needs.platform)) return false;
  if (!needs.product) return true;
  // Only standard identities establish product matches, never merchant names or offer marketing.
  return [product.name, ...product.identityNames ?? []].some(name => catalogNameMatch(name, needs.product!) > 0);
}

function money(value: string | null): bigint | undefined {
  if (value === null || !/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/u.test(value)) return undefined;
  const [whole, decimal = ''] = value.split('.');
  return BigInt(whole!) * 100n + BigInt(decimal.padEnd(2, '0'));
}

const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const compareMoney = (a: bigint, b: bigint): number => a < b ? -1 : a > b ? 1 : 0;

function priceOrder(a: AssistantCandidate, b: AssistantCandidate): number {
  // Group incompatible payment scopes before comparing prices; never convert currencies or annual fees.
  const currency = compareText(a.offer.currency, b.offer.currency);
  const durationA = tag(a, 'duration');
  const durationB = tag(b, 'duration');
  const exactA = typeof durationA === 'number' ? durationA : undefined;
  const exactB = typeof durationB === 'number' ? durationB : undefined;
  return currency || (exactA === undefined ? exactB === undefined ? 0 : 1
    : exactB === undefined ? -1 : exactA - exactB)
    || (exactA !== undefined && exactA === exactB
      ? compareMoney(money(a.offer.price)!, money(b.offer.price)!) : 0);
}

function purchaseFacets(candidate: AssistantCandidate): Map<string, Set<string>> {
  const facets = new Map<string, Set<string>>();
  if (candidate.offer.spec.trim()) facets.set('商品规格与购买条件', new Set([
    candidate.offer.spec.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase(),
  ]));
  for (const tag of candidate.offer.tags) {
    const field = PURCHASE_GUIDE_FIELDS[tag.name];
    if (!field || !isCanonicalProductTag(tag) || field.rule.filterable === false) continue;
    const values = facets.get(field.collectionGroup) ?? new Set<string>();
    values.add(JSON.stringify([tag.name, typeof tag.value === 'string'
      ? tag.value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() : tagValueKey(tag.value)]));
    facets.set(field.collectionGroup, values);
  }
  return facets;
}

function facetDistance(a: Map<string, Set<string>>, b: Map<string, Set<string>>): number {
  let distance = 0;
  let total = 0;
  for (const group of new Set([...a.keys(), ...b.keys()])) {
    const weight = group === '商品规格与购买条件' ? 4 : 1;
    const left = a.get(group);
    const right = b.get(group);
    const union = new Set([...left ?? [], ...right ?? []]);
    const shared = [...left ?? []].filter(value => right?.has(value)).length;
    // Unknown conditions are distinct evidence, never evidence of unrestricted use.
    distance += weight * (!left || !right ? 0.5 : 1 - shared / union.size);
    total += weight;
  }
  return total ? distance / total : 0;
}

export function selectCandidates(candidates: AssistantCandidate[], needs: ShoppingNeeds, now: Date, limit = 3): AssistantCandidate[] {
  validateShoppingNeeds(needs);
  if (!Number.isFinite(now.getTime())) return [];
  const eligible = candidates.flatMap(candidate => {
    const { offer, standardProduct } = candidate;
    const price = money(offer.price);
    if (standardProduct.mergedIntoId || price === undefined
      || !/^[A-Z]{3}$/u.test(offer.currency)
      || offer.settlementQuantity !== 1 || (offer.merchantMinimum ?? 1) > 1
      || offer.priceStatus !== 'verified' || !offer.inStock || offer.stale || (offer.stockQuantity ?? 1) < 1
      || !(Date.parse(offer.capturedAt) <= now.getTime())
      || (offer.priceVerifiedAt != null && !(Date.parse(offer.priceVerifiedAt) <= now.getTime()))
      || [offer.priceExpiresAt, offer.inventoryExpiresAt].some(expiry => expiry != null && !(Date.parse(expiry) > now.getTime()))
      // Bulk labels carry no payable quantity; required packs must never masquerade as a single item.
      || offer.tags.some(tag => tag.name === 'bulk_purchase' && tag.value !== 'supported')
      || !matchesMembership(candidate, needs)
      || !matchesRequestedProduct(standardProduct, needs)
      || !needs.requiredTags.every(required => {
        const matches = (item: typeof required) => offer.tags.some(actual => isCanonicalProductTag(actual)
          && actual.name === item.name && isDeepStrictEqual(actual.value, item.value));
        if (required.name === 'supported_feature') return matches(required);
        return PRODUCT_TAG_RULES[required.name]!.multiple
          ? needs.requiredTags.filter(item => item.name === required.name).some(matches)
          : isDeepStrictEqual(tag(candidate, required.name), required.value);
      })) return [];
    if (needs.budget) {
      const budget = money(needs.budget.amount);
      if (budget === undefined || offer.currency !== needs.budget.currency || price > budget
        || (needs.budget.basis === 'month' && tag(candidate, 'duration') !== 30)) return [];
    }
    const capabilityEvidence = candidate.capabilityEvidence.filter(evidence =>
      Date.parse(evidence.checkedAt) <= now.getTime() && Date.parse(evidence.reviewAfter) > now.getTime()
      && (!needs.purpose || capabilitySupportsPurpose(evidence, needs.purpose, now)));
    if (needs.purpose && !needs.platform && !needs.product && capabilityEvidence.length === 0) return [];
    return [{ ...candidate, capabilityEvidence }];
  });
  eligible.sort((a, b) => {
    for (const preference of needs.preferences) {
      if (preference === 'lower_price') {
        // An explicit low-price preference concerns upfront spend, not a shorter term or a computed monthly rate.
        const order = compareText(a.offer.currency, b.offer.currency)
          || compareMoney(money(a.offer.price)!, money(b.offer.price)!);
        if (order) return order;
      }
    }
    return Number(isBeginnerRecommendation(b, needs)) - Number(isBeginnerRecommendation(a, needs))
      || priceOrder(a, b) || compareText(a.standardProduct.id, b.standardProduct.id)
      || compareText(a.offer.shopId, b.offer.shopId) || compareText(a.offer.productId, b.offer.productId);
  });
  const seen = new Set<string>();
  const unique = eligible.filter(candidate => {
    const key = JSON.stringify([candidate.offer.shopId, candidate.offer.productId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const facets = unique.map(purchaseFacets);
  const selected = new Set<number>();
  const nearest = unique.map(() => 1);
  if (unique.length && limit > 0) selected.add(0);
  // MMR: keep the best ranked offer, then balance rank with distance to the nearest selected offer.
  // Text equality here is lexical; the existing explanation call handles semantic paraphrases.
  let last = 0;
  while (selected.size < Math.min(limit, unique.length)) {
    let best = -1;
    let bestScore = -Infinity;
    for (const [index, candidate] of unique.entries()) {
      if (selected.has(index)) continue;
      nearest[index] = Math.min(nearest[index]!, candidate.standardProduct.id !== unique[last]!.standardProduct.id
        ? 1 : facetDistance(facets[index]!, facets[last]!));
      // Diversity only operates within the already filtered membership scope.
      const score = 2 * Number(isBeginnerRecommendation(candidate, needs)) + 0.2 / (index + 1) + 0.8 * nearest[index]!;
      if (score > bestScore) { best = index; bestScore = score; }
    }
    selected.add(best);
    last = best;
  }
  return unique.filter((_, index) => selected.has(index));
}

export function candidateEvidence(candidate: AssistantCandidate): Array<{ id: string; text: string }> {
  const { offer } = candidate;
  const scope = JSON.stringify([candidate.standardProduct.id, offer.shopId, offer.productId]);
  const fact = (key: string, text: string) => ({
    id: `candidate:${createHash('sha256').update(JSON.stringify([scope, key, text])).digest('hex').slice(0, 32)}`,
    text: text.length <= 240 && !/https?:\/\/|www\./iu.test(text) ? text
      : '该报价含较长条款或外部链接，请在商品详情核实完整内容。',
  });
  const tags = offer.tags.filter(isCanonicalProductTag).sort((a, b) => compareText(a.name, b.name)
    || compareText(tagValueKey(a.value), tagValueKey(b.value)));
  const facts = [
    fact('price', `采集参考价为 ${offer.price ?? '未知'} ${offer.currency}，结算数量为 ${offer.settlementQuantity} 件。`),
    fact('availability', `采集于 ${offer.capturedAt}；采集时库存：${offer.inStock ? '有货' : '无货'}；当前库存和交付时间未核实。`),
    ...(offer.spec.trim() ? [fact('spec', `商品规格与购买条件：${offer.spec}`)] : []),
    ...(isGoogleMail(candidate.standardProduct.identity) && offer.membershipKind ? [fact('membershipKind',
      `邮箱特性：${membershipKindLabel(offer.membershipKind)}。`)] : []),
    ...(isMembershipProduct(candidate.standardProduct) && offer.membershipKind ? [fact('membershipKind',
      `会员商品特性：${membershipKindLabel(offer.membershipKind, candidate.standardProduct.identity)}。`)] : []),
    ...tags.map(tag => {
      const label = PURCHASE_GUIDE_FIELDS[tag.name]?.label ?? tag.name;
      return fact(`tag:${tag.name}:${tagValueKey(tag.value)}`, `${label}：${purchaseTagLabel(tag)}`);
    }),
    fact('title', `商家标题原文：${offer.name}`),
    ...[...candidate.capabilityEvidence].sort((a, b) => compareText(a.id, b.id))
      .map(evidence => fact(`capability:${evidence.id}`, evidence.statement)),
  ];
  return [...new Map(facts.map(fact => [fact.id, fact])).values()];
}
