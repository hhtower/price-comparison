import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App.jsx';
import { observeBehavior } from './behavior.js';

const virtual = vi.hoisted(() => ({ endReached: null, scrollToIndex: vi.fn() }));
vi.mock('react-virtuoso', () => ({ Virtuoso: ({ ref, data, itemContent, endReached, totalListHeightChanged }) => {
  virtual.endReached = endReached;
  React.useImperativeHandle(ref, () => virtual, []);
  React.useEffect(() => { totalListHeightChanged?.(data.length * 200); }, [data.length, totalListHeightChanged]);
  return <>{data.map((item, index) => <React.Fragment key={index}>{itemContent(index, item)}</React.Fragment>)}</>;
} }));

const product = { id: '42', name: 'ChatGPT Pro 100', platform: 'openai', kind: '账号与订阅' };
function mockApi({ failNext = false, sameNames = false } = {}) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input, options) => {
    const url = new URL(input, 'http://localhost');
    calls.push({ url, signal: options?.signal });
    if (url.pathname === '/api/catalog/products/42') return Response.json(product);
    if (url.pathname === '/api/catalog/facets') return Response.json({ tagFacets: [] });
    if (url.pathname === '/api/catalog') {
      const page = Number(url.searchParams.get('detailPage'));
      if (failNext && page === 1 && url.searchParams.get('detailKind') === 'offers') { failNext = false; return new Response(null, { status: 503 }); }
      const filtered = Boolean(url.searchParams.get('q') || url.searchParams.get('shopId'));
      const shop = url.searchParams.get('shopId');
      const total = shop === '12' ? 14 : filtered ? 2 : 25;
      const size = Number(url.searchParams.get('detailPageSize'));
      const entries = Array.from({ length: Math.max(0, Math.min(size, total - page * size)) }, (_, index) => {
        const id = page * size + index;
        const productId = shop && id ? `${shop}-${id}` : shop || String(id);
        return { productId, shopId: shop || String(id), shop: '商铺' + (shop || id), name: (filtered ? '筛选' : '报价') + id, settlementQuantity: 1,
          price: id + 10, currency: 'CNY', priceStatus: 'verified', priceExpiresAt: '2099-01-01T00:00:00Z', tags: [] };
      });
      if (sameNames) {
        const grouped = url.searchParams.get('groupByName') === 'true';
        const quotes = entries.map(offer => ({ ...offer, name: '同名套餐', productId: String(Number(offer.productId) + 1) }));
        const values = grouped ? [{ ...quotes[0], displayName: '展示套餐', sameNameCount: 8 }] : quotes.slice(0, 8 - page * size);
        return Response.json({ items: [{ ...product, productCount: 8, detail: { entries: values, total: grouped ? 1 : 8 } }] });
      }
      const values = url.searchParams.get('detailKind') === 'shops' ? entries.map(offer => ({ key: offer.shopId, name: offer.shop, count: offer.shopId === '12' ? 14 : 1, offer })) : entries;
      return Response.json({ items: [{ ...product, minPrice: '10.00', offers: [], detail: { page, pageSize: size, entries: values, total } }] });
    }
    return new Response(null, { status: 204 });
  }));
  window.history.replaceState({}, '', '/products/42');
  return calls;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('compact product page hides site navigation and appends quotes until all are loaded', async () => {
  const calls = mockApi(); render(<App />);
  await screen.findByText('报价0');
  expect(screen.queryByRole('link', { name: '检测工具' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '提交商铺' })).not.toBeInTheDocument();
  expect(screen.queryByText(/本站展示第三方/)).not.toBeInTheDocument();
  expect(screen.queryByRole('navigation', { name: '报价分页' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '下一页报价' })).not.toBeInTheDocument();
  expect(screen.queryByText('第1页')).not.toBeInTheDocument();
  const controls = document.querySelector('.product-detail-controls');
  expect(controls).toContainElement(screen.getByRole('heading', { level: 1, name: product.name }));
  const toolbar = document.querySelector('.product-page-details > .detail-query-panel');
  expect(toolbar).toContainElement(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' }));
  expect(toolbar).not.toContainElement(controls);
  expect(toolbar).toContainElement(screen.getByRole('group', { name: '报价视图' }));
  expect(screen.queryByRole('button', { name: '重置' })).toBeNull();
  expect(controls.querySelector('.dialog-header')).toBeNull();
  expect(controls).toContainElement(screen.getByRole('button', { name: '官网正价参考' }));
  expect(controls.querySelector('.product-platform-icon')).toHaveAttribute('alt', '');
  expect(screen.getByRole('button', { name: '全部报价' })).toHaveTextContent('全部报价25');
  expect(document.querySelector('.shop-offer .product-platform-icon')).toBeNull();
  expect(calls.some(({ url }) => url.pathname === '/api/catalog/coverage')).toBe(false);
  await act(async () => virtual.endReached());
  await screen.findByText('报价12');
  expect(screen.getByText('报价0')).toBeInTheDocument();
  await act(async () => virtual.endReached());
  await screen.findByText('报价24');
  await screen.findByText('已显示全部 25 条报价');
  await act(async () => virtual.endReached());
  expect(calls.filter(({ url }) => url.searchParams.has('detailKind')).map(({ url }) => url.searchParams.get('detailPage'))).toEqual(['0', '1', '2']);
});

test('filtering resets continuous results and keeps filters in the URL', async () => {
  const calls = mockApi(); render(<App />);
  await screen.findByText('报价0');
  await act(async () => virtual.endReached());
  await screen.findByText('报价12');
  fireEvent.change(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' }), { target: { value: '筛选' } });
  fireEvent.submit(screen.getByRole('form', { name: '详情查询' }));
  await screen.findByText('筛选0');
  expect(screen.queryByText('报价12')).not.toBeInTheDocument();
  expect(calls.filter(({ url }) => url.pathname === '/api/catalog').at(-1).url.searchParams.get('detailPage')).toBe('0');
  expect(new URLSearchParams(window.location.search).get('q')).toBe('筛选');
  expect(new URLSearchParams(window.location.search).has('detailPage')).toBe(false);
});

test('detail queries reserve the summary height until the viewport width changes', async () => {
  mockApi(); render(<App />);
  await screen.findByText('报价0');
  const header = document.querySelector('.product-detail-controls');
  vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ height: 129, bottom: 129 });
  fireEvent.change(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' }), { target: { value: '筛选' } });
  fireEvent.submit(screen.getByRole('form', { name: '详情查询' }));
  await screen.findByText('筛选0');
  expect(screen.getByRole('button', { name: '重置' })).toBeEnabled();
  fireEvent.resize(window);
  expect(header.style.getPropertyValue('--summary-height')).toBe('129px');
  vi.stubGlobal('innerWidth', 390);
  fireEvent.resize(window);
  expect(header.style.getPropertyValue('--summary-height')).toBe('');
});

test('filter popover tracks available viewport space while scrolling and resizing', async () => {
  mockApi(); render(<App />);
  await screen.findByText('报价0');
  const toolbar = screen.getByRole('form', { name: '详情查询' }).parentElement;
  let bottom = 240;
  vi.spyOn(toolbar, 'getBoundingClientRect').mockImplementation(() => ({ top: 180, bottom }));
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  expect(toolbar.style.getPropertyValue('--detail-filter-top')).toBe('240px');
  bottom = 200;
  fireEvent.scroll(window);
  expect(toolbar.style.getPropertyValue('--detail-filter-top')).toBe('200px');
  bottom = 220;
  fireEvent.resize(window);
  expect(toolbar.style.getPropertyValue('--detail-filter-top')).toBe('220px');
  fireEvent.keyDown(toolbar, { key: 'Escape' });
  bottom = 100;
  fireEvent.resize(window);
  expect(toolbar.style.getPropertyValue('--detail-filter-top')).toBe('220px');
});

test('a failed next batch keeps loaded quotes and can retry the same batch', async () => {
  const calls = mockApi({ failNext: true }); render(<App />);
  await screen.findByText('报价0');
  await act(async () => virtual.endReached());
  await screen.findByText('更多报价加载失败');
  expect(screen.getByText('报价0')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '重试加载', exact: true }));
  await screen.findByText('报价12');
  expect(screen.getByText('报价0')).toBeInTheDocument();
  expect(calls.filter(({ url }) => url.searchParams.get('detailPage') === '1')).toHaveLength(2);
});

