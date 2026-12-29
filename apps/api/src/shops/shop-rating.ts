import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { jsonb, type JsonValue } from '../database/types.js';
import type { CrawlProduct } from '../platforms/index.js';
import { buildRatingManifest, sourceListingId } from '../platforms/source-evidence.js';

export const SHOP_RATING_POLICY_ID = 'shop-public-information-score-v3';
const DOMAINS = [['L1', 'L2', 'L3'], ['R1', 'R2', 'R3'], ['A1', 'A2']];
const QUESTIONS = DOMAINS.flat();
const GROUPS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'];
type Deposit = { amountMinor: number | null; currency: string | null; purpose: string | null };
type Answers = Record<string, boolean | null>;
type Listing = { unitId: string; answers: Answers | null; consistency: Answers | null };
export type ProductSalesSummary = { total: number; observed: number; score: number };
type SalesSamples = ([price: number, count: number] | null)[];
type SalesEvidence = SalesSamples | ProductSalesSummary;
export type RatingInput = { deposit: Deposit; volume: number | null; productSales: ProductSalesSummary | null; listings: Listing[] | null };
type Source = { url: string; protocol: string | null };
export type ShopObservation = { deposit: Deposit | null; volume: number | null; counterDefinition: string; observedAt: string };
type RatingState = {
  policyId: string; sourceUrl: string; sourceProtocol: string | null;
  shopObservedAt?: number;
  deposit: { value: Deposit; observedAt: number } | null;
  volume: { value: number; observedAt: number; definition: string; evidence: string } | null;
  productSales: { value: SalesEvidence; observedAt: number } | null;
};

const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function checkDeposit(value: unknown): asserts value is Deposit {
  assert(exact(value, ['amountMinor', 'currency', 'purpose']));
  assert(value.amountMinor === null || integer(value.amountMinor));
  assert(value.currency === null || typeof value.currency === 'string' && /^[A-Z]{3}$/.test(value.currency));
  assert(value.purpose === null || value.purpose === 'refund_applicable' || value.purpose === 'listing_only');
  assert(value.amountMinor === null || value.amountMinor === 0 || value.currency === null || value.currency === 'CNY');
}
function checkAnswers(value: unknown, keys: string[]): asserts value is Answers | null {
  assert(value === null || exact(value, keys) && Object.values(value).every(item => item === null || typeof item === 'boolean'));
}
function hill(value: number, half: number): number {
  if (value === 0) return 0;
  const z = Math.log(value) - Math.log(half);
  return z >= 0 ? 100 / (1 + Math.exp(-z)) : 100 * Math.exp(z) / (1 + Math.exp(z));
}

function checkProductSales(value: unknown): asserts value is ProductSalesSummary {
  assert(exact(value, ['total', 'observed', 'score']));
  assert(integer(value.total) && value.total > 0 && integer(value.observed) && value.observed <= value.total);
  assert(typeof value.score === 'number' && Number.isFinite(value.score) && value.score >= 0
    && value.score <= 100 * value.observed / value.total + 1e-9);
  assert(value.observed !== 0 || value.score === 0);
}

function checkSalesEvidence(value: unknown): asserts value is SalesEvidence {
  if (!Array.isArray(value)) return checkProductSales(value);
  assert(value.length > 0 && value.every(sample => sample === null || (Array.isArray(sample) && sample.length === 2
    && Number.isFinite(sample[0]) && sample[0] >= 0 && integer(sample[1]))));
}

type SalesProduct = Pick<CrawlProduct, 'externalId' | 'price' | 'soldCount'>;

export function captureProductSales(protocol: string, products: readonly SalesProduct[]): SalesSamples | null {
  const units = new Map<string, { price: number | null; count: number | null }>();
  for (const product of products) {
    const id = sourceListingId(protocol, product.externalId);
    assert(id.trim(), 'product sales require a source listing ID');
    const text = String(product.price).replace(/,/g, '').trim();
    const price = /^\d+(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text) : null;
    const count = integer(product.soldCount) ? product.soldCount : null;
    const old = units.get(id);
    units.set(id, old ? {
      price: old.price === null || price === null ? null : Math.min(old.price, price),
      count: old.count === null || count === null ? null : Math.min(old.count, count),
    } : { price, count });
  }
  if (!units.size) return null;
  return [...units].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([, unit]) => unit.price === null || unit.count === null ? null : [unit.price, unit.count]);
}

function salesSummary(samples: SalesEvidence): ProductSalesSummary {
  if (!Array.isArray(samples)) return samples;
  let observed = 0, score = 0;
  for (const sample of samples) {
    if (!sample) continue;
    const [price, count] = sample;
    observed++;
    score += hill(count, 100) * hill(price, 50) / 100;
  }
  return { total: samples.length, observed, score: score / samples.length };
}

