import test from 'node:test';
import assert from 'node:assert/strict';
import platform from '../src/platforms/public-products-v1.js';
import { normalizeProductEvidence } from '../src/standardization/fingerprint.js';
import { withSettlementEstimates } from '../src/platforms/settlement-estimate.js';
import { buildRatingManifest, captureRatingText } from '../src/platforms/source-evidence.js';

const shop = { url: 'https://next.example' };
function fixture({ total = '111.00', rate = '2.95', fixed = '0.00', quantity = 1, version = 'v1.5.0', currency = 'CNY', channels, detail = {}, preview = {}, url = shop.url } = {}) {
  const fixtureShop = { url };
  const calls = [], reports = [];
  const product = { id: 1, slug: 'plus', title: { 'zh-CN': 'Plus' }, purchase_type: 'guest',
    min_purchase_quantity: quantity, max_purchase_quantity: 10, payment_channel_ids: [3], stock_status: 'in_stock',
    skus: [{ id: 2, is_active: true, price_amount: '111.00', stock_status: 'in_stock', spec_values: {} }], ...detail };
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    assert.equal(init.redirect, undefined);
    const path = new URL(url).pathname;
    if (path === '/api/v1/public/config') return Response.json({ status_code: 0, data: { app_version: version, currency, payment_channels: channels ?? [
      { id: 3, name: '支付宝', provider_type: 'official', channel_type: 'alipay', fee_policy: 'customer_surcharge', fee_rate: rate, fixed_fee: fixed, min_amount: '0.00', max_amount: '0.00' },
    ] } });
    if (path === '/api/v1/public/products/plus') return Response.json({ status_code: 0, data: product });
    if (path === '/api/v1/public/products') return Response.json({ status_code: 0, data: [product], pagination: { page: 1, page_size: 12, total: 1, total_page: 1 } });
    assert.equal(path, '/api/v1/guest/orders/preview');
    const body = JSON.parse(init.body);
    assert.equal(body.email, 'price-preview@example.invalid');
    assert.deepEqual(body.items, [{ product_id: 1, sku_id: 2, quantity }]);
    return Response.json({ status_code: 0, data: { currency, total_amount: total,
      items: [{ product_id: 1, sku_id: 2, quantity }], ...preview } });
  };
  const products = [{ externalId: '1:2', name: 'Plus', price: '111.00', url: `${fixtureShop.url}/products/plus`, inStock: true,
    sourceData: { content: '', evidence: '', ...(quantity > 1 ? { min_purchase_quantity: quantity } : {}) } }];
  return { products, calls, reports, fetchImpl, run: (options = {}) => platform.settle(fixtureShop, products, fetchImpl, { onSettlementResult: row => reports.push(row), ...options }) };
}

test('GPTHUB settlement accepts current item links and legacy product links', async () => {
  for (const prefix of ['/item/', '/products/']) {
    const f = fixture({ url: 'https://gpthub.ciyuanapi.ai' });
    f.products[0].url = `https://gpthub.ciyuanapi.ai${prefix}plus`;
    const [product] = await f.run();
    assert.equal(product.settlement?.totalAmount, '114.27');
    assert.ok(f.calls.some(call => call.url === 'https://gpthub.ciyuanapi.ai/api/v1/public/products/plus'));
  }
});

test('settlement rejects foreign origins, unsupported storefront paths and missing slugs', async () => {
  for (const [shopUrl, productUrl] of [
    ['https://gpthub.ciyuanapi.ai', 'https://other.example/item/plus'],
    ['https://gpthub.ciyuanapi.ai', 'https://gpthub.ciyuanapi.ai/item/'],
    ['https://gpthub.ciyuanapi.ai', 'https://gpthub.ciyuanapi.ai/item/plus/extra'],
    ['https://next.example', 'https://next.example/item/plus'],
    ['https://gpthub.ciyuanapi.ai.example.test', 'https://gpthub.ciyuanapi.ai.example.test/item/plus'],
  ]) {
    const f = fixture({ url: shopUrl });
    f.products[0].url = productUrl;
    assert.equal((await f.run())[0].settlement, undefined);
    assert.ok(f.calls.every(call => new URL(call.url).pathname === '/api/v1/public/config'));
  }
});

test('Next accepts a nonempty short list only as partial after every declared page', async () => {
  const f = fixture();
  let pages = [], partial = 0, stats;
  const network = async (input, init) => {
    const url = new URL(input), response = await f.fetchImpl(input, init);
    if (!url.searchParams.has('page')) return response;
    const page = Number(url.searchParams.get('page')), body = await response.json();
    pages.push(page);
    return Response.json({ ...body, data: page === 1 ? [] : body.data, pagination: { page, page_size: 12, total: 13, total_page: 2 } });
  };
  const result = await platform.crawl(null, shop, network, { settlementProductIds: new Set(), onPartialList: () => partial++, onListStats: value => { stats = value; } });
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual(result.map(row => row.externalId), ['1:2']);
  assert.equal(partial, 1);
  assert.equal(stats.flatTotal, 13);
  assert.equal(stats.unique, 1);
  assert.equal(stats.partial, true);
  await assert.rejects(platform.crawl(null, shop, network), /pagination|incomplete snapshot/);
});

test('Next never accepts an empty, overfull or impossible partial snapshot', async () => {
  for (const [total, pages, empty] of [[1, 1, true], [13, 1, false], [0, 0, false]]) {
    const f = fixture();
    await assert.rejects(platform.crawl(null, shop, async (input, init) => {
      const response = await f.fetchImpl(input, init);
      if (!new URL(input).search) return response;
      const body = await response.json();
      return Response.json({ ...body, data: empty ? [] : body.data, pagination: { page: 1, page_size: 12, total, total_page: pages } });
    }, { onPartialList: () => assert.fail('unexpected partial success') }), /pagination|incomplete snapshot/);
  }
});

