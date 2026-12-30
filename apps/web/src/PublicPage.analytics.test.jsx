import React, { StrictMode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App.jsx';
import { observeBehavior } from './behavior.js';

vi.mock('react-virtuoso', () => ({ Virtuoso: ({ data, itemContent, endReached }) => <>
  {data.map((item, index) => <React.Fragment key={item.id || index}>{itemContent(index, item)}</React.Fragment>)}
  {endReached && <button onClick={endReached}>Load next test page</button>}
</> }));

const product = { id: '9223372036854775807', name: 'Codex SMS', platform: 'openai', kind: '手机接码' };
const other = { ...product, id: '43', name: 'Claude SMS' };
const offer = { id: '888', productId: '999', shopId: '7', name: 'Private merchant offer', shop: 'Private shop',
  productUrl: 'https://private.example/buy', price: '12', currency: 'CNY', tags: [],
  capturedAt: '2026-11-29T00:00:00Z', inventoryExpiresAt: null, priceExpiresAt: null };
const actions = () => fetch.mock.calls.filter(([url]) => url === '/api/analytics/collect')
  .flatMap(([, options]) => JSON.parse(options.body).actions);
const events = name => actions().filter(action => action.name === name);

function server({ productStatus = 200, detailStatus = 200, empty = false, merged = false, missingId = false, multiple = false, membershipKind } = {}) {
  vi.stubGlobal('fetch', vi.fn(async input => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/analytics/collect') return new Response(null, { status: 204 });
    if (url.pathname === '/api/assistant/status') return Response.json({ enabled: false });
    if (url.pathname === '/api/official-reference/catalog') return Response.json({ apps: [] });
    if (url.pathname.endsWith('/price-history')) return Response.json({ currency: 'CNY', days: 30, points: [] });
    if (url.pathname === '/api/catalog/products') return Response.json({ items: [product, other] });
    if (url.pathname.startsWith('/api/catalog/products/')) {
      const id = url.pathname.split('/').at(-1);
      return Response.json(id === '41' && merged ? { ...product, id, mergedIntoId: product.id }
        : id === other.id ? other : product, { status: productStatus });
    }
    if (url.pathname === '/api/catalog/facets') return Response.json({ tagFacets: [] });
    if (url.pathname === '/api/catalog') {
      const item = url.searchParams.get('standardProductId') === other.id ? other : product;
      const kind = url.searchParams.get('detailKind');
      const page = Number(url.searchParams.get('detailPage') || 0);
      const quote = { ...offer, membershipKind, productId: String(999 + page) };
      const entries = kind === 'shops' ? [{ key: '7', name: offer.shop, count: 25, offer: quote }] : [quote];
      return Response.json({ items: [{ ...item, ...(missingId ? { id: undefined } : {}),
        offers: [offer], minPrice: '12', productCount: 25, shopCount: 1,
        ...(kind ? { detail: { kind, page, pageSize: 20, entries: empty ? [] : entries, total: empty ? 0 : 25 } } : {}),
      }, ...(multiple && !kind ? [{ ...other, offers: [{ ...offer, productId: '777', name: 'Other offer' }],
        minPrice: '12', productCount: 1, shopCount: 1 }] : [])], platformFacets: ['openai'], tagFacets: [], total: 1 }, { status: kind ? detailStatus : 200 });
    }
    return Response.json({});
  }));
}
function clickLink(link) {
  link.addEventListener('click', event => event.preventDefault(), { once: true });
  fireEvent.click(link);
}
async function navigate(path) {
  await act(async () => {
    window.history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}
async function openCatalog() {
  render(<StrictMode><App /></StrictMode>);
  const title = await screen.findByRole('button', { name: product.name });
  fireEvent.click(title);
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === '/api/analytics/collect')).toBe(true));
}