export function summarizeProductSales(protocol: string, products: readonly SalesProduct[]): ProductSalesSummary | null {
  const samples = captureProductSales(protocol, products);
  return samples && salesSummary(samples);
}

export function scoreShopRating(input: RatingInput): number {
  assert(exact(input, ['deposit', 'volume', 'productSales', 'listings']));
  checkDeposit(input.deposit);
  assert(input.volume === null || integer(input.volume));
  if (input.productSales !== null) checkProductSales(input.productSales);
  assert(input.listings === null || Array.isArray(input.listings));
  const units = new Map<string, Listing>();
  for (const unit of input.listings ?? []) {
    assert(exact(unit, ['unitId', 'answers', 'consistency']));
    assert(typeof unit.unitId === 'string' && unit.unitId.trim().length > 0);
    checkAnswers(unit.answers, QUESTIONS);
    checkAnswers(unit.consistency, GROUPS);
    if (units.has(unit.unitId)) assert.deepEqual(unit, units.get(unit.unitId), 'conflicting repeated listing');
    else units.set(unit.unitId, unit);
  }
  const deposit = input.deposit;
  const p = deposit.amountMinor !== null && (deposit.currency === 'CNY' || deposit.amountMinor === 0)
    ? (deposit.purpose === 'refund_applicable' ? 1 : 0.75) * hill(deposit.amountMinor, 10000) : 0;
  const v = input.volume === null ? 0 : hill(input.volume, 1000);
  const listings = [...units].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, unit]) => unit);
  const i = !listings.length ? 0 : listings.reduce((sum, unit) => sum + DOMAINS.reduce((total, questions) =>
    total + 100 * questions.filter(key => unit.answers?.[key] === true).length / questions.length, 0) / 3, 0) / listings.length;
  const c = !listings.length ? 0 : 100 * listings.reduce((sum, unit) => sum
    + GROUPS.filter(key => unit.consistency?.[key] === false).length, 0) / (6 * listings.length);
  return p * 50 / 100 + v * 10 / 100 + (input.productSales?.score ?? 0) * 20 / 100 + i * 18 / 100 + c * 2 / 100;
}

function storedState(value: JsonValue | null, source: Source): RatingState | null {
  try {
    const keys = ['policyId', 'sourceUrl', 'sourceProtocol', 'deposit', 'volume', 'productSales'];
    assert(exact(value, keys) || exact(value, [...keys, 'shopObservedAt']));
    if (Object.hasOwn(value, 'shopObservedAt')) assert(integer(value.shopObservedAt));
    assert(value.policyId === SHOP_RATING_POLICY_ID && value.sourceUrl === source.url && value.sourceProtocol === source.protocol);
    if (value.deposit !== null) {
      assert(exact(value.deposit, ['value', 'observedAt']) && integer(value.deposit.observedAt));
      checkDeposit(value.deposit.value);
      assert(value.deposit.value.amountMinor !== null);
    }
    if (value.volume !== null) {
      assert(exact(value.volume, ['value', 'observedAt', 'definition', 'evidence']));
      assert(integer(value.volume.value) && integer(value.volume.observedAt));
      assert(typeof value.volume.definition === 'string' && value.volume.definition.trim());
      assert(value.volume.evidence === 'public_display_unverified');
    }
    if (value.productSales !== null) {
      assert(exact(value.productSales, ['value', 'observedAt']) && integer(value.productSales.observedAt));
      checkSalesEvidence(value.productSales.value);
    }
    return value as RatingState;
  } catch { return null; }
}

export function needsShopObservation(previous: JsonValue | null, source: Source, now: number, ttlMs: number): boolean {
  const observedAt = storedState(previous, source)?.shopObservedAt;
  return observedAt === undefined || observedAt > now || now - observedAt >= ttlMs;
}

export function mergeShopObservation(previous: JsonValue | null, source: Source, observation: ShopObservation | null, now: number,
  productSales?: SalesEvidence | null): RatingState {
  assert(integer(now), 'invalid observation time');
  const observedAt = observation ? Date.parse(observation.observedAt) : now;
  assert(integer(observedAt) && observedAt <= now, 'invalid observation time');
  if (observation) {
    assert(typeof observation.counterDefinition === 'string' && observation.counterDefinition.trim());
    assert(observation.volume === null || integer(observation.volume));
    if (observation.deposit !== null) checkDeposit(observation.deposit);
  }
  if (productSales != null) checkSalesEvidence(productSales);
  const old = storedState(previous, source);
  return {
    policyId: SHOP_RATING_POLICY_ID, sourceUrl: source.url, sourceProtocol: source.protocol,
    ...(observation ? { shopObservedAt: observedAt }
      : old?.shopObservedAt !== undefined ? { shopObservedAt: old.shopObservedAt } : {}),
    deposit: observation?.deposit?.amountMinor != null ? { value: observation.deposit, observedAt } : old?.deposit ?? null,
    volume: observation?.volume != null ? { value: observation.volume, observedAt,
      definition: observation.counterDefinition, evidence: 'public_display_unverified' } : old?.volume ?? null,
    productSales: productSales === undefined || (old?.productSales && old.productSales.observedAt <= now
      && isDeepStrictEqual(productSales, old.productSales.value)) ? old?.productSales ?? null
      : productSales === null ? null : { value: productSales, observedAt: now },
  };
}