test('Next binds all SKUs to raw localized parent title and complete bodies, preserving explicit emptiness', async () => {
  const { captureRatingText } = await import('../src/platforms/source-evidence.js');
  for (const content of [' <p>Full\n\nbody</p> ', '', undefined]) {
    const detail = { title: { 'zh-CN': '  Ｐａｒｅｎｔ · original  ' }, description: { 'zh-CN': ' Summary\n' },
      content: content === undefined ? undefined : { 'zh-CN': content },
      skus: [2, 3].map(id => ({ id, is_active: true, price_amount: '111.00', stock_status: 'in_stock', spec_values: { 'zh-CN': `sku${id}` } })) };
    const f = fixture({ detail });
    const rows = await platform.crawl(null, shop, f.fetchImpl, {
      maxSettlementProducts: 1, settlementProductIds: new Set(),
    });
    assert.equal(rows.length, 2);
    const expected = captureRatingText('1', detail.title['zh-CN'], detail.description['zh-CN'], content);
    assert.deepEqual(rows.map(row => row.ratingText), [expected, expected]);
    assert.ok(rows.every(row => row.name.includes(' · sku')));
    assert.ok(f.calls.every(call => !String(call.url).includes('/orders/preview')));
  }
});

test('Next retains public parents with only inactive SKUs in the complete rating denominator', async () => {
  const source = { ...shop, protocol: 'public-products-v1', platform: 'test' };
  const parents = [1, 2, 3].map(id => ({
    id, slug: `parent-${id}`, title: ` Parent ${id} `, description: '', ...(id === 3 ? {} : { content: ' Full body\n' }),
    skus: [1, 2].map(sku => ({ id: id * 10 + sku, is_active: id === 1, price_amount: '1.00',
      stock_status: 'in_stock', spec_values: {} })),
  }));
  const fetchImpl = async url => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/public/products') return Response.json({ status_code: 0, data: parents,
      pagination: { page: 1, page_size: 12, total: parents.length, total_page: 1 } });
    const parent = parents.find(item => path === `/api/v1/public/products/${item.slug}`);
    assert.ok(parent, `unexpected request: ${path}`);
    return Response.json({ status_code: 0, data: parent });
  };
  const rows = await withSettlementEstimates(platform).crawl(null, source, fetchImpl, { settlementProductIds: new Set() });
  assert.ok(Array.isArray(rows));
  assert.deepEqual(rows.map(row => row.externalId), ['1:11', '1:12']);
  assert.equal(JSON.parse(JSON.stringify(rows)).length, 2);
  assert.deepEqual(buildRatingManifest(source, platform.id, rows, 1).units, [
    ...parents.slice(0, 2).map(parent => ({ unitId: String(parent.id),
      hash: captureRatingText(parent.id, parent.title, parent.description, parent.content).hash })),
    { unitId: '3', hash: null },
  ]);
});

test('Next distinguishes no active SKUs from a complete empty source catalog', async () => {
  const source = { ...shop, protocol: platform.id, platform: 'test' };
  const f = fixture({ detail: { description: '', content: '', skus: [{ id: 2, is_active: false }] } });
  const rows = await platform.crawl(null, source, f.fetchImpl);
  assert.deepEqual(rows, []);
  assert.deepEqual(buildRatingManifest(source, platform.id, rows, 1).units,
    [{ unitId: '1', hash: captureRatingText(1, 'Plus', '', '').hash }]);
  const empty = await platform.crawl(null, source, async () => Response.json({ status_code: 0, data: [],
    pagination: { page: 1, page_size: 12, total: 0, total_page: 0 } }));
  assert.deepEqual(buildRatingManifest(source, platform.id, empty, 1).units, []);
});

test('Next reconstructs a payment from live preview plus explicit source fees', async () => {
  const f = fixture();
  const [product] = await f.run();
  assert.equal(product.price, '111.00');
  assert.equal(product.settlement.totalAmount, '114.27');
  assert.equal(product.settlement.price, '114.27');
  assert.equal(product.settlement.paymentMethod, '支付宝');
  assert.equal(f.reports[0].status, 'verified');
});

test('Next v1.4.7 supports audited native CNY fees and merchant-absorbed fees', async () => {
  for (const quantity of [1, 3]) {
    const surcharge = fixture({ version: 'v1.4.7', total: '10.00', rate: '2.95', fixed: '0.20', quantity });
    assert.equal((await surcharge.run())[0].settlement?.totalAmount, '10.50');
    assert.equal(surcharge.products[0].settlement.quantity, quantity);
    const absorbed = fixture({ version: 'v1.4.7', quantity, channels: [
      { id: 3, name: 'Alipay', provider_type: 'official', channel_type: 'alipay', min_amount: '0.00', max_amount: '0.00' },
    ] });
    assert.equal((await absorbed.run())[0].settlement?.totalAmount, '111.00');
  }
});

for (const [options, reason] of [
  [{ version: 'v1.4.7-custom' }, 'unsupported_version'],
  [{ currency: 'USD' }, 'unsupported_currency'],
  [{ channels: [] }, 'no_payment_channel'],
  [{ detail: { purchase_type: 'member' } }, 'login_required'],
  [{ detail: { payment_channel_ids: [99] } }, 'payment_channel_restricted'],
  [{ channels: [{ id: 3, name: 'Alipay', provider_type: 'epay', channel_type: 'alipay',
    min_amount: '0', max_amount: '0' }] }, 'payment_channel_unsupported'],
  [{ rate: '-1' }, 'payment_fee_unknown'],
  [{ channels: [{ id: 3, name: 'Alipay', provider_type: 'official', channel_type: 'alipay',
    min_amount: '200', max_amount: '0' }] }, 'payment_amount_restricted'],
]) test(`Next reports ${reason} without retrying a business restriction`, async () => {
  const f = fixture(options);
  await f.run();
  assert.equal(f.products[0].settlement, undefined);
  assert.deepEqual(f.reports, [{ externalId: '1:2', status: 'failed', reason, retryable: false }]);
});

