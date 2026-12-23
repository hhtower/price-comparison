import assert from 'node:assert/strict';
import test from 'node:test';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { JSDOM } from 'jsdom';
import { registerPublicPages } from '../src/seo/public-pages.js';
import type { ReferenceCatalog, ReferenceCatalogPrice } from '../src/official-reference/official-reference.types.js';

const origin = 'https://comparison.example';
const template = '<html><head><title>Original</title></head><body><div id="root"></div><script type="module" src="/assets/app-original.js"></script></body></html>';
const price: ReferenceCatalogPrice = {
  country: 'us', countryName: '美国', currency: 'USD', amount: 20, formatted: '$20.00', cnyAmount: 140,
  capturedAt: '2026-11-29T08:00:00Z', sourceUrl: 'https://apps.apple.com/us/app/id6448311069', stale: false,
};
function catalog(): ReferenceCatalog {
  return {
    updatedAt: price.capturedAt, exchangeDate: '2026-11-29',
    apps: [['6448311069', 'ChatGPT'], ['6473753684', 'Claude'], ['6477489729', 'Gemini']].map(([id, name]) => ({
      id: id!, name: name!, website: 'https://official.example/pricing', availableRegions: 1, totalRegions: 60,
      plans: [
        { id: 'app', name: '软件本体', kind: 'app', period: null, prices: [{ ...price, amount: 0, cnyAmount: 0 }] },
        { id: 'monthly', name: name + ' Plus monthly', kind: 'subscription', period: 'P1M', prices: [{ ...price }] },
        { id: 'annual', name: name + ' Plus annual', kind: 'subscription', period: 'P1Y', unit: 'seat', prices: [{ ...price, cnyAmount: 1400 }] },
      ],
    })),
  };
}
function setup(t: { after: (fn: () => Promise<void>) => void }, getOfficialReference?: () => Promise<ReferenceCatalog>, catalogPath?: string,
  getReportPaths?: () => Promise<string[]>) {
  const adapter = new FastifyAdapter();
  registerPublicPages(adapter, {
    template, siteUrl: origin,
    ...(catalogPath && { catalogPage: { path: catalogPath, title: '商品行情', description: '查看商品行情' } }),
    getCatalog: async () => ({ items: [], total: 0, platformFacets: [] }),
    getProducts: async () => ({ items: [{ id: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '账号与订阅' }] }),
    getProduct: async id => ({ id, name: 'ChatGPT Plus', platform: 'openai', kind: '账号与订阅' }),
    ...(getOfficialReference ? { getOfficialReference } : {}),
    ...(getReportPaths ? { getReportPaths } : {}),
  });
  const server = adapter.getInstance();
  t.after(() => server.close());
  return server;
}
const staticPaths = ['/resources', '/resources/methodology', '/resources/price-history', '/resources/checkout-price', '/resources/quote-comparison'];
const pricePaths = ['/resources/prices/chatgpt', '/resources/prices/claude', '/resources/prices/gemini'];
const paths = [...staticPaths, ...pricePaths];

test('report discovery is optional, internal and isolated from existing page requests', async t => {
  let reads = 0;
  const server = setup(t, async () => catalog(), '/market', async () => {
    if (reads++) throw Error('offline');
    return ['/reports', '/reports', '/reports/history/42', '/en/reports', '//other', '/reports/../admin', '/admin'];
  });
  assert.match((await server.inject('/resources')).body, /href="\/reports"/);
  assert.doesNotMatch((await server.inject('/')).body, /href="\/reports"/);
  assert.equal(reads, 0);
  const map = (await server.inject('/sitemap.xml')).body;
  assert.equal(map.match(/\/reports</g)?.length, 2);
  assert.match(map, /\/reports\/history\/42</);
  assert.doesNotMatch(map, /admin|other/);
  assert.match((await server.inject('/sitemap.xml')).body, /resources\/prices\/chatgpt/);
});

test('resource navigation uses the configured catalog and works without scripts', async t => {
  const server = setup(t, async () => catalog(), '/offers');
  for (const path of [...paths, '/resources/missing']) {
    const doc = new JSDOM((await server.inject(path)).body).window.document;
    assert.deepEqual([...doc.querySelectorAll('header nav a')].map(link => link.getAttribute('href')), ['/', '/offers', '/guide', '/resources']);
  }
});