beforeEach(() => vi.stubGlobal('scrollTo', vi.fn()));
afterEach(() => {
  cleanup(); sessionStorage.clear(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

test('direct product load emits its canonical int64 ID once, including StrictMode', async () => {
  server(); window.history.replaceState({}, '', `/products/${product.id}?c=a`);
  const page = render(<StrictMode><App /></StrictMode>);
  await screen.findByRole('link', { name: '去商家' });
  await waitFor(() => expect(events('product_view')).toHaveLength(1));
  expect(events('product_view')[0]).toMatchObject({ standardProductId: '9223372036854775807' });
  const view = fetch.mock.calls.filter(([url]) => url === '/api/analytics/collect')
    .map(([, options]) => JSON.parse(options.body)).find(payload => payload.actions.some(action => action.name === 'product_view'));
  expect(view.channel).toBe('a');
  page.rerender(<StrictMode><App /></StrictMode>);
  fireEvent.click(screen.getByRole('button', { name: '报价排序' }));
  fireEvent.click(screen.getByRole('button', { name: '最近更新' }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('offerSort=updated'))).toBe(true));
  fireEvent.change(screen.getByLabelText('搜索商品名称、描述或规格'), { target: { value: 'private search' } });
  fireEvent.submit(screen.getByRole('form', { name: '详情查询' }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('q=private+search'))).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: 'Load next test page' }));
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('detailPage=1'))).toBe(true));
  expect(events('product_view')).toHaveLength(1);
  expect(JSON.stringify(actions())).not.toContain('private');
});

test('more quotes navigation counts one view, then route changes and cached back navigation each count a view', async () => {
  server(); await openCatalog();
  expect(events('product_view')).toHaveLength(0);
  fireEvent.click(screen.getByRole('link', { name: `更多报价：${product.name}` }));
  await waitFor(() => expect(events('product_view')).toHaveLength(1));
  expect(events('product_detail')).toEqual([expect.objectContaining({ standardProductId: product.id })]);
  await navigate('/products/43');
  await waitFor(() => expect(events('product_view')).toHaveLength(2));
  await act(async () => window.history.back());
  await waitFor(() => expect(events('product_view')).toHaveLength(3));
  expect(events('product_view').map(event => event.standardProductId)).toEqual([product.id, '43', product.id]);
});

test.each([
  ['missing product', { productStatus: 404 }, ''],
  ['failed product', { productStatus: 503 }, ''],
  ['failed quotes', { detailStatus: 503 }, ''],
  ['nonexistent pagination', { empty: true }, '?page=2'],
  ['invalid pagination', {}, '?page=0'],
  ['invalid feature route', {}, '/features/not-a-feature'],
  ['feature route for a nonmembership product', {}, '/features/individual'],
])('does not count an unsuccessful page: %s', async (_name, options, suffix) => {
  server(options); window.history.replaceState({}, '', `/products/${product.id}${suffix}`);
  render(<App />);
  await screen.findByRole('alert');
  await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
  expect(events('product_view')).toHaveLength(0);
});

test('waits for successful detail data even after product metadata has loaded', async () => {
  server(); const respond = fetch.getMockImplementation();
  let release;
  fetch.mockImplementation((url, options) => url.startsWith('/api/catalog?') && url.includes('detailKind=')
    ? new Promise(resolve => { release = () => resolve(respond(url, options)); }) : respond(url, options));
  window.history.replaceState({}, '', `/products/${product.id}`);
  render(<App />);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect(events('product_view')).toHaveLength(0);
  await act(async () => release());
  await waitFor(() => expect(events('product_view')).toHaveLength(1));
});

test('merged product redirect counts only the loaded canonical product', async () => {
  server({ merged: true }); window.history.replaceState({}, '', '/products/41');
  render(<App />);
  await waitFor(() => expect(events('product_view')).toHaveLength(1));
  expect(events('product_view')[0].standardProductId).toBe(product.id);
});

test('restoring a product from browser back-forward cache records its view on the new visit', async () => {
  server(); window.history.replaceState({}, '', `/products/${product.id}`);
  render(<App />);
  await waitFor(() => expect(events('product_view')).toHaveLength(1));
  await act(async () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false })));
  expect(events('product_view')).toHaveLength(1);
  await act(async () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  expect(events('product_view')).toHaveLength(2);
  const views = fetch.mock.calls.filter(([url]) => url === '/api/analytics/collect')
    .map(([, options]) => JSON.parse(options.body)).filter(payload => payload.actions.some(action => action.name === 'product_view'));
  expect(views[0].visitId).not.toBe(views[1].visitId);
});