test('Next accepts only exact Epay configurations whose unpaid checkouts confirmed final CNY amounts', async () => {
  for (const [url, version, channel, total, expected] of [
    ['https://kkfaka.xyz', 'v1.5.0', { id: 4, name: '支付宝', provider_type: 'epay', channel_type: 'alipay', fee_policy: 'customer_surcharge', fee_rate: '5.00', fixed_fee: '0.00', min_amount: '0.00', max_amount: '0.00' }, '4.00', '4.20'],
  ]) {
    const options = { url, version, channels: [channel], total, detail: { payment_channel_ids: [channel.id] } };
    assert.equal((await fixture(options).run())[0].settlement?.totalAmount, expected, url);
    for (const changes of [{ id: 99 }, { channel_type: 'wechat' }, { fee_rate: '8.00' }, { fixed_fee: '1.00' }, { fee_policy: 'none' }]) {
      const changed = { ...channel, ...changes };
      const f = fixture({ ...options, channels: [changed], detail: { payment_channel_ids: [changed.id] } });
      assert.equal((await f.run())[0].settlement, undefined, `${url} ${JSON.stringify(changes)}`);
    }
    assert.equal((await fixture({ ...options, version: 'v1.4.9' }).run())[0].settlement, undefined);
    assert.equal((await fixture({ ...options, url: url.replace('https://', 'https://fake.') }).run())[0].settlement, undefined);
  }
});

const calibratedCheckouts = [
  ['https://youneed.fun', 'v1.5.4', 6, '5.00', '1.00', '1.05'],
  ['https://cccrad.uk', 'v1.5.1-custom', 3, '2.00', '29.99', '30.59'],
  ['https://sim.pst1.top', 'v1.6.1', 10, '1.50', '126.80', '128.70'],
  ['https://mikushop.party', 'v1.4.9', 2, '0.05', '9.90', '9.90'],
];

test('Next preserves independent native channels on supported versions at calibrated shops', async () => {
  for (const [url, version, calibratedId] of [
    ['https://kkfaka.xyz', 'v1.5.0', 4], ['https://mikushop.party', 'v1.4.9', 2],
  ]) {
    const native = { id: 99, name: 'Native Alipay', provider_type: 'official', channel_type: 'alipay',
      fee_policy: 'customer_surcharge', fee_rate: '1.00', fixed_fee: '0.00', min_amount: '0.00', max_amount: '0.00' };
    const f = fixture({ url, version, total: '10.00', channels: [native], detail: { payment_channel_ids: [99] } });
    assert.equal((await f.run())[0].settlement?.totalAmount, '10.10', url);
    assert.equal(f.reports[0].status, 'verified');
    for (const changedVersion of [version, 'v1.4.8']) {
      const changed = fixture({ url, version: changedVersion, channels: [{ ...native, id: calibratedId }],
        detail: { payment_channel_ids: [calibratedId] } });
      assert.equal((await changed.run())[0].settlement, undefined);
    }
  }
});