test('resource documents give complete no-script content with home links at both ends', async t => {
  const server = setup(t, async () => catalog());
  for (const path of paths) {
    const response = await server.inject(path);
    assert.equal(response.statusCode, 200, path);
    const doc = new JSDOM(response.body).window.document;
    assert.equal(doc.documentElement.lang, 'zh-CN');
    assert.equal(doc.querySelectorAll('main h1').length, 1);
    assert.deepEqual([...doc.querySelectorAll('header nav a')].map(link => link.getAttribute('href')), ['/', '/guide', '/resources']);
    assert.equal(doc.querySelector('footer a.home-link')!.textContent, '进入比价首页');
    assert.equal(doc.querySelectorAll('script:not([type="application/ld+json"])').length, 0);
    assert.equal(doc.querySelectorAll('link[rel="modulepreload"]').length, 0);
    assert.equal(doc.querySelector('link[rel="stylesheet"]')!.getAttribute('href'), '/assets/resources.css');
    assert.equal(doc.querySelector('link[rel="canonical"]')!.getAttribute('href'), origin + path);
    assert.equal(doc.querySelector('meta[property="og:url"]')!.getAttribute('content'), origin + path);
    assert.doesNotMatch(doc.querySelector('meta[name="robots"]')!.getAttribute('content')!, /noindex/);
    const graph = JSON.parse(doc.querySelector('script[type="application/ld+json"]')!.textContent!)['@graph'];
    assert.equal(graph.find((node: { '@type': string }) => node['@type'] === 'WebPage').url, origin + path);
    assert.ok(doc.querySelector('main')!.textContent!.length > 300, 'each page has useful standalone content');
  }
});

test('the resource index links to a standalone quote guide with matching visible and structured answers', async t => {
  const server = setup(t, async () => catalog());
  const index = new JSDOM((await server.inject('/resources')).body).window.document;
  const path = '/resources/quote-comparison';
  assert.ok(index.querySelector(`a[href="${path}"]`));
  const doc = new JSDOM((await server.inject(path)).body).window.document;
  assert.equal(doc.querySelector('h1')!.textContent, '数字商品价格比较');
  assert.match(doc.querySelector('main')!.textContent!, /5 项购买条件.*2 种价格口径.*3 条报价/u);
  assert.ok(doc.querySelector('a[href="/guide"]'));
  assert.equal(doc.querySelector('a[href="#catalog-quotes"]'), null);
  const graph = JSON.parse(doc.querySelector('script[type="application/ld+json"]')!.textContent!)['@graph'];
  const faq = graph.find((node: { '@type': string }) => node['@type'] === 'FAQPage');
  assert.equal(faq['@id'], origin + path + '#faq');
  const questions = [...doc.querySelectorAll('#faq dt')];
  assert.equal(questions.length, 4);
  assert.deepEqual(faq.mainEntity.map((item: Record<string, any>) => [item.name, item.acceptedAnswer.text]),
    questions.map(question => [question.textContent, question.nextElementSibling!.textContent]));
});