test('detail Enter searches immediately once and keeps applied price filters when sorting', async () => {
  const calls = mockApi(); render(<App />);
  await screen.findByText('报价0');
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  fireEvent.change(await screen.findByRole('spinbutton', { name: '最低价格' }), { target: { value: '10' } });
  fireEvent.change(screen.getByRole('spinbutton', { name: '最高价格' }), { target: { value: '20' } });
  expect(calls.filter(({ url }) => url.searchParams.has('priceMin'))).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '应用筛选（1）' }));
  await screen.findByRole('button', { name: '筛选（1）' });
  fireEvent.change(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' }), { target: { value: '筛选' } });
  await act(async () => fireEvent.submit(screen.getByRole('form', { name: '详情查询' })));
  expect(calls.some(({ url }) => url.searchParams.get('q') === '筛选')).toBe(true);
  await act(async () => new Promise(resolve => setTimeout(resolve, 300)));
  expect(calls.filter(({ url }) => url.searchParams.get('q') === '筛选').map(({ url }) => url.pathname).sort())
    .toEqual(['/api/catalog', '/api/catalog/products/42/price-history']);
  const trigger = screen.getByRole('button', { name: '报价排序' });
  expect(trigger).toHaveTextContent('价格从低到高');
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: '最近更新' }));
  expect(trigger).toHaveTextContent('最近更新');
  expect(trigger).toHaveFocus();
  await waitFor(() => expect(calls.at(-1).url.searchParams.get('offerSort')).toBe('updated'));
  expect(calls.at(-1).url.searchParams.get('priceMin')).toBe('10');
  expect(calls.at(-1).url.searchParams.get('priceMax')).toBe('20');
  expect(new URLSearchParams(window.location.search).get('priceMin')).toBe('10');
});