for (const [url, version, id, rate, total, expected] of calibratedCheckouts) {
  const channel = { id, name: 'Alipay', provider_type: 'epay', channel_type: 'alipay',
    fee_policy: 'customer_surcharge', fee_rate: rate, fixed_fee: '0.00', min_amount: '0.00', max_amount: '0.00' };
  const options = { url, version, total, channels: [channel], detail: { payment_channel_ids: [id] } };
  test(`Next calibrated checkout ${url} uses published fees and only a pure preview`, async () => {
    const f = fixture(options);
    assert.equal((await f.run())[0].settlement?.totalAmount, expected);
    assert.equal(f.reports[0].status, 'verified');
    const posts = f.calls.filter(call => call.init.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(new URL(posts[0].url).pathname, '/api/v1/guest/orders/preview');
    const { fees } = platform.readSettlementFees({ status_code: 0, data: {
      app_version: version, currency: 'CNY', payment_channels: [channel],
    } }, new URL('/api/v1/public/config', url));
    const base = BigInt(total.replace('.', ''));
    assert.equal(base + fees[0].cost(base), BigInt(expected.replace('.', '')));
  });

  test(`Next calibrated checkout ${url} rejects tuple, currency and crypto drift`, async () => {
    for (const changes of [
      { id: id + 100 }, { provider_type: 'official' }, { provider_type: 'huifu' }, { channel_type: 'wechat' },
      { fee_policy: undefined }, { fee_rate: undefined }, { fixed_fee: undefined },
      { fee_policy: 'none' }, { fee_rate: '6.00' }, { fee_rate: Number(rate) }, { fixed_fee: '0.01' },
      { currency: 'USD' }, { currency: 'CNY' }, { name: 'USDT-TRC20' }, { name: 'USDC_BEP20' },
    ]) {
      const changed = { ...channel, ...changes };
      const f = fixture({ ...options, channels: [changed], detail: { payment_channel_ids: [changed.id] } });
      assert.equal((await f.run())[0].settlement, undefined, JSON.stringify(changes));
      assert.equal(f.calls.some(call => call.init.method === 'POST'), false);
    }
    for (const changes of [
      { version: 'v1.5.0' }, { version: `${version}-changed` },
      { url: url.replace('https://', 'http://') }, { url: `${url}.example` }, { url: `${url}:8443` },
      { currency: 'USD' }, { preview: { currency: 'USD' } },
    ]) assert.equal((await fixture({ ...options, ...changes }).run())[0].settlement, undefined, JSON.stringify(changes));
  });

  test(`Next calibrated checkout ${url} retains product and preview fences`, async () => {
    for (const changes of [
      { detail: { purchase_type: 'member', payment_channel_ids: [id] } },
      { detail: { payment_channel_ids: [99] } },
      { detail: { payment_channel_ids: ['3'] } },
      { detail: { payment_channel_ids: [id], max_purchase_quantity: -1 } },
      { preview: { items: [{ product_id: 2, sku_id: 2, quantity: 1 }] } },
      { preview: { items: [{ product_id: 1, sku_id: 3, quantity: 1 }] } },
      { preview: { items: [{ product_id: 1, sku_id: 2, quantity: 2 }] } },
      { channels: [{ ...channel, min_amount: '200.00' }] },
      { channels: [{ ...channel, max_amount: '0.01' }] },
    ]) assert.equal((await fixture({ ...options, ...changes }).run())[0].settlement, undefined, JSON.stringify(changes));
    const stale = fixture(options);
    stale.products[0].sourceData.content = 'Changed terms';
    assert.equal((await stale.run())[0].settlement, undefined);
  });

  if (version !== 'v1.4.9') test(`Next calibrated checkout ${url} does not authorize sibling official channels`, async () => {
    const official = { ...channel, id: 99, provider_type: 'official', fee_rate: '0.00' };
    const f = fixture({ ...options, channels: [official, channel], detail: { payment_channel_ids: [] } });
    assert.equal((await f.run())[0].settlement?.totalAmount, expected);
    assert.equal((await fixture({ ...options, channels: [official, channel],
      detail: { payment_channel_ids: [99] } }).run())[0].settlement, undefined);
  });
}

test('Next retains the nonzero public rate when a small calibrated fee rounds to zero', async () => {
  const channel = { id: 2, name: 'Alipay', provider_type: 'epay', channel_type: 'alipay',
    fee_policy: 'customer_surcharge', fee_rate: '0.05', fixed_fee: '0.00', min_amount: '0.00', max_amount: '0.00' };
  for (const [total, expected] of [['9.99', '9.99'], ['10.00', '10.01'], ['100.00', '100.05']]) {
    const f = fixture({ url: 'https://mikushop.party', version: 'v1.4.9', total, channels: [channel],
      detail: { payment_channel_ids: [2] } });
    assert.equal((await f.run())[0].settlement?.totalAmount, expected);
  }
});

test('Next calibrated custom fee estimates reject incomplete published surcharges', () => {
  for (const missing of [['fee_policy'], ['fee_rate'], ['fixed_fee'], ['fee_policy', 'fee_rate', 'fixed_fee']]) {
    const channel = { id: 3, name: 'Alipay', provider_type: 'epay', channel_type: 'alipay',
      fee_policy: 'customer_surcharge', fee_rate: '2.00', fixed_fee: '0.00', min_amount: '0.00', max_amount: '0.00' };
    for (const field of missing) delete channel[field];
    const { fees } = platform.readSettlementFees({ status_code: 0, data: {
      app_version: 'v1.5.1-custom', currency: 'CNY', payment_channels: [channel],
    } }, new URL('https://cccrad.uk/api/v1/public/config'));
    assert.deepEqual(fees, [], missing.join(','));
  }
});

test('Next omitted fees on unaudited custom and legacy builds never establish all-price zero fees', async () => {
  for (const [url, version, provider, measured] of [
    ['https://xxxyan.cc', 'v1.5.4-custom-20261121', 'official', '6.00'],
    ['https://shop.huashengg.com', 'v1.0.0', 'epay', '0.08'],
  ]) {
    for (const total of [measured, '100.00']) {
      const channel = { id: 1, name: 'Alipay', provider_type: provider, channel_type: 'alipay',
        min_amount: '0.00', max_amount: '0.00' };
      const f = fixture({ url, version, total, channels: [channel], detail: { payment_channel_ids: [1] } });
      assert.equal((await f.run())[0].settlement, undefined);
      assert.equal(f.calls.some(call => call.init.method === 'POST'), false);
      assert.deepEqual(platform.readSettlementFees({ status_code: 0, data: {
        app_version: version, currency: 'CNY', payment_channels: [channel],
      } }, new URL('/api/v1/public/config', url)).fees, []);
    }
  }
});

test('Next estimates eligible shops at the shared default without historical rates or large-order waivers', async () => {
  for (const [host, listed, quantity, expected] of [
    ['morimm.com', '1.00', 1, '1.06'], ['morimm.com', '499.99', 1, '529.99'],
    ['morimm.com', '500.00', 1, '530.00'], ['morimm.com', '500.01', 1, '530.01'],
    ['morimm.com', '250.00', 2, '530.00'], ['morimm.com', '250.01', 2, '530.02'],
    ['blog.esfine.chat', '111.00', 1, '117.66'], ['tghaopifa.cc', '111.00', 1, '117.66'],
    ['ultra.makelove.cloud', '111.00', 1, '117.66'], ['kapay.shop', '111.00', 1, '117.66'],
    ['kapay.shop', '0.05', 3, '0.16'],
  ]) {
    const f = fixture({ url: `https://${host}`, quantity,
      version: host === 'ultra.makelove.cloud' ? 'v1.4.3-fastguard-defense-mailgw-gateway-20261017' : 'v1.5.0',
      detail: { purchase_type: 'member', fulfillment_type: 'manual', skus: [{ id: 2, is_active: true,
        price_amount: listed, stock_status: 'in_stock', spec_values: {} }] } });
    f.products[0].price = listed;
    const [product] = await f.run();
    assert.equal(product.settlement?.totalAmount, expected, `${host} ${listed} x ${quantity}`);
    assert.equal(product.settlement?.quantity, quantity);
    assert.equal(product.settlement?.kind, 'estimated');
    assert.equal(f.reports[0].status, 'estimated');
    assert.match(product.settlement?.paymentMethod ?? '', /预估/);
    assert.equal(f.calls.some(call => call.init.method === 'POST'), false);
  }
});

test('Next shop estimates retain origin, CNY, identity, quantity and stock fences', async () => {
  for (const options of [
    { url: 'https://fake.kapay.shop' }, { url: 'http://kapay.shop' },
    { currency: 'USD' }, { detail: { max_purchase_quantity: 0.5 } },
    { detail: { stock_status: 'out_of_stock' } }, { detail: { purchase_type: 'unknown' } },
  ]) {
    const f = fixture({ url: 'https://kapay.shop', detail: { purchase_type: 'member' }, ...options });
    assert.equal((await f.run())[0].settlement, undefined, JSON.stringify(options));
  }
  const f = fixture({ url: 'https://kapay.shop', detail: { purchase_type: 'member' } });
  f.products[0].price = '112.00';
  assert.equal((await f.run())[0].settlement, undefined);
  const small = fixture({ url: 'https://morimm.com', detail: { purchase_type: 'member',
    skus: [{ id: 2, is_active: true, price_amount: '0.99', stock_status: 'in_stock', spec_values: {} }] } });
  small.products[0].price = '0.99';
  assert.equal((await small.run())[0].settlement, undefined);
});

test('Next shop estimates work in full crawls and honor cache, selection, batches and aborts', async () => {
  const f = fixture({ url: 'https://kapay.shop', detail: { purchase_type: 'member' } });
  const [product] = await platform.crawl(null, { url: 'https://kapay.shop' }, f.fetchImpl);
  assert.equal(product.settlement?.totalAmount, '117.66');
  for (const options of [{ settlementProductIds: new Set() }, { needsSettlement: () => false }]) {
    const cached = fixture({ url: 'https://kapay.shop' });
    await cached.run(options);
    assert.equal(cached.calls.length, 0);
  }
  const limited = fixture({ url: 'https://kapay.shop' });
  limited.products.push({ ...limited.products[0], externalId: '1:3' });
  await limited.run({ maxSettlementProducts: 1 });
  assert.equal(limited.reports.find(row => row.externalId === '1:3').reason, 'deferred');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.run({ signal: controller.signal }), { name: 'AbortError' });
});

