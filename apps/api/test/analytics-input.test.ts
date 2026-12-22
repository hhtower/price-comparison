import assert from 'node:assert/strict';
import test from 'node:test';
import { ASSISTANT_ACTIONS } from '../src/analytics/analytics-contract.js';
import { parseCollection, parseAnalyticsQuery, analyticsPeriod } from '../src/analytics/analytics-input.js';

export const collection = {
  visitId: '11111111-1111-4111-8111-111111111111', visitorId: '22222222-2222-4222-8222-222222222222', sessionId: '33333333-3333-4333-8333-333333333333',
  page: 'catalog', device: 'desktop', browser: 'chrome', source: 'direct', activeMs: 0, actions: [],
};
test('catalog search context requires a bounded safe term and an actual outcome', () => {
  const parse = (search: unknown, name = 'search') => parseCollection({ ...collection, actions: [{ id: collection.visitId, name, search }] });
  const search = { term: '反重力 2.0', empty: false };
  assert.deepEqual(parse(search).actions[0]?.search, search);
  for (const term of ['', '   ', 'x'.repeat(65), 'a@b.com', 'a.com', 'https://private.example', 'sk-testsecret', '138 0000 0000', '验证码 123456', 'a\nkey', '1.2.3.4']) {
    assert.throws(() => parse({ term, empty: true }));
  }
  for (const invalid of [null, { term: 'test' }, { ...search, empty: 0 }, { ...search, extra: 'raw' }]) assert.throws(() => parse(invalid));
  assert.throws(() => parse(search, 'filter'));
});
test('only explicit detail and outbound events can identify a catalog feature', () => {
  const parse = (name: string, feature: unknown, standardProductId?: string) => parseCollection({ ...collection,
    actions: [{ id: collection.visitId, name, standardProductId, feature }] });
  for (const name of ['product_detail', 'outbound']) {
    assert.equal(parse(name, 'top_up_half_price', '1').actions[0]?.feature, 'top_up_half_price');
    assert.throws(() => parse(name, 'account'));
    for (const invalid of ['unclassified', 'unknown', 'https://example.com', [], null]) assert.throws(() => parse(name, invalid, '1'));
  }
  for (const name of ['product_view', 'assistant_outbound', 'filter']) assert.throws(() => parse(name, 'account', '1'));
});
test('standard product events accept canonical int64 IDs without unrelated metadata', () => {
  for (const name of ['product_view', 'product_detail', 'outbound', 'assistant_quote_detail', 'assistant_outbound']) {
    for (const standardProductId of ['1', '9007199254740993', '9223372036854775807']) {
      const input = { ...collection, actions: [{ id: collection.visitId, name, standardProductId }] };
      assert.deepEqual(parseCollection(input), input);
    }
    for (const standardProductId of ['', '0', '-1', '01', '1.5', '1e2', '9223372036854775808', 1, null, {}, 'https://example.com']) {
      assert.throws(() => parseCollection({ ...collection, actions: [{ id: collection.visitId, name, standardProductId }] }));
    }
  }
  for (const name of ['search', 'filter', 'reference_open', 'assistant_ask']) {
    assert.throws(() => parseCollection({ ...collection, actions: [{ id: collection.visitId, name, standardProductId: '1' }] }));
  }
  assert.throws(() => parseCollection({ ...collection, actions: [{ id: collection.visitId, name: 'product_view' }] }));
  assert.throws(() => parseCollection({ ...collection, page: 'tools_ai', actions: [{ id: collection.visitId, name: 'product_view', standardProductId: '1' }] }));
  assert.deepEqual(parseCollection({ ...collection, actions: [{ id: collection.visitId, name: 'outbound' }] }).actions,
    [{ id: collection.visitId, name: 'outbound' }]);
});
test('accepts only bounded analytics fields and rejects credentials, URLs and invented metrics', () => {
  assert.deepEqual(parseCollection(collection), collection);
  for (const changes of [{ page: '/admin' }, { page: '/?token=secret' }, { visitorId: 'bad' }, { activeMs: -1 }, { activeMs: 86400001 }, { activeMs: 1.1 }, { browser: 'raw-user-agent' }, { source: 'https://secret.example' }, { apiKey: 'secret' }, { actions: [{ id: collection.visitId, name: 'ai_test' }] }, { actions: Array(21).fill({ id: collection.visitId, name: 'search' }) }]) {
    assert.throws(() => parseCollection({ ...collection, ...changes }));
  }
  assert.throws(() => parseCollection(null));
  assert.throws(() => parseCollection({ ...collection, actions: [{ id: collection.visitId, name: 'search', query: 'secret' }] }));
});
test('accepts only short channel codes without broadening collection metadata', () => {
  for (const channel of ['a', 'ad_1-x', 'a'.repeat(32)]) {
    assert.equal(parseCollection({ ...collection, channel }).channel, channel);
  }
  for (const channel of ['', null, 1, [], 'A', '-a', 'a b', 'a\n', 'a'.repeat(33), 'https://example.com']) {
    assert.throws(() => parseCollection({ ...collection, channel }));
  }
});
test('assistant actions accept only fixed categories on supported public pages', () => {
  for (const page of ['catalog', 'tools_ai', 'tools_ip', 'guide', 'assistant']) {
    for (const name of Object.keys(ASSISTANT_ACTIONS)) {
      const input = { ...collection, page, actions: [{ id: collection.visitId, name }] };
      assert.deepEqual(parseCollection(input), input);
      assert.throws(() => parseCollection({ ...input, actions: [{ ...input.actions[0], text: 'private question' }] }));
      assert.throws(() => parseCollection({ ...input, actions: [{ ...input.actions[0], reference: { appId: '6448311069' } }] }));
    }
  }
  assert.throws(() => parseCollection({ ...collection, page: 'admin', actions: [{ id: collection.visitId, name: 'assistant_open' }] }));
});

