import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeShopObservation, readShopRating } from '../src/shops/shop-rating.js';
import * as rating from '../src/shops/shop-rating.js';

test('observations retain their score until inputs change, while future and mismatched evidence is rejected', () => {
  const source = { url: 'https://score.invalid', protocol: 'dujiaoka' };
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
const source = { url: 'https://sales.invalid', protocol: 'acg-faka' };

test('shop totals are capped at ten points and low-priced volume cannot fill the product budget', () => {
  const productSales = rating.summarizeProductSales('acg-faka', [
    { externalId: 'mail', price: '0.10', soldCount: 100000 },
  ]);
  const score = rating.scoreShopRating({ deposit: noDeposit, volume: 100000, productSales, listings: null });
  assert.ok(score < 10, String(score));
  const repeated = rating.summarizeProductSales('acg-faka', Array.from({ length: 200 }, (_, index) => ({
    externalId: `mail-${index}`, price: '0.10', soldCount: 100000,
  })));
  assert.equal(rating.scoreShopRating({ deposit: noDeposit, volume: 100000, productSales: repeated, listings: null }).toFixed(6),
    score.toFixed(6));
  const subscription = rating.summarizeProductSales('acg-faka', [
    { externalId: 'subscription', price: '100', soldCount: 100 },
  ]);
  assert.equal(rating.scoreShopRating({ deposit: noDeposit, volume: null, productSales: subscription, listings: null }).toFixed(2), '6.67');
});

test('shared source sales count once and an expensive sibling cannot inflate the value weight', () => {
  const cheap = { externalId: '42:cheap', price: '0.10', soldCount: 100000 };
  const expensive = { externalId: '42:expensive', price: '1000', soldCount: 100000 };
  const expected = rating.summarizeProductSales('acg-faka', [cheap]);
  assert.deepEqual(rating.summarizeProductSales('acg-faka', [cheap, expensive, cheap]), expected);
  assert.deepEqual(rating.summarizeProductSales('acg-faka', [expensive, cheap]), expected);
  const conservative = rating.summarizeProductSales('acg-faka', [{ ...cheap, soldCount: 0 }, expensive]);
  assert.deepEqual(conservative, { total: 1, observed: 1, score: 0 });
});

test('missing and invalid observations remain in the denominator without inventing zero sales', () => {
  const known = { externalId: '1', price: '100', soldCount: 100 };
  const one = rating.summarizeProductSales('acg-faka', [known])!;
  const mixed = rating.summarizeProductSales('acg-faka', [known, { externalId: '2', price: '100' }])!;
  assert.equal(mixed.total, 2);
  assert.equal(mixed.observed, 1);
  assert.equal(mixed.score, one.score / 2);
  for (const soldCount of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(rating.summarizeProductSales('acg-faka', [{ ...known, soldCount }]),
      { total: 1, observed: 0, score: 0 });
  }
  for (const price of ['', 'garbage', '-1', 'Infinity', 'NaN']) {
    assert.deepEqual(rating.summarizeProductSales('acg-faka', [{ ...known, price }]),
      { total: 1, observed: 0, score: 0 });
  }
  assert.deepEqual(rating.summarizeProductSales('acg-faka', [{ ...known, soldCount: 0 }]),
    { total: 1, observed: 1, score: 0 });
  assert.deepEqual(rating.summarizeProductSales('acg-faka', [
    { ...known, externalId: '1:1' }, { externalId: '1:2', price: '0.10' },
  ]), { total: 1, observed: 0, score: 0 });
  assert.equal(rating.summarizeProductSales('acg-faka', []), null);
});

test('product evidence is source-bound, preserves prior facts on partial crawls and clears on complete empty crawls', () => {
  const productSales = rating.summarizeProductSales('acg-faka', [{ externalId: '1', price: '100', soldCount: 100 }])!;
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