test.each(['desktop', 'mobile'])('%s sorting shows the current choice, dismisses and preserves the shop view', async mode => {
  mockApi();
  vi.stubGlobal('matchMedia', () => ({ matches: mode === 'desktop', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  window.history.replaceState({}, '', '/products/42?detailKind=shops&offerSort=sales');
  render(<App />);
  await screen.findByText('商铺0');
  const trigger = screen.getByRole('button', { name: '报价排序' });
  expect(trigger.textContent).toBe(mode === 'desktop' ? '销量优先' : '');
  fireEvent.click(trigger);
  expect(screen.getByRole('button', { name: '销量优先' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyDown(screen.getByRole('button', { name: '最近更新' }), { key: 'Escape' });
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trigger);
  fireEvent.pointerDown(document.body);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: '价格从高到低' }));
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await waitFor(() => expect(new URLSearchParams(window.location.search).get('offerSort')).toBe('priceDesc'));
  expect(new URLSearchParams(window.location.search).get('detailKind')).toBe('shops');
});

test('old page bookmarks start from the first batch while keeping search and sort', async () => {
  const calls = mockApi();
  window.history.replaceState({}, '', '/products/42?detailPage=4&q=筛选&offerSort=updated');
  render(<App />);
  await screen.findByText('筛选0');
  await waitFor(() => expect(calls.some(({ url }) => url.searchParams.get('detailPage') === '0')).toBe(true));
  expect(screen.getByRole('button', { name: '报价排序' })).toHaveTextContent('最近更新');
});

test('crawlable quote page starts at the requested batch and resets pagination on search', async () => {
  const calls = mockApi();
  window.history.replaceState({}, '', '/products/42?page=2');
  render(<App />);
  await screen.findByText('报价12');
  expect(screen.queryByText('报价0')).not.toBeInTheDocument();
  expect(calls.find(({ url }) => url.searchParams.has('detailKind')).url.searchParams.get('detailPage')).toBe('1');
  expect(document.querySelector('link[rel="canonical"]').href).toBe('https://price.yufu.pub/products/42?page=2');
  expect(screen.queryByRole('link', { name: '上一页报价' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '下一页报价' })).not.toBeInTheDocument();
  await act(async () => virtual.endReached());
  await screen.findByText('报价24');
  expect(screen.getByText('已显示本页起的全部 13 条报价')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' }), { target: { value: '筛选' } });
  fireEvent.submit(screen.getByRole('form', { name: '详情查询' }));
  await screen.findByText('筛选0');
  expect(new URLSearchParams(window.location.search).has('page')).toBe(false);
  expect(document.querySelector('link[rel="canonical"]').href).toBe('https://price.yufu.pub/products/42');
});

test('canonical first product page ignores saved newcomer mode unless explicitly requested', async () => {
  const calls = mockApi();
  localStorage.setItem('catalog-browsing-mode', 'newcomer');
  render(<App />);
  await screen.findByText('报价0');
  expect(calls.find(({ url }) => url.searchParams.has('detailKind')).url.searchParams.get('newcomer')).toBe('false');
  expect(screen.queryByRole('navigation', { name: '报价分页' })).not.toBeInTheDocument();
});

test.each(['0', '-1', 'abc', '1.5', '4', '2&page=3'])('invalid or missing quote page %s stays a noindex error after rendering', async page => {
  mockApi();
  window.history.replaceState({}, '', '/products/42?page=' + page);
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '商品分页不存在' });
  expect(document.querySelector('meta[name="robots"]').content).toContain('noindex');
  expect(document.querySelector('#page-structured-data')).toBeNull();
  expect(screen.queryByRole('heading', { level: 1, name: product.name })).not.toBeInTheDocument();
  expect(new URLSearchParams(window.location.search).get('page')).toBe(page.split('&')[0]);
});

test('an out-of-range page keeps its noindex error when a visibility refresh fails', async () => {
  mockApi();
  const base = globalThis.fetch;
  let failRefresh = false;
  let resolveRefresh;
  globalThis.fetch = vi.fn((input, options) => {
    if (failRefresh && new URL(input, 'http://localhost').pathname === '/api/catalog') {
      return new Promise(resolve => { resolveRefresh = resolve; });
    }
    return base(input, options);
  });
  window.history.replaceState({}, '', '/products/42?page=4');
  render(<App />);
  await screen.findByRole('heading', { name: '商品分页不存在' });
  failRefresh = true;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(resolveRefresh).toBeTypeOf('function');
  await act(async () => resolveRefresh(new Response(null, { status: 503 })));
  expect(screen.getByRole('heading', { name: '商品分页不存在' })).toBeInTheDocument();
  expect(document.querySelector('meta[name="robots"]').content).toContain('noindex');
});

test.each(['offers', 'shops'])('one-click reset keeps the current %s scope and removes URL filters immediately', async kind => {
  const calls = mockApi();
  const params = new URLSearchParams({ q: '筛选', priceMin: '10', priceMax: '20', warrantyDaysMin: '30',
    tag: JSON.stringify({ name: 'access', value: 'dedicated' }), offerSort: 'updated', detailKind: kind });
  if (kind === 'offers') params.set('shopId', '7');
  window.history.replaceState({}, '', '/products/42?' + params);
  render(<App />);
  await screen.findByText(kind === 'shops' ? '商铺0' : '筛选0');
  fireEvent.change(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' }), { target: { value: '待执行搜索' } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '重置', exact: true })));
  const result = new URLSearchParams(window.location.search);
  for (const key of ['q', 'priceMin', 'priceMax', 'tag', 'warrantyDaysMin']) expect(result.has(key)).toBe(false);
  expect(result.get('offerSort')).toBe('price');
  expect(result.get('detailKind')).toBe(kind);
  expect(result.get('shopId')).toBe(kind === 'offers' ? '7' : null);
  expect(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' })).toHaveValue('');
  expect(screen.getByRole('button', { name: '筛选', exact: true })).toBeInTheDocument();
  await act(async () => new Promise(resolve => setTimeout(resolve, 300)));
  expect(calls.some(({ url }) => url.searchParams.get('q') === '待执行搜索')).toBe(false);
  expect(calls.filter(({ url }) => url.pathname === '/api/catalog').at(-1).url.searchParams.get('detailPage')).toBe('0');
});

test('applying an unchanged query does not leave a scroll reset pending for the next batch', async () => {
  mockApi();
  const scrollTo = vi.fn(); vi.stubGlobal('scrollTo', scrollTo);
  render(<App />);
  await screen.findByText('报价0');
  fireEvent.submit(screen.getByRole('form', { name: '详情查询' }));
  scrollTo.mockClear();
  await act(async () => virtual.endReached());
  await screen.findByText('报价12');
  expect(scrollTo).not.toHaveBeenCalled();
});

test('all quotes group same names by default and expand across shops without changing the view', async ({ onTestFinished }) => {
  const events = [];
  const stop = observeBehavior(rows => events.push(...rows));
  onTestFinished(stop);
  const calls = mockApi({ sameNames: true });
  window.history.replaceState({}, '', '/products/42?offerSort=sales&priceMax=30');
  render(<App />);
  const toggle = await screen.findByRole('button', { name: '展示套餐，另有 7 条同名报价' });
  expect(screen.getByRole('button', { name: '全部报价' })).toHaveTextContent('全部报价8');
  expect(screen.getByRole('group', { name: '报价视图' }).querySelectorAll('button')).toHaveLength(2);
  expect(screen.queryByText('商铺1')).toBeNull();
  const before = window.location.href;
  fireEvent.click(toggle);
  await screen.findByText('商铺5');
  expect(screen.getAllByText('商铺0')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '加载更多同名报价' }));
  await screen.findByText('商铺7');
  stop();
  expect(events.filter(row => row.control === 'same_more').map(row => [row.name,row.standardProductId,row.productId,row.shopId]))
    .toEqual([['click','42','1',undefined],['success','42','1',undefined]]);
  expect(document.querySelectorAll('.quote-row')).toHaveLength(8);
  const pages = calls.map(({ url }) => url.searchParams).filter(params => params.get('sameNameAs') === '1');
  expect(pages.map(params => params.get('detailPage'))).toEqual(['0', '1']);
  expect(pages.every(params => !params.has('groupByName') && !params.has('shopId') && params.get('offerSort') === 'sales' && params.get('priceMax') === '30')).toBe(true);
  expect(screen.getAllByText('同名套餐')).toHaveLength(7);
  fireEvent.click(screen.getByRole('button', { name: '展示套餐，收起' }));
  expect(screen.queryByText('商铺1')).toBeNull();
  expect(window.location.href).toBe(before);
});

test('shop expansion preserves the list and scroll position and pages through distinct additional quotes', async ({ onTestFinished }) => {
  const events = [];
  const stop = observeBehavior(rows => events.push(...rows));
  onTestFinished(stop);
  const calls = mockApi();
  const scrollTo = vi.fn(); vi.stubGlobal('scrollTo', scrollTo);
  render(<App />);
  await screen.findByText('报价0');
  fireEvent.click(screen.getByRole('button', { name: '按商铺', exact: true }));
  await screen.findByText('商铺0');
  await act(async () => virtual.endReached());
  await screen.findByText('商铺12');
  const before = calls.filter(({ url }) => url.searchParams.get('detailKind') === 'shops').length;
  const url = window.location.href;
  const toggle = screen.getByRole('button', { name: /商铺12.*另有 13 条报价/ });
  expect(screen.queryByText('共 14 条报价')).toBeNull();
  expect(document.querySelector('.single-minimum')).toHaveTextContent('¥10 起');
  scrollTo.mockClear();
  toggle.focus();
  fireEvent.click(toggle);
  await screen.findByText('筛选1');
  expect(screen.queryByText('筛选0')).toBeNull();
  expect(screen.getByText('报价12')).toBeVisible();
  const collapse = screen.getByRole('button', { name: '商铺12，收起' });
  expect(collapse).toHaveAttribute('aria-expanded', 'true');
  expect(collapse).toHaveFocus();
  expect(collapse.closest('header')).toHaveTextContent('商铺12共 14 条报价');
  const group = screen.getByRole('group', { name: '商铺12的报价' });
  expect(group).toContainElement(screen.getByText('报价12'));
  expect(group).toContainElement(screen.getByText('筛选1'));
  expect(screen.getAllByText('商铺12')).toHaveLength(1);
  expect(screen.queryByText('筛选13')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '加载更多店内报价' }));
  await screen.findByText('筛选11');
  fireEvent.click(screen.getByRole('button', { name: '加载更多店内报价' }));
  await screen.findByText('筛选13');
  expect(screen.queryByRole('button', { name: '加载更多店内报价' })).toBeNull();
  stop();
  expect(events.filter(row => row.control === 'shop_more' && row.shopId === '12').map(row => row.name))
    .toEqual(['click','success','click','success']);
  fireEvent.click(collapse);
  expect(screen.queryByText('筛选1')).toBeNull();
  expect(screen.queryByText('共 14 条报价')).toBeNull();
  const restored = screen.getByRole('button', { name: /商铺12.*另有 13 条报价/ });
  expect(restored).toHaveAttribute('aria-expanded', 'false');
  expect(restored).toHaveFocus();
  expect(window.location.href).toBe(url);
  expect(scrollTo).not.toHaveBeenCalled();
  expect(calls.filter(({ url }) => url.searchParams.get('detailKind') === 'shops')).toHaveLength(before);
});