test.each(['catalog', 'product', 'quote dialog', 'shop dialog'])('attributes merchant and detail interactions in %s and comparison to the standard product', async context => {
  server();
  if (context === 'product') {
    window.history.replaceState({}, '', `/products/${product.id}`); render(<App />);
    await waitFor(() => expect(events('product_view')).toHaveLength(1));
  } else {
    await openCatalog();
    if (context === 'quote dialog') fireEvent.click(screen.getByRole('button', { name: '25 条报价' }));
    if (context === 'shop dialog') {
      const rows = [];
      const stop = observeBehavior(batch => rows.push(...batch));
      fireEvent.click(screen.getByRole('button', { name: /家商铺/ }));
      fireEvent.click(await screen.findByRole('button', { name: /Private shop.*25 条报价/ }));
      stop();
      expect(rows.filter(row => row.name === 'shop_open')).toEqual([expect.objectContaining({ shopId: '7', standardProductId: product.id })]);
      expect(rows.find(row => row.name === 'shop_open')).not.toHaveProperty('productId');
    }
  }
  const link = await screen.findByRole('link', { name: '去商家' });
  expect(link).toHaveAttribute('href', 'https://private.example/buy');
  expect(events('outbound')).toHaveLength(0);
  clickLink(link);
  fireEvent.click(screen.getByRole('button', { name: /商品说明$/ }));
  fireEvent.click(screen.getByRole('button', { name: '关闭商品说明' }));
  fireEvent.click(within(link.closest('.shop-offer')).getByRole('checkbox', { name: /对比报价/ }));
  if (context === 'product') {
    fireEvent.click(screen.getByRole('button', { name: '加载更多报价' }));
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /对比报价/ })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[1]);
  }
  fireEvent.click(screen.getAllByRole('button', { name: context === 'product' ? '开始对比' : '对比（1）' })[0]);
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  clickLink(comparison.getAllByRole('link', { name: '去商家' })[0]);
  fireEvent.click(comparison.getAllByRole('button', { name: '商品说明' })[0]);
  expect(events('outbound')).toEqual([
    expect.objectContaining({ standardProductId: product.id }), expect.objectContaining({ standardProductId: product.id }),
  ]);
  expect(events('product_detail')).toHaveLength(context.endsWith('dialog') ? 3 : 2);
  expect(events('product_detail').every(event => event.standardProductId === product.id)).toBe(true);
  expect(events('product_view')).toHaveLength(context === 'product' ? 1 : 0);
});

test('modified and middle activations preserve native navigation and skip right clicks', async () => {
  server(); await openCatalog();
  const merchant = await screen.findByRole('link', { name: '去商家' });
  const more = screen.getByRole('link', { name: /更多报价/ });
  for (const link of [merchant, more]) {
    for (const options of [{ ctrlKey:true }, { metaKey:true }]) {
      link.addEventListener('click', event => event.preventDefault(), { once:true });
      fireEvent.click(link, options);
    }
    for (const button of [1,2]) expect(fireEvent(link, new MouseEvent('auxclick', { bubbles:true, cancelable:true, button }))).toBe(true);
  }
  expect(events('outbound')).toHaveLength(3);
  expect(events('product_detail')).toHaveLength(3);
  expect(location.pathname).not.toContain('/products/');
});

test('offers without standard product context stay generic, never falling back to raw offer IDs', async () => {
  server({ missingId: true }); await openCatalog();
  clickLink(await screen.findByRole('link', { name: '去商家' }));
  fireEvent.click(screen.getByRole('button', { name: '商品说明', exact: true }));
  expect(events('outbound')).toHaveLength(1);
  expect(events('product_detail')).toHaveLength(1);
  expect(actions().every(action => action.standardProductId === undefined)).toBe(true);
});

test('detail and outbound events identify the clicked quote feature on a mixed product page', async () => {
  server({ membershipKind: 'top_up_half_price' });
  window.history.replaceState({}, '', `/products/${product.id}`);
  render(<App />);
  clickLink(await screen.findByRole('link', { name: '去商家' }));
  fireEvent.click(screen.getByRole('button', { name: /商品说明$/ }));
  for (const name of ['product_detail', 'outbound']) {
    expect(events(name)).toEqual([expect.objectContaining({ standardProductId: product.id, feature: 'top_up_half_price' })]);
  }
});

test('a comparison of different standard products keeps each outbound and detail ID separate', async () => {
  server({ multiple: true }); await openCatalog();
  fireEvent.click(screen.getByRole('button', { name: other.name }));
  for (const checkbox of screen.getAllByRole('checkbox', { name: /对比报价/ })) fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: '对比（2）' }));
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  for (const link of comparison.getAllByRole('link', { name: '去商家' })) clickLink(link);
  for (const button of comparison.getAllByRole('button', { name: '商品说明' })) {
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', { name: '关闭商品说明' }));
  }
  expect(events('outbound').map(event => event.standardProductId)).toEqual([product.id, '43']);
  expect(events('product_detail').map(event => event.standardProductId)).toEqual([product.id, '43']);
  expect(events('product_view')).toHaveLength(0);
});