test('static resources and existing pages do not read reference data or change the old HTML', async t => {
  let calls = 0;
  const server = setup(t, async () => { calls++; throw Error('unavailable'); });
  const baseline = setup(t);
  for (const path of ['/', '/guide', '/tools', '/products/42']) {
    const response = await server.inject(path);
    assert.equal(response.body, (await baseline.inject(path)).body, path);
    assert.doesNotMatch(response.body, /resources\.css|href="\/resources/);
  }
  for (const path of staticPaths) assert.equal((await server.inject(path)).statusCode, 200);
  assert.equal(calls, 0);
});

test('price pages separate subscription periods and seats and exclude the software itself', async t => {
  const response = await setup(t, async () => catalog()).inject('/resources/prices/chatgpt');
  const doc = new JSDOM(response.body).window.document;
  assert.equal(response.statusCode, 200);
  assert.equal(doc.querySelectorAll('table').length, 2);
  assert.equal(doc.querySelectorAll('details.resource-plan').length, 2);
  assert.equal(doc.querySelectorAll('details.resource-plan[open]').length, 1);
  assert.match(doc.body.textContent!, /每月/);
  assert.match(doc.body.textContent!, /每席位 · 每年/);
  assert.match(doc.querySelectorAll('.price-summary')[1]!.textContent!, /每席位 · 每年.*美国.*20\.00 USD.*1400\.00/);
  assert.equal(doc.querySelector('a[href="' + price.sourceUrl + '"]')!.textContent, 'App Store');
  assert.ok(doc.querySelector('time[datetime="2026-11-29T08:00:00.000Z"]'));
  assert.match(doc.body.textContent!, /2026-11-29/);
  assert.doesNotMatch([...doc.querySelectorAll('caption')].map(node => node.textContent).join(' '), /软件本体|monthly|annual/);
  assert.match(doc.body.textContent!, /不代表.*所有.*地区|不代表.*全球/);
});

test('Gemini reference pages use the existing AI plan identities rather than mixing storage-only subscriptions', async t => {
  const data = catalog();
  data.apps[2]!.plans.push({ id: 'storage', name: '100 GB', kind: 'subscription', period: 'P1M', prices: [price] });
  const response = await setup(t, async () => data).inject('/resources/prices/gemini');
  const doc = new JSDOM(response.body).window.document;
  assert.equal(response.statusCode, 200);
  assert.doesNotMatch(doc.body.textContent!, /100 GB/);
  assert.equal(doc.querySelectorAll('table').length, 2);
  data.apps[2]!.plans = data.apps[2]!.plans.filter(plan => plan.id === 'storage');
  const server = setup(t, async () => data);
  assert.equal((await server.inject('/resources/prices/gemini')).statusCode, 503);
  assert.doesNotMatch((await server.inject('/sitemap.xml')).body, /resources\/prices\/gemini/);
});

test('expired prices and missing conversions remain explicit and never set the comparable minimum', async t => {
  const data = catalog();
  data.apps[0]!.plans = [{
    id: 'month', name: 'Plus', kind: 'subscription', period: 'P1M',
    prices: [
      { ...price, cnyAmount: 1, stale: true },
      { ...price, country: 'jp', countryName: '日本', cnyAmount: null },
      { ...price, country: 'ca', countryName: '加拿大', cnyAmount: 150 },
      { ...price, country: 'hk', countryName: '中国香港', cnyAmount: 120 },
    ],
  }];
  const response = await setup(t, async () => data).inject('/resources/prices/chatgpt');
  const doc = new JSDOM(response.body).window.document;
  const summary = doc.querySelector('.price-summary')!;
  assert.match(summary.textContent!, /Plus.*每月.*2 条.*中国香港.*20\.00 USD.*120\.00/);
  assert.equal(summary.querySelector('a')!.getAttribute('href'), price.sourceUrl);
  assert.equal(summary.querySelector('time')!.getAttribute('datetime'), '2026-11-29T08:00:00.000Z');
  assert.doesNotMatch(summary.textContent!, /美国|日本/);
  assert.match(doc.body.textContent!, /已过期/);
  assert.match(doc.body.textContent!, /暂无汇率/);
  assert.equal(doc.querySelectorAll('tbody tr').length, 4);
});

test('price markup escapes names and refuses unsafe source links', async t => {
  const data = catalog();
  data.apps[0]!.plans = [{
    id: 'bad', name: '</h2><script>alert(1)</script>', period: 'P1M', kind: 'subscription',
    prices: [price, { ...price, sourceUrl: 'javascript:alert(1)' }, { ...price, amount: Number.NaN }],
  }];
  const response = await setup(t, async () => data).inject('/resources/prices/chatgpt?utm_source=test');
  const doc = new JSDOM(response.body).window.document;
  assert.equal(response.statusCode, 200);
  assert.equal(doc.querySelectorAll('script:not([type="application/ld+json"])').length, 0);
  assert.equal(doc.querySelector('a[href^="javascript:"]'), null);
  assert.equal(doc.querySelectorAll('tbody tr').length, 1);
  assert.match(doc.querySelector('h2')!.textContent!, /<script>/);
  assert.equal(doc.querySelector('link[rel="canonical"]')!.getAttribute('href'), origin + '/resources/prices/chatgpt');
  assert.doesNotMatch(response.body, /utm_source|NaN/);
});

test('missing prices and upstream errors are retryable, while unknown paths are not found', async t => {
  for (const read of [async () => ({ ...catalog(), apps: [] }), async () => { throw Error('private database failure'); }]) {
    const server = setup(t, read);
    const response = await server.inject('/resources/prices/chatgpt');
    assert.equal(response.statusCode, 503);
    assert.match(String(response.headers['x-robots-tag']), /noindex/);
    assert.equal(response.headers['retry-after'], '60');
    assert.doesNotMatch(response.body, /private database failure/);
    assert.match(response.body, /进入比价首页/);
    for (const path of ['/resources/missing', '/resources/prices/unknown', '/resources/prices/chatgpt/extra']) {
      const missing = await server.inject(path);
      assert.equal(missing.statusCode, 404);
      assert.match(String(missing.headers['x-robots-tag']), /noindex/);
    }
  }
});

test('resource sitemap includes only supported populated apps and isolates reference failure', async t => {
  const data = catalog();
  data.apps = data.apps.slice(0, 1);
  for (const [read, expected] of [
    [async () => data, [...staticPaths, '/resources/prices/chatgpt']],
    [async () => { throw Error('private failure'); }, staticPaths],
  ] as const) {
    const response = await setup(t, read).inject('/sitemap.xml');
    assert.equal(response.statusCode, 200);
    const doc = new JSDOM(response.body, { contentType: 'application/xml' }).window.document;
    const urls = [...doc.querySelectorAll('loc')].map(node => node.textContent!);
    assert.ok(urls.includes(origin + '/products/42'));
    assert.deepEqual(urls.filter(url => url.includes('/resources')), expected.map(path => origin + path));
    assert.equal(doc.querySelectorAll('lastmod').length, 0);
  }
});

test('concurrent price and sitemap reads share cached published data, but failures are retried', async t => {
  let calls = 0;
  const server = setup(t, async () => { calls++; return catalog(); });
  const results = await Promise.all(pricePaths.concat('/sitemap.xml').map(url => server.inject(url)));
  assert.ok(results.every(result => result.statusCode === 200));
  assert.equal(calls, 1);
  let attempts = 0;
  const recover = setup(t, async () => { if (++attempts === 1) throw Error('temporary'); return catalog(); });
  assert.equal((await recover.inject('/resources/prices/chatgpt')).statusCode, 503);
  assert.equal((await recover.inject('/resources/prices/chatgpt')).statusCode, 200);
  assert.equal(attempts, 2);
});

test('resource slash variants redirect to canonical documents without changing existing routes', async t => {
  const server = setup(t, async () => catalog());
  for (const path of paths) {
    const response = await server.inject(path + '/');
    assert.equal(response.statusCode, 308);
    assert.equal(response.headers.location, path);
  }
});