test.each([
  { groupTop: -1000, headingTop: 76, pinned: true },
  { groupTop: 652, headingTop: 652, pinned: false },
  { groupTop: 76, headingTop: 76, pinned: false },
  { groupTop: -1000, headingTop: 54, pinned: false }
])('collapsing a shop only scrolls when pinned (group $groupTop, heading $headingTop)', async ({ groupTop, headingTop, pinned }) => {
  mockApi();
  window.history.replaceState({}, '', '/products/42?detailKind=shops&page=2');
  const scrollTo = vi.fn(); vi.stubGlobal('scrollTo', scrollTo);
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: /商铺12.*另有 13 条报价/ }));
  await screen.findByText('筛选1');
  const collapse = screen.getByRole('button', { name: '商铺12，收起' });
  vi.spyOn(document.querySelector('.detail-query-panel'), 'getBoundingClientRect').mockReturnValue({ bottom: 76 });
  vi.spyOn(collapse.closest('header'), 'getBoundingClientRect').mockReturnValue({ top: headingTop });
  vi.spyOn(collapse.closest('.shop-group'), 'getBoundingClientRect').mockReturnValue({ top: groupTop });
  virtual.scrollToIndex.mockClear();
  scrollTo.mockClear();
  fireEvent.click(collapse);
  expect(scrollTo).not.toHaveBeenCalled();
  if (pinned) expect(virtual.scrollToIndex).toHaveBeenCalledWith({ index: 0, align: 'start', offset: -76 });
  else expect(virtual.scrollToIndex).not.toHaveBeenCalled();
});

