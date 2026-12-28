import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeShopObservation, readShopRating } from '../src/shops/shop-rating.js';
import * as rating from '../src/shops/shop-rating.js';

test('observations retain their score until inputs change, while future and mismatched evidence is rejected', () => {
  const source = { url: 'https://score.invalid', protocol: 'catalog-json-v1' };
  const state = mergeShopObservation(null, source, { deposit: null, volume: 1000,
    observedAt: new Date(1000).toISOString(), counterDefinition: 'count' }, 1000);
  const first = readShopRating(state, source, 1000);
  assert.equal(first.score, '5.00');
  assert.equal(first.nextExpiryAt, null);
  assert.deepEqual(readShopRating(state, source, 1000 + 30 * 86_400_000), first);
  assert.equal(readShopRating(state, source, 999).score, null);
  assert.equal(readShopRating(state, { ...source, url: 'https://changed.invalid' }, 1000).score, null);
});

const noDeposit = { amountMinor: null, currency: null, purpose: null };
const source = { url: 'https://sales.invalid', protocol: 'catalog-json-v1' };

test('successful shop observations, including empty metadata, are reused only within their TTL', () => {
  const observation = { deposit: null, volume: null, observedAt: new Date(1000).toISOString(), counterDefinition: 'count' };
  const state = mergeShopObservation(null, source, observation, 1100);
  assert.equal(state.shopObservedAt, 1000);
  assert.equal(rating.needsShopObservation(state, source, 1100, 1000), false);
  assert.equal(rating.needsShopObservation(state, source, 1999, 1000), false);
  assert.equal(rating.needsShopObservation(state, source, 2000, 1000), true);
  assert.equal(readShopRating(state, source, 1100).score, null);
  assert.equal(rating.needsShopObservation(null, source, 1100, 1000), true);
});

test('legacy rating facts survive reads and product updates without inventing a shop observation time', () => {
  const legacy = {
    policyId: rating.SHOP_RATING_POLICY_ID, sourceUrl: source.url, sourceProtocol: source.protocol,
    deposit: { value: { amountMinor: 10000, currency: 'CNY', purpose: null }, observedAt: 1000 },
    volume: { value: 1000, observedAt: 1000, definition: 'count', evidence: 'public_display_unverified' },
    productSales: { value: { total: 1, observed: 1, score: 10 }, observedAt: 1000 },
  };
  assert.equal(readShopRating(legacy, source, 1500).score, '25.75');
  const updated = mergeShopObservation(legacy, source, null, 1500, { total: 1, observed: 1, score: 20 });
  assert.deepEqual(updated.deposit, legacy.deposit);
  assert.deepEqual(updated.volume, legacy.volume);
  assert.equal(readShopRating(updated, source, 1500).score, '27.75');
  assert.equal(rating.needsShopObservation(legacy, source, 1500, 1000), true);
  assert.equal(rating.needsShopObservation(updated, source, 1500, 1000), true);
  const refreshed = mergeShopObservation(updated, source, {
    deposit: null, volume: null, observedAt: new Date(1500).toISOString(), counterDefinition: 'count',
  }, 1500);
  assert.deepEqual(refreshed.deposit, legacy.deposit);
  assert.deepEqual(refreshed.volume, legacy.volume);
  assert.equal(rating.needsShopObservation(refreshed, source, 1500, 1000), false);
});

test('failed or invalid observations do not renew metadata while product sales keep updating', () => {
  const observation = { deposit: null, volume: 1000, observedAt: new Date(1000).toISOString(), counterDefinition: 'count' };
  const state = mergeShopObservation(null, source, observation, 1000);
  const updated = mergeShopObservation(state, source, null, 2000, { total: 1, observed: 1, score: 20 });
  assert.equal(updated.shopObservedAt, 1000);
  assert.deepEqual(updated.productSales, { value: { total: 1, observed: 1, score: 20 }, observedAt: 2000 });
  assert.equal(rating.needsShopObservation(updated, source, 2000, 1000), true);
  for (const invalid of [{ ...observation, volume: -1 }, { ...observation, counterDefinition: '' },
    { ...observation, observedAt: 'invalid' }, { ...observation, observedAt: new Date(2001).toISOString() }]) {
    assert.throws(() => mergeShopObservation(updated, source, invalid, 2000));
  }
  assert.equal(updated.shopObservedAt, 1000);
});

test('changed sources, future timestamps and malformed strict states require fresh metadata', () => {
  const state = mergeShopObservation(null, source, {
    deposit: null, volume: 1000, observedAt: new Date(1000).toISOString(), counterDefinition: 'count',
  }, 1000);
  for (const changed of [{ ...source, url: 'https://changed.invalid' }, { ...source, protocol: 'market-a' }]) {
    assert.equal(rating.needsShopObservation(state, changed, 1500, 1000), true);
    const updated = mergeShopObservation(state, changed, null, 1500);
    assert.equal(updated.volume, null);
    assert.equal(rating.needsShopObservation(updated, changed, 1500, 1000), true);
  }
  assert.equal(rating.needsShopObservation(state, source, 999, 1000), true);
  for (const invalid of [
    { ...state, shopObservedAt: -1 }, { ...state, shopObservedAt: 1.5 }, { ...state, shopObservedAt: '1000' },
    { ...state, shopObservedAt: null }, { ...state, shopObservedAt: NaN }, { ...state, shopObservedAt: Infinity },
    { ...state, shopObservedAt: Number.MAX_SAFE_INTEGER + 1 }, { ...state, extra: true },
    { ...state, policyId: 'unknown' }, { ...state, volume: { ...state.volume!, value: -1 } },
  ]) {
    assert.equal(rating.needsShopObservation(invalid, source, 1500, 1000), true);
    assert.equal(readShopRating(invalid, source, 1500).score, null);
  }
});