test('registered Next estimates filter live product channel restrictions before selecting public fees', async () => {
  const f = fixture({ url: 'https://morimm.com', detail: { purchase_type: 'member', payment_channel_ids: [2] }, channels: [
    { id: 1, name: '零费渠道', channel_type: 'alipay', fee_rate: '0' },
    { id: 2, name: '商品可用渠道', channel_type: 'alipay', fee_rate: '6' },
  ] });
  const [product] = await withSettlementEstimates(platform).crawl(null, { url: 'https://morimm.com' }, f.fetchImpl);
  assert.equal(product.settlement.totalAmount, '117.66');
  assert.match(product.settlement.paymentMethod, /商品可用渠道 6%/);
});

test('readable Next listings retain estimates when checkout requires login, captcha or fails', async () => {
  for (const failure of ['login', 'captcha', 'request']) {
    for (const [rate, expected] of [[null, '117.66'], ['0', '111.00'], ['6', '117.66']]) {
      const f = fixture({ rate, detail: failure === 'login' ? { purchase_type: 'member' } : {} });
      const [product] = await withSettlementEstimates(platform).crawl(null, shop, async (url, init) => {
        if (new URL(url).pathname === '/api/v1/guest/orders/preview') {
          if (failure === 'captcha') return new Response('Please complete CAPTCHA', { status: 403 });
          throw new Error('payment preview unavailable');
        }
        return f.fetchImpl(url, init);
      }, { onSettlementResult: row => f.reports.push(row) });
      assert.equal(product.inStock, true);
      assert.equal(product.price, '111.00');
      assert.equal(product.settlement.totalAmount, expected, `${failure}: ${rate}`);
      assert.equal(product.settlement.kind, 'estimated');
      assert.match(product.settlement.paymentMethod, /预估/);
      assert.equal(f.reports[0].status, 'failed');
      assert.equal(f.reports[0].reason, failure === 'login' ? 'login_required'
        : failure === 'captcha' ? 'blocked' : 'request_failed');
      assert.equal(f.reports[0].estimated, true);
    }
  }
});

test('registered Next estimates prefer public fees including explicit zero over the shared default', async () => {
  for (const [rate, expected] of [['0', '111.00'], ['2', '113.22']]) {
    const f = fixture({ url: 'https://kapay.shop', detail: { purchase_type: 'member' }, rate });
    const [product] = await withSettlementEstimates(platform).crawl(null, { url: 'https://kapay.shop' }, f.fetchImpl);
    assert.equal(product.settlement.totalAmount, expected);
    assert.equal(product.settlement.kind, 'estimated');
    assert.match(product.settlement.paymentMethod, /网页渠道/);
    assert.ok(f.calls.every(call => call.init.method !== 'POST'));
  }
});

test('Next estimates exclude crypto channels disguised as Alipay before choosing the cheapest fee', async () => {
  const f = fixture({ url: 'https://tghaopifa.cc', version: 'v1.5.4',
    detail: { payment_channel_ids: [1, 3, 6] }, channels: [
      { id: 3, name: 'Wechat', provider_type: 'epay', channel_type: 'wechat', fee_rate: '6.00' },
      { id: 1, name: 'Alipay', provider_type: 'epay', channel_type: 'alipay', fee_rate: '4.00' },
      { id: 6, name: 'USDT-TRC20', provider_type: 'epay', channel_type: 'alipay', fee_rate: '0.00' },
    ].map(channel => ({ ...channel, fee_policy: 'customer_surcharge', fixed_fee: '0.00',
      min_amount: '0.00', max_amount: '0.00' })) });
  const [product] = await withSettlementEstimates(platform).crawl(null, { url: 'https://tghaopifa.cc' }, f.fetchImpl);
  assert.equal(product.settlement.totalAmount, '115.44');
  assert.equal(product.settlement.kind, 'estimated');
  assert.match(product.settlement.paymentMethod, /Alipay 4%/);
});

test('Next rejects explicit non-CNY and crypto-labelled native channels without a preview', async () => {
  for (const changes of [{ currency: 'USD' }, { name: 'USDT-TRC20' }, { name: 'USDC_BEP20' }]) {
    const f = fixture({ channels: [{ id: 3, name: 'Alipay', provider_type: 'official', channel_type: 'alipay',
      fee_policy: 'customer_surcharge', fee_rate: '0.00', fixed_fee: '0.00',
      min_amount: '0.00', max_amount: '0.00', ...changes }] });
    await f.run();
    assert.equal(f.products[0].settlement, undefined);
    assert.equal(f.reports[0].reason, 'payment_channel_unsupported');
    assert.equal(f.calls.some(call => call.init.method === 'POST'), false);
  }
});

