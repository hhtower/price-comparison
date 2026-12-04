import test from 'node:test';
import assert from 'node:assert/strict';
import platform from '../src/platforms/public-products-v1.js';
import { SettlementDeferredError } from '../src/platforms/settlement.js';

const shop = { url: 'https://next.example' };

function fixture(count = 3) {
  const details = Array.from({ length: count }, (_, index) => ({
    id: index + 1, slug: `item-${index + 1}`, title: `Item ${index + 1}`,
    purchase_type: 'guest', min_purchase_quantity: 1, max_purchase_quantity: 10,
    payment_channel_ids: [3], stock_status: 'in_stock',
    skus: [{ id: 1, is_active: true, price_amount: '10.00', stock_status: 'in_stock', spec_values: {} }],
  }));
  const products = details.map(item => ({
    externalId: `${item.id}:1`, name: item.title, price: '10.00', inStock: true,
    sourceData: { content: '', evidence: '' },
    url: `${shop.url}/products/${item.slug}`,
  }));
  const events = [], reports = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    events.push(path);
    if (path === '/api/v1/public/config') return Response.json({ status_code: 0, data: {
      app_version: 'v1.5.0', currency: 'CNY', payment_channels: [{
        id: 3, name: 'Alipay', provider_type: 'official', channel_type: 'alipay',
        min_amount: '0.00', max_amount: '0.00',
      }],
    } });
    if (path === '/api/v1/guest/orders/preview') {
      const { items } = JSON.parse(init.body);
      return Response.json({ status_code: 0, data: { currency: 'CNY', total_amount: '10.00', items } });
    }
    const detail = details.find(item => path === `/api/v1/public/products/${item.slug}`);
    assert.ok(detail, `unexpected request: ${path}`);
    return Response.json({ status_code: 0, data: detail });
  };
  const run = (network = fetchImpl, options = {}) => platform.settle(shop, products, network, {
    onSettlementResult: result => { reports.push(result); events.push(`${result.externalId}:${result.status}`); },
    ...options,
  });
  return { details, products, events, reports, fetchImpl, run };
}

test('Next finishes the first verified quote before preparing the next product', async () => {
  const f = fixture();
  await f.run();
  assert.deepEqual(f.products.map(product => product.settlement?.totalAmount), ['10.00', '10.00', '10.00']);
  assert.ok(f.events.indexOf('1:1:verified') < f.events.indexOf('/api/v1/public/products/item-2'));
});

test('Next member-only and channel-restricted products do not suppress other verified products', async () => {
  const f = fixture(4);
  f.details[1].purchase_type = 'member';
  f.details[2].payment_channel_ids = [99];
  await f.run();
  assert.deepEqual(f.products.map(product => product.settlement?.totalAmount), ['10.00', undefined, undefined, '10.00']);
  assert.deepEqual(f.reports, [
    { externalId: '1:1', status: 'verified', retryable: false },
    { externalId: '2:1', status: 'failed', reason: 'login_required', retryable: false },
    { externalId: '3:1', status: 'failed', reason: 'payment_channel_restricted', retryable: false },
    { externalId: '4:1', status: 'verified', retryable: false },
  ]);
});

test('Next finishes the admitted quote before yielding at its request budget', async () => {
  const f = fixture(20);
  let requests = 0;
  await f.run((url, init) => {
    requests++;
    return f.fetchImpl(url, init);
  }, { beforeSettlement: () => { if (requests >= 32) throw new SettlementDeferredError(); } });
  assert.equal(requests, 33, 'finish the detail/preview pair already admitted below the budget');
  assert.equal(f.products.filter(product => product.settlement).length, 16);
  assert.deepEqual(f.reports.slice(16), Array.from({ length: 4 }, (_, index) => ({
    externalId: `${index + 17}:1`, status: 'skipped', reason: 'deferred', retryable: false,
  })));
  assert.equal(f.events.includes('/api/v1/public/products/item-17'), false);
});

