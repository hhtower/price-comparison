import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import standard, { crawl, probe, catalogFeedSchema } from '../src/platforms/catalog-json-v1.js';
import mengze from '../src/platforms/mengze-items.js';
import { platformForUrl } from '../src/platforms/index.js';
import { feedItem, feedPage, mengzeItem, mengzePage } from './fixtures/catalog-feed.js';
import { FX_URL } from '../src/platforms/exchange-rate.js';

const shop = { url: 'https://shop.example/' };
const network = data => async () => Response.json(data);

test('machine-readable JSON Schema stays aligned with the runtime contract', async () => {
  const schema = JSON.parse(await readFile(new URL('../src/platforms/catalog-feed.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(schema, z.toJSONSchema(catalogFeedSchema, { io: 'input' }));
});

test('standard feed preserves SKU identity, source evidence, money and sold-out rows', async () => {
  const rows = await crawl(null, shop, network(feedPage({ total: 2, items: [
    feedItem(), feedItem({ id: 'product-1:annual', spec: 'Annual', price: '120.00', stock: 0 }),
  ] })));
  assert.deepEqual(rows.map(row => [row.externalId, row.price, row.inStock]), [
    ['product-1:monthly', '12.50', true], ['product-1:annual', '120.00', false],
  ]);
  assert.equal(rows[0].sourceName, 'Example monthly plan');
  assert.equal(rows[0].ratingText.description, feedItem().description);
  assert.equal(rows[0].sourceData.evidence, feedItem().description);
  assert.equal(rows[0].stockQuantity, 3);
  assert.equal(rows[0].soldCount, 86);
  assert.equal(rows[0].settlement, undefined);
});

test('exact stock, sales and merchant metadata retain zero and unknown distinctly', async () => {
  const items = [
    feedItem({ id: 'known', stock: 12, sales: 86, brand: 'Example', updatedAt: '2026-12-11T01:00:00Z' }),
    feedItem({ id: 'empty', stock: 0, sales: 0 }),
    feedItem({ id: 'unknown', stock: null, sales: null }),
    feedItem({ id: 'below-minimum', stock: 2, sales: 8, minPurchase: 3 }),
  ];
  const products = await crawl(null, shop, network(feedPage({ total: 4, items })));
  assert.deepEqual(products.map(row => [row.stockQuantity, row.soldCount, row.inStock]),
    [[12, 86, true], [0, 0, false], [null, null, false], [2, 8, false]]);
  assert.equal(products[0].sourceData.brand, 'Example');
  assert.equal(products[0].sourceData.updatedAt, '2026-12-11T01:00:00Z');
});

test('complete crawl reads all pages; probing reads one page and returns at most three rows', async () => {
  const calls = [];
  let completed = 0;
  const fetchImpl = async input => {
    const url = new URL(input), page = Number(url.searchParams.get('page'));
    assert.equal(url.pathname, '/.well-known/shijia-catalog.json');
    assert.equal(url.searchParams.get('pageSize'), '100');
    calls.push(page);
    return Response.json(feedPage({ page, pageSize: 4, total: 5, totalPages: 2,
      items: Array.from({ length: page === 1 ? 4 : 1 }, (_, i) => feedItem({ id: `${page}-${i}` })) }));
  };
  assert.equal((await crawl(null, shop, fetchImpl, { onListComplete: () => completed++ })).length, 5);
  assert.deepEqual(calls, [1, 2]);
  assert.equal(completed, 1);
  calls.length = 0;
  assert.equal((await probe(shop, fetchImpl)).length, 3);
  assert.deepEqual(calls, [1]);
});

for (const [label, patch] of [
  ['wrong schema', { schema: 'bigejia.v1' }], ['wrong currency', { currency: 'EUR' }],
  ['missing completion count', { total: undefined }], ['short page', { total: 2 }],
  ['unexpected page', { page: 2 }], ['too many pages', { totalPages: 101 }],
  ['invalid timestamp', { generatedAt: 'yesterday' }], ['duplicate IDs', { total: 2, items: [feedItem(), feedItem()] }],
]) test(`standard feed rejects ${label} without completing a snapshot`, async () => {
  let completed = false;
  await assert.rejects(crawl(null, shop, network(feedPage(patch)), { onListComplete: () => { completed = true; } }));
  assert.equal(completed, false);
});

for (const [label, patch] of [
  ['numeric price', { price: 12.5 }], ['excess precision', { price: '12.501' }],
  ['negative price', { price: '-1.00' }], ['unsafe URL', { url: 'javascript:alert(1)' }],
  ['URL credentials', { url: 'https://token:secret@shop.example/' }], ['missing description', { description: undefined }],
  ['ambiguous stock', { stock: '3' }], ['missing stock', { stock: undefined }],
  ['invalid quantity', { minPurchase: 0 }], ['missing sales', { sales: undefined }],
  ['negative sales', { sales: -1 }], ['fractional stock', { stock: 1.5 }],
  ['invalid product timestamp', { updatedAt: 'yesterday' }],
]) test(`standard feed rejects ${label}`, async () => {
  await assert.rejects(crawl(null, shop, network(feedPage({ items: [feedItem(patch)] }))));
});

test('snapshot drift and later page failure never complete a crawl', async () => {
  for (const changed of [{ snapshot: 'new' }, { generatedAt: '2026-12-11T01:00:00Z' }, { total: 3, totalPages: 3 }, null]) {
    let completed = false;
    await assert.rejects(crawl(null, shop, async input => {
      const page = Number(new URL(input).searchParams.get('page'));
      if (page === 2 && changed === null) return new Response(null, { status: 503 });
      return Response.json(feedPage({ page, pageSize: 1, total: 2, totalPages: 2,
        items: [feedItem({ id: String(page) })], ...(page === 2 ? changed : {}) }));
    }, { onListComplete: () => { completed = true; } }));
    assert.equal(completed, false);
  }
});

test('explicit empty inventory is valid; HTML, truncated JSON, excessive bodies and redirects fail', async () => {
  assert.deepEqual(await crawl(null, shop, network(feedPage({ total: 0, items: [] }))), []);
  for (const response of [
    new Response('<html>CF challenge</html>', { headers: { 'content-type': 'text/html' } }),
    new Response('{"items":[', { headers: { 'content-type': 'application/json' } }),
    new Response('x'.repeat(2 * 1024 * 1024 + 1), { headers: { 'content-type': 'application/json' } }),
    new Response(null, { status: 302, headers: { location: 'https://other.example/' } }),
    new Response(null, { status: 401 }),
  ]) await assert.rejects(crawl(null, shop, async () => response));
});

test('cancellation before request and during body consumption cannot publish a snapshot', async () => {
  const before = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(crawl(null, shop, async () => { assert.fail('request after cancellation'); }, { signal: before }), /cancelled/);
  const controller = new AbortController();
  const response = new Response(new ReadableStream({ start(stream) {
    stream.enqueue(new TextEncoder().encode('{"schema":'));
    setTimeout(() => controller.abort(new Error('cancelled')), 5);
  } }), { headers: { 'content-type': 'application/json' } });
  await assert.rejects(crawl(null, shop, async () => response, { signal: controller.signal }), /cancelled/);
});

test('optional Bearer keys stay in headers on the fixed endpoint with redirects disabled', async () => {
  const apiKey = 'merchant_readonly_test_key';
  await probe({ ...shop, apiKey }, async (url, init) => {
    assert.ok(!url.includes(apiKey));
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${apiKey}`);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    return Response.json(feedPage());
  });
  await probe(shop, async (_url, init) => {
    assert.equal(new Headers(init.headers).get('authorization'), null);
    return Response.json(feedPage());
  });
});

test('mengze requests unfiltered inventory and retains merchant provenance and prefixed IDs', async () => {
  const rows = await mengze.crawl(null, { url: 'https://compare.mengzeshop.com/' }, async input => {
    const url = new URL(input);
    assert.equal(url.pathname, '/api/items');
    assert.equal(url.searchParams.get('stockMode'), 'all');
    assert.equal(url.searchParams.get('compact'), '0');
    return Response.json(mengzePage({ total: 2, totalBeforeCompact: 2, items: [
      mengzeItem(), mengzeItem({ uid: '16688:abc', shopId: '16688', stockStatus: 'unknown', stockCount: null, price: 12, priceDisplay: '12' }),
    ] }));
  });
  assert.deepEqual(rows.map(row => [row.externalId, row.price, row.inStock]), [['liandong:abc', '12.50', true], ['16688:abc', '12.00', false]]);
  assert.equal(rows[0].url, 'https://shop.example/item/abc');
  assert.equal(rows[0].sourceData.sourceShopName, 'Example merchant');
  assert.equal(rows[0].description, 'One month.\nMerchant description.');
});

test('mengze refuses filtered, folded, ambiguous or inconsistent source records', async () => {
  for (const patch of [
    { stockMode: 'available' }, { compactMode: true }, { compactFoldedCount: 1 }, { totalBeforeCompact: 2 },
    { items: [mengzeItem({ price: 13 })] }, { items: [mengzeItem({ uid: 'abc' })] },
    { items: [mengzeItem({ stockStatus: 'available' })] }, { items: [mengzeItem({ priceDisplay: '12.500' })] },
  ]) await assert.rejects(mengze.crawl(null, shop, network(mengzePage(patch))));
});

test('mengze stock below the minimum order quantity is not purchasable', async () => {
  const [product] = await mengze.crawl(null, shop, network(mengzePage({
    items: [mengzeItem({ stockCount: 1, minPurchase: 10 })],
  })));
  assert.equal(product.inStock, false);
  assert.equal(product.stockQuantity, 1);
  assert.equal(product.sourceData.minPurchase, 10);
});

test('mengze retains an explicit available status when its source hides the quantity', async () => {
  const [product] = await mengze.crawl(null, shop, network(mengzePage({ items: [mengzeItem({ stockCount: null })] })));
  assert.equal(product.inStock, true);
  assert.equal(product.stockQuantity, null);
  assert.equal(product.soldCount, null);
});

test('registered feeds use the existing estimate policy without claiming payment verification', async () => {
  assert.equal(platformForUrl('https://compare.mengzeshop.com/').id, 'mengze-items');
  const adapter = platformForUrl(shop.url, standard.id);
  assert.equal(adapter.canVerifySettlement, false);
  const [product] = await adapter.crawl(null, shop, network(feedPage()));
  assert.equal(product.settlement.kind, 'estimated');
  assert.equal(product.settlement.price, '13.25');
});

test('the cheapest available channel wins and explicit zero is different from missing fees', async () => {
  const adapter = platformForUrl(shop.url, standard.id);
  for (const [fee, totalAmount] of [
    ['0.00', '30.00'], ['0.50', '31.50'], ['1.00', '33.00'],
  ]) {
    const paymentChannels = [{ id: 'wechat', name: '微信支付', fee: '2.00' }, { id: 'alipay', name: '支付宝', fee }];
    const [product] = await adapter.crawl(null, shop, network(feedPage({ items: [
      feedItem({ price: '10.00', minPurchase: 3, paymentChannels }),
    ] })));
    assert.equal(product.price, '10.00');
    assert.equal(product.settlement.totalAmount, totalAmount);
    assert.equal(product.settlement.quantity, 3);
    assert.equal(product.settlement.kind, 'estimated');
    assert.match(product.settlement.paymentMethod, /支付宝/);
    assert.deepEqual(product.sourceData.paymentChannels, paymentChannels);
  }
});

test('USD quotes use one shared FX lookup and never forward merchant keys to the rate source', async () => {
  let fxCalls = 0, pages = 0;
  const [first, second] = await crawl(null, { ...shop, apiKey: 'merchant_key' }, async (url, init) => {
    if (url === FX_URL) {
      fxCalls++;
      assert.equal(new Headers(init.headers).get('authorization'), null);
      return Response.json({ cny: { usd: 0.125 } });
    }
    pages++;
    return Response.json(feedPage({ currency: 'USD', page: pages, pageSize: 1, total: 2, totalPages: 2,
      items: [feedItem({ id: String(pages), price: '10.00', minPurchase: 3,
        paymentChannels: [{ id: 'card', name: 'Card', fee: '0.50' }] })] }));
  });
  assert.equal(fxCalls, 1);
  for (const product of [first, second]) {
    assert.equal(product.price, '80.00');
    assert.equal(product.sourceCurrency, 'USD');
    assert.equal(product.sourceData.price, '10.00');
    assert.equal(product.sourceData.currency, 'USD');
    assert.equal(product.settlement.totalAmount, '252.00');
    assert.equal(product.settlement.kind, 'estimated');
  }
});

test('USD totals include each unit fee before conversion without repeated rounding', async () => {
  const [product] = await crawl(null, shop, network(feedPage({ currency: 'USD', items: [
    feedItem({ price: '0.05', minPurchase: 10, stock: 10,
      paymentChannels: [{ id: 'card', name: 'Card', fee: '0.01' }] }),
  ] })), { cnyPerUsd: '0.15' });
  assert.equal(product.price, '0.33');
  assert.equal(product.settlement.totalAmount, '4.00');
  assert.equal(product.settlement.price, '0.40');
  assert.equal(product.settlement.quantity, 10);
});

test('missing fees retain the existing estimate on converted CNY prices', async () => {
  const [product] = await platformForUrl(shop.url, standard.id).crawl(null, shop,
    network(feedPage({ currency: 'USD' })), { cnyPerUsd: '0.125' });
  assert.equal(product.price, '100.00');
  assert.equal(product.settlement.price, '106.00');
});

test('invalid fees, missing FX and currency drift cannot publish a snapshot', async () => {
  const channel = { id: 'card', name: 'Card', fee: '0.50' };
  for (const paymentChannels of [null, {}, [], [{}], [channel, channel], [{ ...channel, fee: '-1.00' }],
    [{ ...channel, fee: 6 }], [{ ...channel, fee: '0.001' }], [{ ...channel, currency: 'USD' }],
    [{ ...channel, fee: undefined }], [{ ...channel, name: '' }]]) {
    await assert.rejects(crawl(null, shop, network(feedPage({ items: [feedItem({ paymentChannels })] }))));
  }
  for (const rate of ['0', 'broken']) {
    let completed = false;
    await assert.rejects(crawl(null, shop, network(feedPage({ currency: 'USD' })),
      { cnyPerUsd: rate, onListComplete: () => { completed = true; } }));
    assert.equal(completed, false);
  }
  let page = 0;
  await assert.rejects(crawl(null, shop, async () => Response.json(feedPage({
    page: ++page, pageSize: 1, total: 2, totalPages: 2, currency: page === 1 ? 'CNY' : 'USD',
    items: [feedItem({ id: String(page) })],
  })), { cnyPerUsd: '0.125' }));
});