test('Next reports empty public channels and member-only products before an unknown build', async () => {
  for (const [options, reason] of [
    [{ version: 'v1.5.4-maimen.custom', channels: [] }, 'no_payment_channel'],
    [{ version: 'production', detail: { purchase_type: 'member' } }, 'login_required'],
  ]) {
    const f = fixture(options);
    await f.run();
    assert.equal(f.products[0].settlement, undefined);
    assert.deepEqual(f.reports, [{ externalId: '1:2', status: 'failed', reason, retryable: false }]);
    assert.equal(f.calls.some(call => call.init.method === 'POST'), false);
  }
});

test('Next ignores malformed public channel entries while retaining usable fees and native quotes', async () => {
  const channel = { id: 3, name: 'Alipay', provider_type: 'official', channel_type: 'alipay',
    fee_policy: 'customer_surcharge', fee_rate: '2.00', fixed_fee: '0.00', min_amount: '0.00', max_amount: '0.00' };
  const f = fixture({ channels: [null, channel] });
  assert.equal((await f.run())[0].settlement?.totalAmount, '113.22');
  const { fees } = platform.readSettlementFees({ status_code: 0, data: { currency: 'CNY', payment_channels: [null, channel] } });
  assert.equal(fees.length, 1);
  assert.equal(fees[0].cost(11100n), 222n);
});

for (const version of ['v1.5.1', 'v1.5.2', 'v1.5.3', 'v1.5.4', 'v1.6.1']) {
  test(`Next ${version} reads audited customer and merchant fee policies without verifying private gateway amounts`, async () => {
    for (const [feeFields, expected] of [
      [{ fee_policy: 'customer_surcharge', fee_rate: '2.95', fixed_fee: '0.20' }, 50n],
      [{ fee_policy: 'customer_surcharge', fee_rate: '0.50', fixed_fee: '0.10' }, 15n],
      [{}, 0n],
    ]) {
      for (const provider of ['official', 'epay']) {
        const channel = { id: 3, name: 'Alipay', provider_type: provider, channel_type: 'alipay',
          min_amount: '0.00', max_amount: '0.00', ...feeFields };
        const { fees } = platform.readSettlementFees({ status_code: 0, data: {
          app_version: version, currency: 'CNY', payment_channels: [channel],
        } });
        assert.equal(fees.length, 1);
        assert.equal(fees[0].cost(1000n), expected);
        const f = fixture({ version, channels: [channel] });
        await f.run();
        assert.equal(f.products[0].settlement, undefined);
        assert.equal(f.reports[0].status, 'failed');
        assert.equal(f.calls.some(call => call.init.method === 'POST'), false);
      }
    }
  });
}

test('Next audited public fee policies reject incomplete fees, implicit amount bounds and unknown zero fees', () => {
  const channel = { id: 3, name: 'Alipay', provider_type: 'epay', channel_type: 'alipay',
    min_amount: '0.00', max_amount: '0.00' };
  for (const [version, fields] of [
    ['v1.5.4', { fee_policy: 'customer_surcharge', fee_rate: '2.00' }],
    ['v1.5.4', { fee_policy: 'customer_surcharge', fixed_fee: '0.00' }],
    ['v1.5.4', { fee_rate: '0.00', fixed_fee: '0.00' }],
    ['v1.5.4', { fee_policy: 'none', fee_rate: '3.00' }],
    ['v1.5.4', { min_amount: undefined }],
    ['v1.5.4', { max_amount: undefined }],
    ['v1.5.4', { fee_policy: 'customer_surcharge', fee_rate: '0.001', fixed_fee: '0.00' }],
    ['v1.5.4-custom', {}],
    ['v1.6.1+security.20261203', {}],
    ['v1.0.0', {}],
    [undefined, {}],
  ]) {
    const { fees } = platform.readSettlementFees({ status_code: 0, data: {
      app_version: version, currency: 'CNY', payment_channels: [{ ...channel, ...fields }],
    } });
    assert.deepEqual(fees, [], `${version} ${JSON.stringify(fields)}`);
  }
});

test('Next registered v1.5.4 merchant fee estimates retain the failed verification outcome', async () => {
  const f = fixture({ version: 'v1.5.4', channels: [
    { id: 3, name: 'Alipay', provider_type: 'epay', channel_type: 'alipay',
      min_amount: '0.00', max_amount: '0.00' },
  ] });
  const [product] = await withSettlementEstimates(platform).settle(shop, f.products, f.fetchImpl, {
    onSettlementResult: row => f.reports.push(row),
  });
  assert.equal(product.settlement?.totalAmount, '111.00');
  assert.equal(product.settlement?.kind, 'estimated');
  assert.equal(f.reports[0].status, 'failed');
  assert.equal(f.reports[0].estimated, true);
});

test('Next does not extrapolate a tiny zero-fee checkout to a site with no public fee rules', async () => {
  const f = fixture({ url: 'https://shop.huashengg.com', version: 'v1.0.0', total: '150.00',
    channels: [{ id: 1, name: '支付宝', provider_type: 'epay', channel_type: 'alipay', min_amount: '0.00', max_amount: '0.00' }],
    detail: { payment_channel_ids: [1] } });
  assert.equal((await f.run())[0].settlement, undefined);
});

test('Next rejects changed listing prices without changing the persisted baseline', async () => {
  const f = fixture(); f.products[0].price = '99.00';
  const [product] = await f.run();
  assert.equal(product.price, '99.00');
  assert.equal(product.settlement, undefined);
  assert.equal(f.calls.some(call => call.url.endsWith('/preview')), false);
});

test('Next retry compares fresh evidence with the canonical database representation', async () => {
  const f = fixture({ detail: { title: { 'zh-CN': 'Ｐｌｕｓ' },
    content: { 'zh-CN': '服务地址：https://api.example/v1?api_key=private&tenant=one#section' } } });
  const [fresh] = await platform.crawl(null, shop, f.fetchImpl);
  const persisted = { ...fresh, ...normalizeProductEvidence(fresh), price: '111.000000000000' };
  delete persisted.settlement;
  assert.deepEqual(persisted.sourceData.serviceEvidence.endpoints, ['https://api.example/v1?tenant=one']);
  assert.doesNotMatch(JSON.stringify(persisted.sourceData), /private/);
  f.products.splice(0, 1, persisted);
  const [retried] = await f.run();
  assert.equal(retried.settlement.totalAmount, '114.27');
  persisted.sourceData.content = '实际商品内容已变更';
  delete persisted.settlement;
  await f.run();
  assert.equal(persisted.settlement, undefined);
});