export function prepareShopEvidence(shop: Source & { platform: string; shop_rating: JsonValue; rating_manifest: JsonValue },
  protocol: string, products: readonly CrawlProduct[], observation: ShopObservation | null, now: number) {
  const previous = shop.rating_manifest;
  const manifest = buildRatingManifest(shop, protocol, products, now);
  const sameManifest = previous === manifest || (manifest && previous && typeof previous === 'object' && !Array.isArray(previous)
    && typeof previous.observedAt === 'number' && Number.isSafeInteger(previous.observedAt)
    && previous.observedAt >= 0 && previous.observedAt <= now
    && isDeepStrictEqual(previous, { ...manifest, observedAt: previous.observedAt }));
  const facts = mergeShopObservation(shop.shop_rating, shop, observation, now, captureProductSales(protocol, products));
  const sameFacts = isDeepStrictEqual(shop.shop_rating, facts);
  if (sameManifest && sameFacts) return null;
  return {
    rating_manifest: sameManifest ? undefined : jsonb(manifest),
    shop_rating: sameFacts ? undefined : jsonb(facts),
  };
}

export type ShopRatingDetails = {
  reports?: { count: number; deception: number; points: number };
  deposit: { amountMinor: number | null; currency: string | null; contribution: string } | null;
  volume: { count: number; unit: 'people' | 'count'; contribution: string } | null;
  productSales?: { total: number; observed: number; contribution: string };
  text?: { total: number; reviewed: number; disclosureContribution: string; consistencyContribution: string };
};

export function readShopRating(value: JsonValue | null, source: Source, now: number,
  text?: { listings: Listing[]; reviewed: number } | null, reports?: ShopRatingDetails['reports'] | null): { score: string | null; nextExpiryAt: number | null; details: ShopRatingDetails | null } {
  const state = storedState(value, source);
  const observed = (field: { observedAt: number } | null | undefined) => field != null && field.observedAt <= now;
  const deposit = observed(state?.deposit) ? state!.deposit! : null;
  const volume = observed(state?.volume) ? state!.volume! : null;
  const productSales = observed(state?.productSales) ? salesSummary(state!.productSales!.value) : null;
  const currentText = text?.listings.length ? text : null;
  if (!deposit && !volume && !currentText && !productSales?.observed && !reports) return { score: null, nextExpiryAt: null, details: null };
  const input: RatingInput = {
    deposit: deposit?.value ?? { amountMinor: null, currency: null, purpose: null }, volume: volume?.value ?? null,
    productSales, listings: currentText?.listings ?? null,
  };
  const noDeposit = { amountMinor: null, currency: null, purpose: null };
  return { score: Math.max(0, scoreShopRating(input) - (reports?.points ?? 0)).toFixed(2), nextExpiryAt: null, details: {
    ...(reports ? { reports } : {}),
    deposit: deposit ? { amountMinor: deposit.value.amountMinor, currency: deposit.value.currency,
      contribution: scoreShopRating({ ...input, volume: null, productSales: null, listings: null }).toFixed(2) } : null,
    volume: volume ? { count: volume.value,
      unit: volume.definition.startsWith('merchant_sales_count_text_person_payment_display_unverified;') ? 'people' : 'count',
      contribution: scoreShopRating({ ...input, deposit: noDeposit, productSales: null, listings: null }).toFixed(2) } : null,
    ...(productSales ? { productSales: { total: productSales.total, observed: productSales.observed,
      contribution: scoreShopRating({ deposit: noDeposit, volume: null, productSales, listings: null }).toFixed(2) } } : {}),
    ...(currentText ? { text: { total: currentText.listings.length, reviewed: currentText.reviewed,
      disclosureContribution: scoreShopRating({ deposit: noDeposit, volume: null, productSales: null,
        listings: currentText.listings.map(unit => ({ ...unit, consistency: null })) }).toFixed(2),
      consistencyContribution: scoreShopRating({ deposit: noDeposit, volume: null, productSales: null,
        listings: currentText.listings.map(unit => ({ ...unit, answers: null })) }).toFixed(2) } } : {}),
  } };
}