test('shop totals are capped at ten points and low-priced volume cannot fill the product budget', () => {
  const productSales = rating.summarizeProductSales('catalog-json-v1', [
    { externalId: 'mail', price: '0.10', soldCount: 100000 },
  ]);
  const score = rating.scoreShopRating({ deposit: noDeposit, volume: 100000, productSales, listings: null });
  assert.ok(score < 10, String(score));
  const repeated = rating.summarizeProductSales('catalog-json-v1', Array.from({ length: 200 }, (_, index) => ({
    externalId: `mail-${index}`, price: '0.10', soldCount: 100000,
  })));
  assert.equal(rating.scoreShopRating({ deposit: noDeposit, volume: 100000, productSales: repeated, listings: null }).toFixed(6),
    score.toFixed(6));
  const subscription = rating.summarizeProductSales('catalog-json-v1', [
    { externalId: 'subscription', price: '100', soldCount: 100 },
  ]);
  assert.equal(rating.scoreShopRating({ deposit: noDeposit, volume: null, productSales: subscription, listings: null }).toFixed(2), '6.67');
});

test('missing and invalid observations remain in the denominator without inventing zero sales', () => {
  const known = { externalId: '1', price: '100', soldCount: 100 };
  const one = rating.summarizeProductSales('catalog-json-v1', [known])!;
  const mixed = rating.summarizeProductSales('catalog-json-v1', [known, { externalId: '2', price: '100' }])!;
  assert.equal(mixed.total, 2);
  assert.equal(mixed.observed, 1);
  assert.equal(mixed.score, one.score / 2);
  for (const soldCount of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(rating.summarizeProductSales('catalog-json-v1', [{ ...known, soldCount }]),
      { total: 1, observed: 0, score: 0 });
  }
  for (const price of ['', 'garbage', '-1', 'Infinity', 'NaN']) {
    assert.deepEqual(rating.summarizeProductSales('catalog-json-v1', [{ ...known, price }]),
      { total: 1, observed: 0, score: 0 });
  }
  assert.deepEqual(rating.summarizeProductSales('catalog-json-v1', [{ ...known, soldCount: 0 }]),
    { total: 1, observed: 1, score: 0 });
  assert.deepEqual(rating.summarizeProductSales('catalog-json-v1', [
    { ...known, externalId: '1:1' }, { externalId: '1:1', price: '0.10' },
  ]), { total: 1, observed: 0, score: 0 });
  assert.equal(rating.summarizeProductSales('catalog-json-v1', []), null);
});

test('product evidence is source-bound, preserves prior facts on partial crawls and clears on complete empty crawls', () => {
  const productSales = rating.summarizeProductSales('catalog-json-v1', [{ externalId: '1', price: '100', soldCount: 100 }])!;
  const state = mergeShopObservation(null, source, { deposit: { amountMinor: 10000, currency: 'CNY', purpose: null },
    volume: 1000, observedAt: new Date(1000).toISOString(), counterDefinition: 'count' }, 1000, productSales);
  const result = readShopRating(state, source, 1000);
  assert.equal(result.score, '30.42');
  assert.deepEqual(result.details?.productSales, { total: 1, observed: 1, contribution: '6.67' });
  assert.equal(result.details?.volume?.contribution, '5.00');
  assert.deepEqual(mergeShopObservation(state, source, null, 2000), state);
  const empty = mergeShopObservation(state, source, null, 2000, null);
  assert.equal(readShopRating(empty, source, 2000).score, '23.75');
  assert.equal(readShopRating(state, { ...source, url: 'https://other.invalid' }, 2000).score, null);
  assert.equal(readShopRating(state, source, 999).score, null);
});

test('deferred sales inputs preserve pricing, missing counters and legacy scores', () => {
  const products = [{ externalId: 'a', price: '100', soldCount: 100 }, { externalId: 'b', price: '20' }];
  const samples = rating.captureProductSales(source.protocol, products);
  assert.deepEqual(samples, [[100, 100], null]);
  const state = mergeShopObservation(null, source, null, 1000, samples);
  const legacy = mergeShopObservation(null, source, null, 1000, rating.summarizeProductSales(source.protocol, products));
  assert.deepEqual(readShopRating(state, source, 1000), readShopRating(legacy, source, 1000));
  assert.equal(readShopRating(state, source, 1000).score, '3.33');
  assert.deepEqual(mergeShopObservation(state, source, null, 2000, rating.captureProductSales(source.protocol, products.reverse())), state);
  for (const invalid of [[], [[1]], [[0, -1]], [['0', 1]], [[1, 2, 3]]]) {
    assert.equal(readShopRating({ ...state, productSales: { value: invalid, observedAt: 1000 } }, source, 1000).score, null);
  }
});

test('unknown product counters do not create a zero-rated shop and invalid aggregate evidence is rejected', () => {
  const unknown = mergeShopObservation(null, source, null, 1000, { total: 10, observed: 0, score: 0 });
  assert.equal(readShopRating(unknown, source, 1000).score, null);
  const zero = mergeShopObservation(null, source, null, 1000, { total: 10, observed: 1, score: 0 });
  assert.equal(readShopRating(zero, source, 1000).score, '0.00');
  for (const value of [{ total: 0, observed: 0, score: 0 }, { total: 1, observed: 2, score: 0 },
    { total: 10, observed: 1, score: 50 }, { total: 1, observed: 1, score: NaN }]) {
    assert.throws(() => mergeShopObservation(null, source, null, 1000, value));
  }
});