test('Next retry accepts the repository full-body evidence projection and still rejects changed evidence', async () => {
  const f = fixture({ version: 'v1.4.7', detail: { description: { 'zh-CN': ' Summary\n' },
    content: { 'zh-CN': ' <p>Full body\nhttps://api.example/v1?api_key=private&tenant=one</p> ' } } });
  const [fresh] = await platform.crawl(null, shop, f.fetchImpl);
  const persisted = { ...fresh, ...normalizeProductEvidence({ ...fresh,
    sourceData: { ...fresh.sourceData, evidence: fresh.description } }), price: '111.000000000000' };
  delete persisted.description;
  delete persisted.settlement;
  f.products.splice(0, 1, persisted);
  assert.equal((await f.run())[0].settlement?.totalAmount, '114.27');
  for (const key of ['evidence', 'content']) {
    const changed = { ...persisted, sourceData: { ...persisted.sourceData, [key]: 'Changed product terms' } };
    delete changed.settlement;
    f.products.splice(0, 1, changed);
    const before = f.calls.length;
    await f.run();
    assert.equal(changed.settlement, undefined);
    assert.equal(f.calls.slice(before).some(call => call.init.method === 'POST'), false);
  }
});

for (const [total, rate, fixed, quantity, expected] of [
  ['1.00', '0.50', '0.10', 1, '1.11'], ['10.00', '2.95', '0.20', 3, '10.50'], ['0.50', '1.00', '0.00', 1, '0.51'],
]) test(`Next rounds fees once in integer cents (${total}, ${rate}%, ${fixed})`, async () => {
  const f = fixture({ total, rate, fixed, quantity });
  const [product] = await f.run();
  assert.equal(product.settlement.totalAmount, expected);
  assert.equal(product.settlement.quantity, quantity);
});

for (const options of [
  { rate: '-1' }, { rate: '100.01' }, { fixed: 'NaN' }, { version: 'v9.0.0' }, { currency: 'USD' },
  { preview: { currency: 'USD' } }, { preview: { items: [{ product_id: 9, sku_id: 2, quantity: 1 }] } },
  { detail: { payment_channel_ids: [9] } }, { detail: { purchase_type: 'member' } },
  { channels: [{ id: 3, name: 'USDT', provider_type: 'bepusdt', channel_type: 'bepusdt', fee_rate: '0.00', fixed_fee: '0.00' }] },
]) test(`Next rejects unproven fees, identities, eligibility or currency ${JSON.stringify(options)}`, async () => {
  const f = fixture(options);
  const [product] = await f.run();
  assert.equal(product.settlement, undefined);
});