for (const phase of ['detail', 'preview']) test(`Next finishes an admitted product when the ${phase} consumes its slice`, async () => {
  const f = fixture();
  let interruptions = 0;
  await f.run((url, init = {}) => {
    const secondDetail = url.endsWith('/products/item-2');
    const secondPreview = url.endsWith('/orders/preview') && JSON.parse(init.body).items[0].product_id === 2;
    if (phase === 'detail' ? secondDetail : secondPreview) {
      interruptions++;
    }
    return f.fetchImpl(url, init);
  }, { beforeSettlement: () => { if (interruptions) throw new SettlementDeferredError(); } });
  assert.equal(f.products[0].settlement?.totalAmount, '10.00');
  assert.equal(interruptions, 1);
  assert.deepEqual(f.reports, [
    { externalId: '1:1', status: 'verified', retryable: false },
    { externalId: '2:1', status: 'verified', retryable: false },
    { externalId: '3:1', status: 'skipped', reason: 'deferred', retryable: false },
  ]);
  assert.equal(f.events.includes('/api/v1/public/products/item-3'), false);
});

for (const minimum of [3, -1]) test(`Next invalidates a changed live minimum ${minimum} before requesting a preview`, async () => {
  const f = fixture(1);
  f.details[0].min_purchase_quantity = minimum;
  await f.run();
  assert.equal(f.products[0].settlement, undefined);
  assert.equal(platform.purchaseQuantity(f.products[0]), 1);
  assert.equal(f.events.includes('/api/v1/guest/orders/preview'), false);
  assert.equal(f.reports[0].reason, 'invalid_quote');
});

test('Next only prepares selected uncached in-stock products within the batch limit', async () => {
  const f = fixture(6);
  f.products[0].inStock = false;
  const cached = { totalAmount: '10.00', quantity: 1 };
  f.products[2].settlement = cached;
  await f.run(f.fetchImpl, {
    settlementProductIds: new Set(['1:1', '3:1', '4:1', '5:1', '6:1']),
    needsSettlement: product => product.externalId !== '3:1',
    maxSettlementProducts: 1,
  });
  assert.equal(f.products[2].settlement, cached);
  assert.equal(f.products[3].settlement?.totalAmount, '10.00');
  assert.deepEqual(f.events.filter(event => event.startsWith('/')), [
    '/api/v1/public/config', '/api/v1/public/products/item-4', '/api/v1/guest/orders/preview',
  ]);
  assert.deepEqual(f.reports.map(result => result.reason), [
    'out_of_stock', 'not_selected', 'recently_verified', undefined, 'deferred', 'deferred',
  ]);
});

for (const [name, reason] of [['CrawlerBlockedError', 'blocked'], ['ProxyAuthenticationError', 'proxy_authentication']]) {
  test(`Next stops later preparations on ${name} and retains completed quotes`, async () => {
    const f = fixture();
    await f.run((url, init) => {
      if (url.endsWith('/products/item-2')) throw Object.assign(new Error('blocked'), { name });
      return f.fetchImpl(url, init);
    });
    assert.equal(f.products[0].settlement?.totalAmount, '10.00');
    assert.deepEqual(f.reports.slice(1), [2, 3].map(id => ({
      externalId: `${id}:1`, status: 'failed', reason, retryable: reason === 'blocked',
    })));
    assert.equal(f.events.includes('/api/v1/public/products/item-3'), false);
  });
}

test('Next propagates cancellation during lazy detail without preparing the tail', async () => {
  const f = fixture(), controller = new AbortController();
  await assert.rejects(f.run((url, init) => {
    if (url.endsWith('/products/item-2')) {
      assert.equal(init.signal, controller.signal);
      controller.abort();
      throw controller.signal.reason;
    }
    return f.fetchImpl(url, init);
  }, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.products[0].settlement?.totalAmount, '10.00');
  assert.equal(f.events.includes('/api/v1/public/products/item-3'), false);
});