test('retrying a failed shop page keeps the existing quotes and sorting within the group', async () => {
  const calls = mockApi({ failNext: true });
  window.history.replaceState({}, '', '/products/42?detailKind=shops&offerSort=sales&page=2');
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: /商铺12.*另有 13 条报价/ }));
  await screen.findByText('筛选1');
  fireEvent.click(screen.getByRole('button', { name: '加载更多店内报价' }));
  await screen.findByRole('alert');
  expect(screen.getByText('筛选1')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('筛选11');
  const pages = calls.map(call => call.url.searchParams).filter(params => params.get('shopId') === '12');
  expect(pages.map(params => params.get('detailPage'))).toEqual(['0', '1', '1']);
  expect(pages.every(params => params.get('offerSort') === 'sales')).toBe(true);
});

test('changing filters cancels a pending batch and discards its old results', async () => {
  const calls = mockApi();
  const base = globalThis.fetch;
  let pendingSignal;
  globalThis.fetch = vi.fn((input, options) => {
    const url = new URL(input, 'http://localhost');
    if (url.searchParams.get('detailPage') === '1' && !url.searchParams.get('q')) {
      pendingSignal = options.signal;
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
    }
    return base(input, options);
  });
  render(<App />);
  await screen.findByText('报价0');
  await act(async () => virtual.endReached());
  expect(pendingSignal.aborted).toBe(false);
  fireEvent.change(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' }), { target: { value: '筛选' } });
  fireEvent.submit(screen.getByRole('form', { name: '详情查询' }));
  await screen.findByText('筛选0');
  expect(pendingSignal.aborted).toBe(true);
  expect(screen.queryByText('报价0')).not.toBeInTheDocument();
  expect(calls.at(-1).url.searchParams.get('detailPage')).toBe('0');
});

test.each([false, true])('visibility refresh rechecks every batch; only a withdrawn price disappears (withdrawn=%s)', async withdrawn => {
  mockApi();
  const base = globalThis.fetch;
  let expired = false;
  const pages = [];
  globalThis.fetch = vi.fn(async (input, options) => {
    const response = await base(input, options);
    const url = new URL(input, 'http://localhost');
    if (url.pathname !== '/api/catalog') return response;
    pages.push(Number(url.searchParams.get('detailPage')));
    const data = await response.json();
    if (expired) for (const offer of data.items[0].detail.entries) {
      offer.priceExpiresAt = '2000-01-01T00:00:00Z';
      if (withdrawn) { offer.price = null; offer.priceStatus = 'unverified'; }
    }
    return Response.json(data);
  });
  render(<App />);
  await screen.findByText('报价0');
  await act(async () => virtual.endReached());
  await screen.findByText('报价12');
  expect(screen.getByText('¥22')).toBeInTheDocument();
  expired = true;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await waitFor(() => expect(pages).toEqual([0, 1, 0, 1]));
  if (withdrawn) {
    await waitFor(() => expect(screen.queryByText('¥22')).not.toBeInTheDocument());
    expect(document.querySelector('.quote-price.best')).toBeNull();
  } else {
    expect(screen.getByText('¥22')).toBeInTheDocument();
    expect(document.querySelector('.quote-price.best')).toHaveTextContent('¥10');
  }
});