test('Next honors selection, cached results, batch limits and cancellation before requesting', async () => {
  for (const options of [{ settlementProductIds: new Set() }, { needsSettlement: () => false }]) {
    const f = fixture(); await f.run(options); assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.run({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.calls.length, 0);
  const b = fixture(); b.products.push({ ...b.products[0], externalId: '1:3' });
  await b.run({ maxSettlementProducts: 1 });
  assert.equal(b.calls.filter(call => call.url.endsWith('/preview')).length, 1);
  assert.equal(b.reports.find(row => row.externalId === '1:3').reason, 'deferred');
});

test('Next crawl completes listing and adds source-derived payment totals', async () => {
  const f = fixture(); let completed = false;
  const [product] = await platform.crawl(null, shop, f.fetchImpl, { onListComplete: () => { completed = true; } });
  assert.equal(completed, true);
  assert.equal(product.settlement.totalAmount, '114.27');
  assert.equal(f.calls.filter(call => call.url.endsWith('/products/plus')).length, 1);
});

test('Next supports the audited legacy fee contract without fee_policy', async () => {
  const f = fixture({ version: 'v1.0.0', channels: [{ id: 3, name: '支付宝', provider_type: 'official', channel_type: 'alipay',
    fee_rate: '2.95', fixed_fee: '0.20', min_amount: '0.00', max_amount: '0.00' }] });
  const [product] = await f.run();
  assert.equal(product.settlement.totalAmount, '114.47');
});

test('Next treats an explicit zero purchase minimum as one item', async () => {
  const f = fixture({ detail: { min_purchase_quantity: 0 } });
  const [product] = await f.run();
  assert.equal(product.settlement.quantity, 1);
});

test('Next modern public channels omit fee fields when the merchant absorbs the fee', async () => {
  const f = fixture({ channels: [{ id: 3, name: '支付宝', provider_type: 'official', channel_type: 'alipay', min_amount: '0.00', max_amount: '0.00' }] });
  const [product] = await f.run();
  assert.equal(product.settlement.totalAmount, '111.00');
});

for (const detail of [{ is_sold_out: true }, { min_purchase_quantity: 3, max_purchase_quantity: 2 }, { min_purchase_quantity: -1 }]) {
  test(`Next rejects unavailable live stock or invalid purchase bounds ${JSON.stringify(detail)}`, async () => {
    const f = fixture({ detail });
    const [product] = await f.run();
    assert.equal(product.settlement, undefined);
    assert.equal(f.calls.some(call => call.url.endsWith('/preview')), false);
  });
}

for (const phase of ['products/plus', 'orders/preview']) test(`Next propagates cancellation during ${phase}`, async () => {
  const f = fixture(), controller = new AbortController();
  const fetchImpl = async (url, init) => {
    if (url.endsWith(phase)) {
      assert.equal(init.signal, controller.signal);
      controller.abort(); throw controller.signal.reason;
    }
    return f.fetchImpl(url, init);
  };
  await assert.rejects(platform.settle(shop, f.products, fetchImpl, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.products[0].settlement, undefined);
});

test('Next respects payment channel amount and product restrictions', async () => {
  const channels = [
    { id: 7, name: '不可用低费率', provider_type: 'epay', channel_type: 'alipay', fee_policy: 'customer_surcharge', fee_rate: '0', fixed_fee: '0', min_amount: '0', max_amount: '0' },
    { id: 3, name: '支付宝', provider_type: 'epay', channel_type: 'alipay', fee_policy: 'customer_surcharge', fee_rate: '2.95', fixed_fee: '0', min_amount: '112', max_amount: '0' },
  ];
  const f = fixture({ channels });
  const [product] = await f.run();
  assert.equal(product.settlement, undefined);
});

test('Next rejects epay whose private gateway configuration can change the currency and amount', async () => {
  const f = fixture({ channels: [{ id: 3, name: '支付宝', provider_type: 'epay', channel_type: 'alipay',
    fee_policy: 'customer_surcharge', fee_rate: '2.95', fixed_fee: '0.00', min_amount: '0.00', max_amount: '0.00' }] });
  const [product] = await f.run();
  assert.equal(product.settlement, undefined);
});

const ccChannel = { id: 3, name: '支付宝', provider_type: 'epay', channel_type: 'alipay',
  fee_policy: 'customer_surcharge', fee_rate: '2.00', fixed_fee: '0.00', min_amount: '0.00', max_amount: '0.00' };

for (const [total, quantity, expected] of [['111.00', 1, '113.22'], ['10.00', 1, '10.20'], ['20.00', 1, '20.40'], ['333.01', 3, '339.67']]) {
  test(`CC applies the calibrated 2 percent to the source preview (${total}, quantity ${quantity})`, async () => {
    const f = fixture({ url: 'https://cccrad.uk', version: 'v1.5.1-custom', channels: [ccChannel], total, quantity });
    const [product] = await f.run();
    assert.equal(product.settlement.totalAmount, expected);
    assert.equal(product.settlement.quantity, quantity);
    if (quantity === 3) assert.equal(product.settlement.price, '113.223333333333');
  });
}

for (const options of [
  { url: 'https://cccrad.uk.evil.example' }, { url: 'https://www.cccrad.uk' }, { url: 'https://cccrad.uk.' },
  { url: 'https://shop.cccrad.uk' }, { url: 'http://cccrad.uk' }, { url: 'https://cccrad.uk:8443' },
  { channels: [{ ...ccChannel, fee_rate: '3.00' }] }, { channels: [{ ...ccChannel, fixed_fee: '0.01' }] },
  { channels: [{ ...ccChannel, fee_policy: undefined }] }, { channels: [{ ...ccChannel, channel_type: 'wechat' }] },
  { version: 'v1.5.0', channels: [{ ...ccChannel, fee_rate: '2.95' }] },
  { currency: 'USD' }, { preview: { currency: 'USD' } },
  { preview: { items: [{ product_id: 1, sku_id: 2, quantity: 2 }] } },
]) test(`CC refuses anything outside the confirmed domain and fee contract ${JSON.stringify(options)}`, async () => {
  const f = fixture({ url: 'https://cccrad.uk', version: 'v1.5.1-custom', channels: [ccChannel], ...options });
  const [product] = await f.run();
  assert.equal(product.settlement, undefined);
  assert.equal(f.reports.some(row => row.status === 'verified'), false);
});

const gogoChannel = { id: 2, name: '支付宝1', provider_type: 'official', channel_type: 'alipay',
  min_amount: '0.00', max_amount: '0.00' };

test('Next official v1.4.6 omits customer fees when merchant absorbs them', async () => {
  const f = fixture({ version: 'v1.4.6', channels: [{ ...gogoChannel, id: 3 }] });
  const [product] = await f.run();
  assert.equal(product.settlement.totalAmount, '111.00');
});

test('Next official v1.4.6 adds published customer surcharges', async () => {
  const f = fixture({ version: 'v1.4.6' });
  const [product] = await f.run();
  assert.equal(product.settlement.totalAmount, '114.27');
});

test('Next supports official 1.4.8 source fee policy', async () => {
  const f = fixture({ version: 'v1.4.8' });
  const [product] = await f.run();
  assert.equal(product.settlement.totalAmount, '114.27');
});

test('Gogo exact deployed build uses the native zero-fee channel verified against one unpaid checkout', async () => {
  const f = fixture({ url: 'https://pay.gogo77.top', version: 'v1.4.8-open-alipay-1', channels: [gogoChannel],
    detail: { payment_channel_ids: [2] }, total: '2.50' });
  const [product] = await f.run();
  assert.equal(product.settlement.totalAmount, '2.50');
  assert.equal(product.settlement.paymentMethod, '支付宝1');
  assert.equal(f.calls.filter(call => call.init.method === 'POST').length, 1);
  assert.equal(f.calls.find(call => call.init.method === 'POST').url.endsWith('/orders/preview'), true);
});

for (const options of [
  { url: 'https://other.example' }, { url: 'https://pay.gogo77.top.evil.example' }, { url: 'https://www.pay.gogo77.top' },
  { url: 'http://pay.gogo77.top' }, { version: 'v1.4.8-open-alipay-2' },
  { channels: [{ ...gogoChannel, id: 3 }] }, { channels: [{ ...gogoChannel, channel_type: 'wechat' }] },
  { channels: [{ ...gogoChannel, provider_type: 'epay' }] },
  { channels: [{ ...gogoChannel, fee_policy: 'customer_surcharge', fee_rate: '1.00', fixed_fee: '0.00' }] },
  { currency: 'USD' },
]) test(`Gogo custom build refuses unverified domains, builds and fee changes ${JSON.stringify(options)}`, async () => {
  const f = fixture({ url: 'https://pay.gogo77.top', version: 'v1.4.8-open-alipay-1', channels: [gogoChannel],
    detail: { payment_channel_ids: [2, 3] }, ...options });
  const [product] = await f.run();
  assert.equal(product.settlement, undefined);
});