test('statistics ranges are bounded and Shanghai calendar boundaries include today', () => {
  assert.deepEqual(parseAnalyticsQuery({}), { days: 7, page: 1, limit: 20 });
  for (const traffic of ['normal', 'crawler', 'suspect', 'all']) assert.equal(parseAnalyticsQuery({ traffic }).traffic, traffic);
  for (const traffic of ['other', 'constructor', ['normal'], null]) assert.throws(() => parseAnalyticsQuery({ traffic }));
  assert.deepEqual(parseAnalyticsQuery({ days: '30', page: '2', limit: '10' }), { days: 30, page: 2, limit: 10 });
  for (const query of [{ days: '365' }, { days: '7x' }, { page: '0' }, { page: '1.5' }, { limit: '101' }, { visitorId: 'x' }]) assert.throws(() => parseAnalyticsQuery(query));
  assert.deepEqual(analyticsPeriod(7, new Date('2026-09-26T17:00:00.000Z')), { start: '2026-09-20T16:00:00.000Z', end: '2026-09-27T16:00:00.000Z', days: 7, timezone: 'Asia/Shanghai' });
});

test('reference actions accept only known products and bounded official SKU identities on every public page', () => {
  const app = { appId: '6448311069' };
  const plan = { ...app, planId: '["6744120541","subscription","P1M"]' };
  for (const page of ['catalog', 'tools_ai', 'tools_ip']) {
    for (const action of [
      { name: 'reference_open' },
      { name: 'reference_product', reference: app },
      { name: 'reference_plans_open', reference: app },
      { name: 'reference_plan_select', reference: plan },
      { name: 'reference_plan_select', reference: { ...app, planId: '["6757568473","purchase",null]' } },
    ]) {
      const value = { ...collection, page, actions: [{ id: collection.visitId, ...action }] };
      assert.deepEqual(parseCollection(value), value);
    }
  }
  for (const action of [
    { name: 'reference_product' },
    { name: 'reference_product', reference: { appId: 'unknown' } },
    { name: 'reference_open', reference: app },
    { name: 'search', reference: app },
    { name: 'reference_product', reference: plan },
    { name: 'reference_plan_select', reference: app },
    { name: 'reference_plan_select', reference: { ...plan, name: 'private text' } },
    ...['https://private.example', 'sk-secret', '["6744120541","app",null]', '["6744120541","purchase","P1M"]', '["6744120541","subscription","private text"]'].map(planId => ({ name: 'reference_plan_select', reference: { ...app, planId } })),
  ]) assert.throws(() => parseCollection({ ...collection, actions: [{ id: collection.visitId, ...action }] }));
});

test('website reference analytics accept only registered plan IDs for the selected provider', () => {
  const event = (appId: string, planId: string) => ({ ...collection,
    actions: [{ id: collection.visitId, name: 'reference_plan_select', reference: { appId, planId } }],
  });
  for (const [appId, planId] of [['cursor', 'premium'], ['cursor', 'plus'], ['kiro', 'pro'], ['kiro', 'pro_max']]) {
    const value = event(appId, JSON.stringify([planId, 'subscription', 'P1M']));
    assert.deepEqual(parseCollection(value), value);
  }
  for (const [appId, planId, period] of [
    ['6448311069', 'business-standard-month', 'P1M'],
    ['6448311069', 'business-premium-year', 'P1Y'],
    ['6473753684', 'team-premium-month', 'P1M'],
    ['6477489729', 'google-ai-ultra-5x-month', 'P1M'],
  ]) {
    const value = event(appId, JSON.stringify([planId, 'subscription', period]));
    assert.deepEqual(parseCollection(value), value);
  }
  for (const [appId, planId] of [
    ['kiro', '["premium","subscription","P1M"]'], ['cursor', '["pro_max","subscription","P1M"]'],
    ['kiro', '["pro","subscription","P1Y"]'], ['kiro', '["pro","purchase",null]'],
    ['kiro', '["6744120541","subscription","P1M"]'], ['6448311069', '["premium","subscription","P1M"]'],
    ['cursor', 'https://private.example/token'],
    ['6448311069', '["business-premium-year","subscription","P1M"]'],
    ['6473753684', '["business-standard-month","subscription","P1M"]'],
    ['chatgpt-business', '["business-standard-month","subscription","P1M"]'],
  ]) assert.throws(() => parseCollection(event(appId, planId)));
});
