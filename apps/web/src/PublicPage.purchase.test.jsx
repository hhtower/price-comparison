import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App.jsx';
import { QuotePlatformContext } from './PublicPage.jsx';

const measurement = vi.hoisted(() => ({ automatic: true, callback: null }));
vi.mock('react-virtuoso', () => ({ Virtuoso: ({ data, itemContent, totalListHeightChanged }) => {
  React.useEffect(() => { measurement.callback = totalListHeightChanged; if (measurement.automatic) totalListHeightChanged?.(data.length * 500); }, [totalListHeightChanged, data.length]);
  return <>{data.map((item, index) => <React.Fragment key={item.key || item.id}>{itemContent(index, item)}</React.Fragment>)}</>;
} }));
const product = { id: '42', name: 'Codex 手机接码', platform: 'openai', kind: '手机接码' };
const quote = { productId: '9', shop: '示例店', name: '接码服务', spec: '月付 · 已接码 · 质保30天', price: '12.50', listedPrice: '9.00', currency: 'CNY',
  priceStatus: 'verified', priceVerifiedAt: new Date().toISOString(), priceExpiresAt: new Date(Date.now() + 3600000).toISOString(),
  inventoryExpiresAt: new Date(Date.now() + 3600000).toISOString(), paymentMethod: '支付宝', productUrl: 'https://example.com/buy', tags: [], capturedAt: new Date().toISOString() };
function mockApi({ pair = false, offerName = quote.name, displayName, secondTags, status = 200, merged = false, expires = false, inventoryExpiresAt = quote.inventoryExpiresAt, priceStatus = quote.priceStatus, tags = [], membershipKind, merchantMinimum, settlementQuantity, settlementTotalAmount, paymentMethod = quote.paymentMethod, price = quote.price, listedPrice = quote.listedPrice, facets = [{ name: 'bulk_purchase', value: 'supported' }], products = [product, { id: '43', name: 'Claude Max 20x', platform: 'anthropic', kind: '账号与订阅' }] } = {}) {
  let reads = 0;
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async input => {
    const url = new URL(input, 'http://localhost'); calls.push(url);
    if (url.pathname === '/api/catalog/products') return Response.json({ items: products });
    if (url.pathname.endsWith('/price-history')) return Response.json({ currency: 'CNY', days: 30, points: [] });
    if (url.pathname.startsWith('/api/catalog/products/')) return Response.json(merged && url.pathname.endsWith('/41') ? { ...product, id: '41', mergedIntoId: '42' } : product, { status });
    if (url.pathname === '/api/catalog/facets') return Response.json({ tagFacets: facets });
    if (url.pathname === '/api/catalog') {
      reads++;
      if (url.searchParams.has('detailKind') && url.searchParams.get('standardProductId') !== product.id) return Response.json({ error: 'standardProductId required for detail' }, { status: 400 });
      const offer = expires ? { ...quote, inventoryExpiresAt, priceExpiresAt: new Date(Date.now() + (reads === 1 ? 200 : -1)).toISOString() } : { ...quote, name: offerName, displayName, inventoryExpiresAt, priceStatus, tags, membershipKind, merchantMinimum, settlementQuantity, settlementTotalAmount, price, listedPrice, paymentMethod };
      const minPrice = priceStatus === 'verified' && !(settlementQuantity > 1 || merchantMinimum > 1) ? price : pair ? '35' : null;
      return Response.json({ nextExpiryAt: expires && reads === 1 ? offer.priceExpiresAt : offer.inventoryExpiresAt, total: 1, platformFacets: ['openai', 'anthropic'], items: [{ ...product, offers: [offer, { ...quote, inventoryExpiresAt, tags: secondTags, productId: '10', price: '18.00', listedPrice: '18.00', priceStatus: 'estimated', paymentMethod: '支付价（预估：售价）' }], minPrice, productCount: 25, shopCount: 2,
        ...(url.searchParams.has('detailKind') ? { detail: { kind: url.searchParams.get('detailKind'), page: Number(url.searchParams.get('detailPage')),
          pageSize: Number(url.searchParams.get('detailPageSize')), commonPrice: pair ? ['18.00', '29.50'] : null,
          entries: pair ? [offer, { ...quote, name: '另一报价', productId: '11', price: '35', productUrl: null }] : [offer], total: 25 } } : {}) }] });
    }
    return new Response(null, { status: 204 });
  }));
  return calls;
}
function openComparison() {
  if (window.location.pathname === '/') {
    fireEvent.click(screen.getAllByRole('button', { name: '对比（1）' })[0]);
    return;
  }
  expect(screen.getByRole('button', { name: '再选一条' })).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: /对比报价 另一报价/ }));
  fireEvent.click(screen.getByRole('button', { name: '开始对比' }));
}

async function renderWithOffers() {
  const result = render(<App />);
  if (window.location.pathname === '/') {
    fireEvent.click(await screen.findByRole('button', { name: product.name }));
  }
  return result;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });
beforeEach(() => { vi.stubGlobal('scrollTo', vi.fn()); measurement.automatic = true; measurement.callback = null; });

test('estimated payment prices visibly identify their assumption while remaining available for comparison', async () => {
  mockApi({priceStatus:'estimated',listedPrice:'12.50',paymentMethod:'支付价（预估：售价）'}); await renderWithOffers();
  expect((await screen.findAllByText('预估')).length).toBeGreaterThan(0);
  expect(screen.getAllByLabelText(/预估价.*预估.*售价/).length).toBeGreaterThan(0);
  expect(screen.getAllByText('¥12.5').length).toBeGreaterThan(0);
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]);
  fireEvent.click(screen.getAllByRole('button', { name: '对比（1）' })[0]);
  expect(within(screen.getByRole('dialog', { name: '报价对比' })).getByText('预估')).toBeInTheDocument();
});

test('verified prices ignore estimate words in payment labels', async () => {
  mockApi({ priceStatus: 'verified', paymentMethod: '支付宝（预估手续费已核实）' });
  await renderWithOffers();
  const price = screen.getAllByLabelText(/结算价.*预估手续费已核实/)[0];
  expect(price.closest('.offer-price').querySelector('.price-estimate')).toBeNull();
  expect(screen.queryByLabelText('预估价')).not.toBeInTheDocument();
});

test.each(['/', '/products/42'])('observed quotes with no expiry remain visible and comparable on %s', async path => {
  window.history.replaceState({}, '', path);
  mockApi({ pair: true, inventoryExpiresAt: null }); await renderWithOffers();
  await screen.findAllByText('¥12.5');
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]);
  openComparison();
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  expect(comparison.getByText('¥12.5')).toBeInTheDocument();
  expect(comparison.getByRole('link', { name: '去商家' })).toHaveAttribute('rel', 'nofollow noreferrer');
});

test.each(['/', '/products/42'])('elapsed quote and stock deadlines never remove listings or trigger SQL rereads on %s', async path => {
  window.history.replaceState({}, '', path);
  const calls = mockApi({ pair: true, expires: true, inventoryExpiresAt: new Date(Date.now() + 200).toISOString() });
  await renderWithOffers(); await screen.findAllByText('¥12.5');
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]);
  openComparison();
  const before = calls.filter(url => url.pathname === '/api/catalog').length;
  await act(async () => new Promise(resolve => setTimeout(resolve, 250)));
  expect(screen.getAllByText('¥12.5').length).toBeGreaterThan(0);
  expect(within(screen.getByRole('dialog', { name: '报价对比' })).getByRole('link', { name: '去商家' })).toBeInTheDocument();
  expect(calls.filter(url => url.pathname === '/api/catalog')).toHaveLength(before);
});

test('hides empty aggregate history and keeps individual history available on demand', async () => {
  const calls = mockApi(); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  expect(screen.queryByRole('region', { name: '商品价格历史' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /价格历史/ })).not.toBeInTheDocument();
  expect(calls.some(url => url.pathname.endsWith('/price-history'))).toBe(false);
  const title = screen.getByRole('button', { name: product.name });
  if (title.getAttribute('aria-expanded') !== 'true') fireEvent.click(title);
  fireEvent.click(within(title.closest('article')).getByRole('link', { name: `更多报价：${product.name}` }));
  await waitFor(() => expect(calls.some(url => url.pathname.endsWith('/price-history'))).toBe(true));
  await waitFor(() => expect(screen.queryByRole('region', { name: '商品价格历史' })).toBeNull());
  expect(screen.getByRole('region', { name: '商家报价价格历史' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /价格历史/ }));
  expect(await within(screen.getByRole('region', { name: '商家报价价格历史' })).findByText('近30天暂无价格记录')).toBeInTheDocument();
});

test('aggregate history keeps shop, literal keyword and price range in sync with the detail query', async () => {
  window.history.replaceState({}, '', '/products/42?shopId=7&q=云盘&priceMin=5&priceMax=20');
  const calls = mockApi();
  await renderWithOffers();
  await waitFor(() => expect(calls.some(url => url.pathname.endsWith('/price-history'))).toBe(true));
  const params = calls.find(url => url.pathname.endsWith('/price-history')).searchParams;
  expect(Object.fromEntries(params)).toMatchObject({ shopId: '7', q: '云盘', priceMin: '5', priceMax: '20' });
});

test('removing the checkout filter expands both quotes and history without changing quantity', async () => {
  const checkoutKey = 'a'.repeat(64);
  window.history.replaceState({}, '', `/products/42?quantity=1&checkoutKey=${checkoutKey}`);
  const calls = mockApi();
  await renderWithOffers();
  const latest = path => calls.filter(url => url.pathname.endsWith(path)).at(-1)?.searchParams;
  await waitFor(() => expect(latest('/price-history')?.get('checkoutKey')).toBe(checkoutKey));
  expect(latest('/catalog').get('checkoutKey')).toBe(checkoutKey);
  fireEvent.click(screen.getByRole('button', { name: /仅看相同规格/ }));
  await waitFor(() => expect(latest('/catalog').has('checkoutKey')).toBe(false));
  expect(latest('/price-history').has('checkoutKey')).toBe(false);
  expect(latest('/catalog').get('quantity')).toBe('1');
  expect(window.location.search).not.toContain('checkoutKey');
});

test.each([
  ['verified', '12', '标价 ¥12'],
  ['estimated', '9.00', '标价 ¥9'],
  ['verified', '12.5', null],
  ['estimated', null, null],
])('quote cards show distinct list prices inline for %s with list price %s', async (priceStatus, listedPrice, expected) => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ paymentMethod: '支付宝-2%手续费', priceStatus, settlementQuantity: 1, listedPrice });
  await renderWithOffers();
  const card = await screen.findByRole('article');
  if (expected) expect(within(card).getByText(expected)).toBeVisible();
  else expect(card.querySelector('.offer-listed-price')).toBeNull();
  const minimum = document.querySelector('.single-minimum');
  expect(minimum).toHaveTextContent(priceStatus === 'estimated' ? '暂无实测价' : '¥12.5 起');
  const price = card.querySelector('.quote-price');
  expect(price).not.toHaveTextContent(/单件实测|与标价一致|ⓘ/);
  expect(within(price).getByRole('img', { name: '支付宝' })).toBeVisible();
  expect(within(price).getByText('2%')).toBeVisible();
  expect(Boolean(within(price).queryByText('预估'))).toBe(priceStatus === 'estimated');
  const amount = within(price).getByText('¥12.5');
  expect(amount.closest('button')).toBeNull();
  fireEvent.pointerEnter(amount, { pointerType: 'mouse' });
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(amount.closest('[title]')).toBeNull();
  fireEvent.click(amount);
  expect(screen.queryByRole('tooltip')).toBeNull();
});

test('header uses the verified minimum and common range even when the first quote is estimated', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ priceStatus: 'estimated', settlementQuantity: 1, pair: true });
  await renderWithOffers();
  const header = (await screen.findByRole('heading', { level: 1 })).closest('header');
  const common = await within(header).findByText('常见价');
  expect(within(common).getByText('¥18 – ¥29.5')).toBeVisible();
  expect(header.querySelector('.single-minimum')).toHaveTextContent('¥35 起');
  expect(within(header).queryByRole('button', { name: '预估' })).toBeNull();
});

test('open quote hints follow the space below the sticky toolbar while scrolling', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ priceStatus: 'estimated' });
  await renderWithOffers();
  const estimate = within(await screen.findByRole('article')).getByRole('button', { name: '预估' });
  const toolbar = document.querySelector('.detail-query-panel');
  vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue({ bottom: 76 });
  fireEvent.focus(estimate);
  const hint = screen.getByRole('tooltip');
  Object.defineProperty(hint, 'offsetParent', { value: estimate.parentElement });
  Object.defineProperty(hint, 'offsetHeight', { value: 60 });
  const position = vi.spyOn(estimate.parentElement, 'getBoundingClientRect');
  position.mockReturnValue({ top: 110, bottom: 134 });
  fireEvent.scroll(window);
  expect(hint).toHaveAttribute('data-below');
  position.mockReturnValue({ top: 250, bottom: 274 });
  fireEvent.scroll(window);
  expect(hint).not.toHaveAttribute('data-below');
  fireEvent.blur(estimate);
  position.mockClear();
  fireEvent.scroll(window);
  expect(position).not.toHaveBeenCalled();
});

test.each([
  ['支付宝支付', '支付宝', '≈4.17%'],
  ['微信支付', '微信支付', '≈4.17%'],
  ['微信支付', '微信支付', '', { price: '12' }, '结算价与标价一致'],
  ['微信支付', '微信支付', '', { price: '1000.01', listedPrice: '1000' }, '价差不足 0.01%'],
  ['支付宝-无手续费', '支付宝', '', {}, '免手续费'],
  ['支付价（预估：网页渠道 微信支付 0.00%）', '微信支付', '', {}, '免手续费'],
  ['支付宝(手续费5%)', '支付宝', '5%'],
  ['支付宝', '支付宝', '—', { settlementQuantity: 2 }],
  ['微信', '微信支付', '—', { listedPrice: '0' }],
  ['微信', '微信支付', '—', { priceStatus: 'estimated' }],
  ['支付价（预估：网页渠道 微信支付 6%）', '微信支付', '6%', { priceStatus: 'estimated' }, '手续费 6%'],
  ['支付价（预估：网页渠道 支付宝【6%】 2.5%）', '支付宝', '2.5%'],
  ['支付价（预估：售价加6%手续费）', '费用明细', '6%', { priceStatus: 'estimated' }, '预估手续费 6%'],
  ['USDT-bep20', 'USDT', '≈4.17%'],
  ['USDT(TRC20)', 'USDT', '≈4.17%'],
  ['USDT 汇率折算（预估：含6%手续费）', 'USDT', '6%', { priceStatus: 'estimated' }, '预估手续费 6%'],
  ['USD 汇率折算（预估：含6%手续费）', '费用明细', '6%', { priceStatus: 'estimated' }, '预估手续费 6%'],
  ['银行卡', '费用明细', '—', { price: '11' }],
])('quote payment shows just an icon and rate for %s', async (paymentMethod, name, rate, overrides, detail) => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ paymentMethod, listedPrice: '12', ...overrides });
  await renderWithOffers();
  const payment = (await screen.findByRole('article')).querySelector('.quote-payment');
  expect(within(payment).getByRole('img', { name })).toBeVisible();
  expect(payment.textContent).toBe(rate);
  fireEvent.click(payment);
  const tooltip = screen.getByRole('tooltip');
  if (detail) expect(tooltip.textContent).toBe(name === '费用明细' ? detail : `${name} · ${detail}`);
  else expect(tooltip).toHaveTextContent('手续费');
  if (paymentMethod === '微信支付' && rate) expect(payment).toHaveAccessibleDescription('微信支付 · 手续费约 4.17%');
  if (paymentMethod.startsWith('USDT-')) expect(tooltip).toHaveTextContent('USDT-bep20');
});

test('a second tap dismisses the payment hint even when the first tap focused the button', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ paymentMethod: '微信支付', listedPrice: '12.5' });
  await renderWithOffers();
  const payment = (await screen.findByRole('article')).querySelector('.quote-payment');
  fireEvent.pointerDown(payment, { pointerType: 'touch' });
  fireEvent.focus(payment);
  fireEvent.click(payment);
  expect(payment).toHaveAccessibleDescription('微信支付 · 结算价与标价一致');
  fireEvent.pointerDown(payment, { pointerType: 'touch' });
  fireEvent.click(payment);
  expect(payment).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('tooltip')).toBeNull();
});

test('only the estimate label explains pricing on hover, focus and tap', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ priceStatus: 'estimated', paymentMethod: '支付价（预估：售价）' });
  await renderWithOffers();
  const card = await screen.findByRole('article');
  expect(card.querySelector('.quote-payment')).toBeNull();
  const estimate = within(card).getByRole('button', { name: '预估' });
  const note = '按标价估算，以商家为准';
  fireEvent.pointerEnter(estimate, { pointerType: 'mouse' });
  expect(screen.getByRole('tooltip')).toHaveTextContent(note);
  fireEvent.pointerLeave(estimate, { pointerType: 'mouse' });
  expect(screen.queryByRole('tooltip')).toBeNull();
  fireEvent.focus(estimate);
  expect(estimate).toHaveAccessibleDescription(note);
  fireEvent.keyDown(estimate, { key: 'Escape' });
  expect(screen.queryByRole('tooltip')).toBeNull();
  fireEvent.click(estimate);
  fireEvent.mouseLeave(estimate);
  expect(screen.getByRole('tooltip')).toHaveTextContent(note);
  fireEvent.blur(estimate);
  expect(screen.queryByRole('tooltip')).toBeNull();
});

test.each([5, undefined])('bulk checkout shows one minimum and the original total with merchant minimum %s', async merchantMinimum => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ merchantMinimum, settlementQuantity: 5, settlementTotalAmount: '95', price: '19', listedPrice: '19' });
  await renderWithOffers();
  const card = await screen.findByRole('article');
  expect(card.textContent.match(/¥19/g)).toHaveLength(1);
  expect(card.textContent.match(/起购/g)).toHaveLength(1);
  expect(card).toHaveTextContent('5 件起购 · 合计 ¥95');
  expect(card.querySelector('.bulk-note strong')).toHaveTextContent('¥95');
  expect(card).not.toHaveTextContent('标价');
  fireEvent.click(within(card).getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: /取消对比 示例店/ }));
  expect(within(card).getByRole('checkbox')).not.toBeChecked();
  expect(screen.queryByRole('region', { name: '已选报价' })).toBeNull();
});

test.each(['estimated', 'expired', 'verified'])('a %s quote never overrides the merchant minimum with a conflicting quantity', async priceStatus => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ merchantMinimum: 3, settlementQuantity: 5, settlementTotalAmount: '95', price: '19', listedPrice: '19', priceStatus });
  await renderWithOffers();
  const card = await screen.findByRole('article');
  expect(card).toHaveTextContent(/3\s*件起购/);
  expect(card).not.toHaveTextContent(/5\s*件起购|价格已过期/);
  if (priceStatus === 'verified') expect(card).toHaveTextContent('5 件合计 ¥95');
  else expect(card).not.toHaveTextContent('¥95');
});

test('feature filters stay in the filter panel and apply to history too', async () => {
  window.history.replaceState({}, '', '/products/42');
  const feature = { name: 'supported_feature', value: '离线' };
  const calls = mockApi({ pair: true, tags: [feature], facets: [feature] });
  await renderWithOffers();
  const rows = await screen.findAllByRole('article');
  expect(rows).toHaveLength(2);
  expect(document.querySelector('.quote-row .offer-rank')).toBeNull();
  expect(rows[0].querySelector('.quote-price')).toHaveClass('best');
  expect(rows[1].querySelector('.quote-price')).not.toHaveClass('best');
  expect(screen.queryByRole('button', { name: '支持离线' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /离线/ }));
  fireEvent.click(screen.getByRole('button', { name: '应用筛选（1）' }));
  for (const path of ['/api/catalog', '/api/catalog/products/42/price-history']) {
    await waitFor(() => expect(calls.some(url => url.pathname === path && url.searchParams.get('tag') === JSON.stringify(feature))).toBe(true));
  }
  fireEvent.click(screen.getByRole('button', { name: '支持离线 ×' }));
  await waitFor(() => expect(new URLSearchParams(window.location.search).has('tag')).toBe(false));
});

test('duration is a named, removable filter below the query toolbar, not part of the title', async () => {
  const duration = { name: 'duration', value: 30 };
  window.history.replaceState({}, '', `/products/42?${new URLSearchParams({ tag: JSON.stringify(duration) })}`);
  mockApi({ tags: [duration] });
  await renderWithOffers();
  const toolbar = await screen.findByRole('form', { name: '详情查询' });
  const filter = within(toolbar.nextElementSibling).getByRole('button', { name: '使用期限：1个月 ×' });
  expect(screen.getByRole('button', { name: '筛选（1）' })).toBeVisible();
  fireEvent.click(filter);
  await waitFor(() => expect(new URLSearchParams(window.location.search).has('tag')).toBe(false));
  expect(toolbar.parentElement.querySelector('.detail-conditions')).toBeNull();
});

test('quantity filter applies and clears for quotes and daily minima', async () => {
  window.history.replaceState({}, '', '/products/42');
  const calls = mockApi({ settlementQuantity: 1 });
  const fallback = fetch.getMockImplementation();
  fetch.mockImplementation(input => {
    const url = new URL(input, 'http://localhost');
    const single = url.searchParams.get('quantity') === '1';
    if (url.pathname.endsWith('/price-history')) return Response.json({ points: [{ date: '2026-12-01', price: single ? '29' : '15' }] });
    return fallback(input);
  });
  await renderWithOffers();
  fireEvent.click(await screen.findByRole('button', { name: '价格走势' }));
  await screen.findByRole('cell', { name: '¥15' });
  expect(screen.queryByRole('button', { name: '仅单件实测' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  fireEvent.change(await screen.findByLabelText('实测结算数量'), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: '应用筛选（1）' }));
  await screen.findByRole('cell', { name: '¥29' });
  expect(new URLSearchParams(window.location.search).get('quantity')).toBe('1');
  fireEvent.click(screen.getByRole('button', { name: '实测 1 件 ×' }));
  await screen.findByRole('cell', { name: '¥15' });
  expect(new URLSearchParams(window.location.search).has('quantity')).toBe(false);
  expect(calls.some(url => url.pathname === '/api/catalog' && url.searchParams.get('quantity') === '1')).toBe(true);
});

test('product link keeps the selected quantity across quotes and daily minima until reset', async () => {
  window.history.replaceState({}, '', '/products/42?quantity=1');
  const calls = mockApi();
  await renderWithOffers();
  const quantity = path => calls.filter(url => url.pathname.endsWith(path)).at(-1)?.searchParams.get('quantity');
  await waitFor(() => expect(quantity('/price-history')).toBe('1'));
  expect(quantity('/catalog')).toBe('1');
  fireEvent.click(screen.getByRole('button', { name: '重置' }));
  await waitFor(() => expect(quantity('/catalog')).toBeNull());
  expect(quantity('/price-history')).toBeNull();
  expect(window.location.search).not.toContain('quantity');
});

test.each(['/', '/products/42'])('shows verified checkout quantity once in cards and comparison on %s', async path => {
  window.history.replaceState({}, '', path);
  mockApi({ pair: true, settlementQuantity: 5, settlementTotalAmount: '10.01', price: '2.002', tags: [
    { name: 'minimum_quantity', value: '10' }, { name: 'minimum_quantity', value: '5' },
    { name: 'bulk_purchase', value: 'supported' },
  ] });
  await renderWithOffers();
  const facts = await screen.findByRole('group', { name: '商品标签' });
  expect(within(facts).queryAllByText('按5件实测')).toHaveLength(path === '/' ? 1 : 0);
  expect(facts).toHaveTextContent('支持批量购买');
  if (path === '/') expect(screen.queryByText(/件起购/)).not.toBeInTheDocument();
  const tile = facts.closest('.shop-offer');
  expect(within(tile).getByText('¥2', { exact: true })).toBeInTheDocument();
  expect(tile).toHaveTextContent(path === '/' ? '5件合计 ¥10.01' : '5 件起购 · 合计 ¥10.01');
  if (path === '/products/42') {
    expect(within(tile).getByText('标价 ¥9/件')).toBeVisible();
    expect(document.querySelector('.single-minimum')).toHaveTextContent('¥35 起');
  }
  fireEvent.click(within(tile).getByRole('checkbox', { name: /对比报价/ }));
  openComparison();
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  expect(comparison.getAllByText('按5件实测')).toHaveLength(1);
  expect(comparison.getByText('¥2', { exact: true })).toBeInTheDocument();
  expect(comparison.getByText('5件合计 ¥10.01')).toBeInTheDocument();
  expect(comparison.queryByText(/件起购/)).not.toBeInTheDocument();
});

test.each(['estimated', 'verified'])('only verified multi-unit totals can show a free checkout for %s', async priceStatus => {
  mockApi({ priceStatus, settlementQuantity: 5, price: '0', settlementTotalAmount: '0.00' });
  await renderWithOffers();
  const tile = (await screen.findAllByRole('link', { name: '去商家' }))[0].closest('.shop-tile');
  expect(Boolean(within(tile).queryByText('5件合计 ¥0'))).toBe(priceStatus === 'verified');
  expect(Boolean(within(tile).queryByText('按5件实测'))).toBe(priceStatus === 'verified');
});

test.each([
  [5, '0.002', '¥0'],
  [3, '0.333333333333', '¥0.33'],
  [5, '0.000000000002', '¥0'],
  [5, '12.500000000000', '¥12.5'],
  [5, '2.006', '¥2.01'],
  [1, '12.50', '¥12.5'],
  [undefined, '12.50', '¥12.5'],
])('formats quantity %s unit price %s with at most two decimals and no trailing zeros in cards and comparison', async (settlementQuantity, price, expected) => {
  mockApi({ settlementQuantity, price, tags: [{ name: 'minimum_quantity', value: '10' }] });
  await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  const tile = screen.getAllByRole('link', { name: '去商家' })[0].closest('.shop-tile');
  expect(within(tile).getByText(expected, { exact: true })).toBeInTheDocument();
  expect(document.querySelector('.lowest-note')).toHaveTextContent(settlementQuantity > 1 ? '暂无实测价' : `${expected} 起`);
  expect(tile.querySelector('.offer-listed-price')).toHaveTextContent('标价 ¥9');
  expect(tile).not.toHaveTextContent('件合计');
  expect(screen.queryByText(/10件起购|1件起购/)).not.toBeInTheDocument();
  if (!(settlementQuantity > 1)) expect(within(tile).queryByRole('group', { name: '商品标签' })).not.toBeInTheDocument();
  fireEvent.click(within(tile).getByRole('checkbox', { name: /对比报价/ }));
  fireEvent.click(screen.getByRole('button', { name: '对比（1）' }));
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  expect(comparison.getByText(expected, { exact: true })).toBeInTheDocument();
  expect(comparison.queryByText(/10件起购|1件起购/)).not.toBeInTheDocument();
  if (!(settlementQuantity > 1)) expect(comparison.queryByRole('rowheader', { name: '结算数量' })).not.toBeInTheDocument();
});

test.each([{ tags: [] }, { tags: [{ name: 'access', value: 'unknown' }] }])('reserves a non-focusable tag row when no offer facts are visible: $tags', async ({ tags }) => {
  mockApi({ tags });
  await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  const tile = screen.getAllByRole('link', { name: '去商家' })[0].closest('.shop-tile');
  const facts = tile.querySelector('.offer-facts');
  expect(facts).toBeInTheDocument();
  expect(facts).toBeEmptyDOMElement();
  expect(facts).toHaveAttribute('aria-hidden', 'true');
  expect(facts).not.toHaveAttribute('tabindex');
  expect(facts.previousElementSibling).toHaveClass('offer-name');
  expect(facts.nextElementSibling).toHaveClass('offer-footer');
  expect(within(tile).queryByRole('group', { name: '商品标签' })).not.toBeInTheDocument();
});

test('keeps visible offer facts accessible beside an empty tag row', async () => {
  mockApi({ tags: [{ name: 'bulk_purchase', value: 'supported' }] });
  await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  const facts = screen.getByRole('group', { name: '商品标签' });
  expect(facts).toHaveTextContent('支持批量购买');
  expect(facts).toHaveAttribute('tabindex', '0');
  expect(facts).not.toHaveAttribute('aria-hidden');
  expect(document.querySelectorAll('.offer-facts')).toHaveLength(2);
});

test('keeps inline filters below the sticky toolbar without scrolling an already visible panel', async () => {
  mockApi(); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  const toolbar = screen.getByRole('region', { name: '搜索和筛选' }).closest('.catalog-sticky-header');
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
  const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  const trigger = screen.getByRole('button', { name: '筛选', exact: true });
  for (const [panelTop, toolbarBottom, adjustment] of [[265, 265, 0], [-800, 136.5, -936.5], [60, 180, -120]]) {
    bounds.mockImplementation(function () { return this === toolbar ? { bottom: toolbarBottom } : { top: panelTop }; });
    scrollBy.mockClear();
    fireEvent.click(trigger);
    const panel = await screen.findByRole('region', { name: '筛选报价' });
    expect(panel).toHaveFocus();
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    if (adjustment) expect(scrollBy).toHaveBeenCalledExactlyOnceWith(0, adjustment);
    else expect(scrollBy).not.toHaveBeenCalled();
    await within(panel).findByRole('checkbox', { name: /支持批量购买/ });
    fireEvent.keyDown(window, { key: 'Escape' });
  }
});

test('keeps main search and delivery filters independent of the standard product selector', async () => {
  const calls = mockApi(); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  fireEvent.change(screen.getByRole('textbox', { name: '搜索商品' }), { target: { value: 'Plus' } });
  await waitFor(() => expect(calls.some(url => url.pathname === '/api/catalog' && url.searchParams.get('q') === 'Plus')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  const panel = within(await screen.findByRole('region', { name: '筛选报价' }));
  fireEvent.click(await panel.findByRole('checkbox', { name: /支持批量购买/ }));
  expect(panel.queryByRole('group', { name: '商品平台' })).not.toBeInTheDocument();
  expect(panel.queryByRole('radio')).not.toBeInTheDocument();
  expect(calls.filter(url => url.pathname === '/api/catalog/products')).toHaveLength(1);
  expect(panel.getByRole('combobox', { name: '标准商品' })).toHaveValue('');
  fireEvent.click(panel.getByRole('button', { name: '应用筛选（1）' }));
  await waitFor(() => expect(calls.some(url => url.pathname === '/api/catalog' && url.searchParams.get('limit') === '20'
    && url.searchParams.get('q') === 'Plus' && url.searchParams.getAll('tag').includes('{"name":"bulk_purchase","value":"supported"}'))).toBe(true));
  expect(new URLSearchParams(window.location.search).has('standardProductId')).toBe(false);
  fireEvent.click(within(screen.getByLabelText('已选筛选条件')).getByRole('button', { name: /支持批量购买/ }));
  expect(screen.queryByLabelText('已选筛选条件')).not.toBeInTheDocument();
});

test('keeps old product links in the selector and discards unapplied edits', async () => {
  window.history.replaceState({}, '', '/?platform=openai&standardProductId=42');
  const calls = mockApi(); await renderWithOffers();
  await screen.findByRole('button', { name: 'Codex 手机接码 ×' });
  fireEvent.click(screen.getByRole('button', { name: '筛选（1）' }));
  const panel = within(await screen.findByRole('region', { name: '筛选报价' }));
  fireEvent.click(await panel.findByRole('checkbox', { name: /支持批量购买/ }));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(new URLSearchParams(window.location.search).get('standardProductId')).toBe('42');
  fireEvent.click(screen.getByRole('button', { name: '筛选（1）' }));
  expect(screen.getByRole('checkbox', { name: /支持批量购买/ })).not.toBeChecked();
  expect(screen.getByRole('combobox', { name: '标准商品' })).toHaveValue('Codex 手机接码');
  expect(calls.filter(url => url.pathname === '/api/catalog/products')).toHaveLength(1);
  fireEvent.click(within(screen.getByRole('region', { name: '筛选报价' })).getByRole('button', { name: '清除全部' }));
  fireEvent.click(screen.getByRole('button', { name: '应用筛选', exact: true }));
  expect(new URLSearchParams(window.location.search).has('standardProductId')).toBe(false);
});

test.each(['search', 'platform'])('clears a legacy product restriction when changing %s', async mode => {
  window.history.replaceState({}, '', '/?standardProductId=42');
  const calls = mockApi(); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  if (mode === 'search') fireEvent.change(screen.getByRole('textbox', { name: '搜索商品' }), { target: { value: 'Claude' } });
  else fireEvent.click(screen.getByRole('button', { name: 'Claude', exact: true }));
  await waitFor(() => expect(new URLSearchParams(window.location.search).has('standardProductId')).toBe(false));
  await waitFor(() => expect(calls.some(url => url.pathname === '/api/catalog' && !url.searchParams.has('standardProductId')
    && (mode === 'search' ? url.searchParams.get('q') === 'Claude' : url.searchParams.get('platform') === 'anthropic'))).toBe(true));
});

test.each(['delivery_format', '2fa', 'rental', 'access', 'delivery', 'payment_region', 'usage_restriction', 'minimum_quantity'])('retired %s never becomes a purchase badge', async name => {
  mockApi({ tags: [{ name, value: '有' }] }); await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  expect(screen.queryByLabelText('商品标签')).not.toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: '商品说明', exact: true })[0]);
  expect(screen.getByRole('dialog', { name: quote.name })).toHaveTextContent(quote.spec);
});

test('configured guide links target the product, quote and expanded conditions without losing filters', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ tags: [{ name: 'duration', value: 30 }, { name: 'region', value: 'us' }] });
  render(<App guideTopics={{ product: 'guide-scenarios', groups: { duration: 'duration', region: 'region' } }} />);
  const facts = await screen.findByLabelText('商品标签');
  expect(screen.getByRole('link', { name: '选购图解' }).hash).toBe('#guide-scenarios');
  const link = within(facts).getByRole('link', { name: '1个月' });
  const source = '/products/42?offerSort=priceDesc';
  window.history.replaceState({}, '', source);
  fireEvent.contextMenu(link);
  expect(link).toHaveAttribute('href', `/guide?returnTo=${encodeURIComponent(source)}#duration`);
  fireEvent.click(screen.getByRole('button', { name: /查看商品说明/ }));
  expect(within(screen.getByRole('dialog', { name: quote.name })).getByRole('link', { name: '地区' }).hash).toBe('#region');
});

test('all eight dimensions remain available with separate warranty fields', async () => {
  mockApi({ tags: [{ name: 'sms_verification', value: 'verified' }, { name: 'region', value: 'us' }, { name: 'duration', value: 30 },
    { name: 'access_channel', value: 'web' }, { name: 'supported_client', value: 'codex' }, { name: 'subscription_override', value: '无' },
    { name: 'bulk_purchase', value: 'supported' }, { name: 'subscription_warranty', value: '质保 12 天' },
    { name: 'usage_warranty', value: '首登' }] });
  await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  const facts = screen.getByLabelText('商品标签');
  expect([...facts.querySelectorAll('span')].map(tag => tag.textContent)).toEqual(['订阅质保12天', '首登']);
  fireEvent.click(within(facts).getByRole('button', { name: '查看全部商品条件，另有 7 项' }));
  const dialog = screen.getByRole('dialog', { name: quote.name });
  expect(dialog.querySelectorAll('.offer-tag-details-groups section')).toHaveLength(8);
  for (const text of [quote.spec, '已接码', '美区', '1个月', '网页', '支持Codex', '不可覆盖订阅', '支持批量购买']) expect(dialog).toHaveTextContent(text);
});

test.each(['personal', 'enterprise'])('shows duration in cards and comparison while keeping %s account types compact', async accountType => {
  mockApi({ tags: [
    { name: 'duration', value: 30 },
    { name: 'account_type', value: accountType },
  ] }); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  expect(screen.getByLabelText('商品标签')).toHaveTextContent('1个月');
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]);
  fireEvent.click(screen.getByRole('button', { name: '对比（1）' }));
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  const row = comparison.getByRole('rowheader', { name: '使用期限', exact: true }).closest('tr');
  expect(within(row).getByRole('cell')).toHaveTextContent('1个月');
});

test('a similar model number does not split the merchant title', async () => {
  window.history.replaceState({}, '', '/products/42');
  const offerName = `${product.name}2 月付`;
  mockApi({ offerName });
  await renderWithOffers();
  const heading = within(await screen.findByRole('article')).getByTitle(offerName);
  expect(heading.textContent).toBe(offerName);
  expect(heading.querySelector('.quote-prefix')).toBeNull();
});

test('报价卡片、说明与对比优先保留展示名，不二次清洗', async () => {
  window.history.replaceState({}, '', '/products/42');
  const displayName = '★ 个人订阅';
  mockApi({ pair: true, displayName, offerName: '商家月付', tags: [{ name: 'duration', value: 30 }] });
  await renderWithOffers();
  const card = within((await screen.findAllByRole('article'))[0]);
  expect(card.getByLabelText('商品标签')).toHaveTextContent('1个月');
  fireEvent.click(card.getByRole('button', { name: `${displayName}，查看商品说明` }));
  const details = within(screen.getByRole('dialog', { name: displayName }));
  fireEvent.click(details.getByRole('button', { name: '关闭商品说明' }));
  fireEvent.click(card.getByRole('checkbox', { name: /对比报价 ★ 个人订阅/ }));
  openComparison();
  expect(within(screen.getByRole('dialog', { name: '报价对比' })).getByText(displayName)).toBeInTheDocument();
});

test('detail rows keep the full merchant title and only add missing facts', async () => {
  window.history.replaceState({}, '', '/products/42');
  const offerName = `${product.name} 个人月付 【支持离线】`;
  mockApi({ offerName, tags: [{ name: 'supported_feature', value: '离线' }, { name: 'duration', value: 30 }, { name: 'region', value: 'us' }] });
  await renderWithOffers();
  const card = within(await screen.findByRole('article'));
  const heading = card.getByTitle(offerName);
  expect(heading.textContent).toBe(offerName);
  expect(heading.querySelector('.quote-prefix')).toHaveTextContent(product.name);
  expect(heading).toBe(card.getByRole('button', { name: `${offerName}，查看商品说明` }));
  expect(heading).toHaveAttribute('aria-haspopup', 'dialog');
  expect(card.queryByRole('button', { name: '商品说明' })).toBeNull();
  expect(card.getByLabelText('商品标签')).toHaveTextContent(/^美区$/);
  fireEvent.click(heading);
  expect(screen.getByRole('dialog')).toHaveTextContent(offerName);
  expect(screen.getByRole('dialog')).toHaveTextContent('1个月');
});

test.each(['月卡', '30天', '1个月'])('a standalone %s in the merchant title already covers the monthly duration', async period => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ offerName: `会员 ${period} | 质保7天`, tags: [{ name: 'duration', value: 30 }] });
  await renderWithOffers();
  const card = await screen.findByRole('article');
  expect(card.querySelector('[data-field="duration"]')).toBeNull();
});

test('detail badges distinguish use duration from a complete warranty promise', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ tags: [{ name: 'duration', value: 30 }, { name: 'subscription_warranty', value: '质保 2 天' }] });
  await renderWithOffers(); await screen.findByText('¥12.5');
  expect(screen.getByLabelText('商品标签')).toHaveTextContent('订阅质保2天1个月');
  fireEvent.click(screen.getByRole('button', { name: /查看商品说明$/ }));
  expect(screen.getByRole('dialog')).toHaveTextContent('1个月');
});

test.each([
  ['/', 'account'], ['/', 'top_up'], ['/products/42', 'account'], ['/products/42', 'top_up'],
])('%s hides implicit subscription coverage for %s across badges, details and comparison', async (path, membershipKind) => {
  window.history.replaceState({}, '', path);
  mockApi({ pair: true, membershipKind, tags: [
    { name: 'subscription_warranty', value: '质保 30 天' }, { name: 'usage_warranty', value: '质保 7 天' },
  ] });
  await renderWithOffers();
  const facts = await screen.findByLabelText('商品标签');
  expect(facts).toHaveTextContent(/^使用质保7天$/);
  fireEvent.click(screen.getAllByRole('button', { name: /商品说明$/ })[0]);
  const details = screen.getByRole('dialog', { name: quote.name });
  expect(within(details).getByText('使用质保7天')).toBeVisible();
  expect(within(details).queryByRole('heading', { name: '订阅保障' })).not.toBeInTheDocument();
  fireEvent.click(within(details).getByRole('button', { name: '关闭商品说明' }));
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]);
  openComparison();
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  expect(comparison.queryByRole('rowheader', { name: '订阅保障' })).not.toBeInTheDocument();
  expect(comparison.getByRole('rowheader', { name: '使用保障' }).closest('tr')).toHaveTextContent('质保 7 天');
});

test.each(['/', '/products/42'])('shows both dedicated and shared access explicitly on %s', async path => {
  window.history.replaceState({}, '', path);
  mockApi({ tags: [{ name: 'sms_verification', value: 'verified' }] });
  const view = await renderWithOffers();
  await screen.findAllByText('¥12.5');
  expect(within(screen.getByLabelText('商品标签')).getByText('已接码')).toBeInTheDocument();
  view.unmount();
  mockApi({ tags: [{ name: 'sms_verification', value: 'unverified' }] });
  await renderWithOffers();
  await screen.findAllByText('¥12.5');
  expect(within(screen.getByLabelText('商品标签')).getByText('未接码')).toBeInTheDocument();
});

test.each([
  ['ph', '菲区'], ['us', '美区'], ['in', '印度'], ['tr', '土区'],
  ['eu', '欧洲'], ['global', '全球'], ['random', '随机地区'], ['sea', '东南亚'],
  ['美区', '美区'], ['unknown', null],
])('retains %s region in details while prioritizing warranty and access', async (region, label) => {
  mockApi({ tags: [
    { name: 'bulk_purchase', value: 'supported' }, { name: 'region', value: region },
    { name: 'region', value: region }, { name: 'duration', value: 30 },
    { name: 'sms_verification', value: 'verified' }, { name: 'subscription_warranty', value: '质保 12 天' },
  ] }); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  expect([...screen.getByLabelText('商品标签').querySelectorAll('span')].map(tag => tag.textContent))
    .toEqual(['订阅质保12天', '已接码']);
  expect(within(screen.getByLabelText('商品标签')).getByRole('button', { name: `查看全部商品条件，另有 ${label ? 3 : 2} 项` })).toHaveTextContent(`+${label ? 3 : 2}`);
  fireEvent.click(screen.getAllByRole('button', { name: '商品说明', exact: true })[0]);
  const details = screen.getByRole('dialog', { name: quote.name });
  if (label) expect(within(details).getAllByText(label, { exact: true })).toHaveLength(1);
  else expect(details).not.toHaveTextContent('unknown');
});

test('shows the same region in detail badges and quote comparison', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi({ pair: true, tags: [{ name: 'bulk_purchase', value: 'supported' }, { name: 'region', value: 'ph' }] });
  await renderWithOffers();
  await screen.findByText('¥12.5');
  expect(within(screen.getByLabelText('商品标签')).getByText('菲区')).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]);
  openComparison();
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  const row = comparison.getByRole('rowheader', { name: '地区', exact: true }).closest('tr');
  expect(within(row).getAllByRole('cell')[0]).toHaveTextContent('菲区');
});

test.each([
  [[], null, '订阅保障'], [[{ name: 'subscription_warranty', value: { days: 30 } }], null, '订阅保障'],
  [[{ name: 'usage_warranty', value: '首登' }], '首登', '使用保障', '首登'],
  [[{ name: 'usage_warranty', value: '质保 2.5 小时' }], '质保 2.5 小时', '使用保障', '使用质保2.5小时'],
  [[{ name: 'subscription_warranty', value: '质保 12 天' }], '质保 12 天', '订阅保障', '订阅质保12天'],
])('coverage %j keeps its own scope in cards and comparison', async (tags, warranty, label, badge) => {
  mockApi({ tags }); await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  if (warranty) expect(screen.getByLabelText('商品标签')).toHaveTextContent(badge);
  else expect(screen.queryByLabelText('商品标签')).not.toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]);
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[1]);
  fireEvent.click(screen.getByRole('button', { name: '对比（2）' }));
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  if (warranty) expect(within(comparison.getByRole('rowheader', { name: label }).closest('tr')).getAllByRole('cell').map(cell => cell.textContent)).toEqual([warranty, '未说明']);
  else expect(comparison.queryByRole('rowheader', { name: label })).not.toBeInTheDocument();
});

test('only evidenced differences are highlighted and are recomputed after removal', async () => {
  mockApi({ tags: [{ name: 'subscription_warranty', value: '质保 12 天' }],
    secondTags: [{ name: 'subscription_warranty', value: '质保 30 天' }] });
  await renderWithOffers();
  const choices = await screen.findAllByRole('checkbox', { name: /对比报价/ });
  fireEvent.click(choices[0]);
  fireEvent.click(choices[1]);
  fireEvent.click(screen.getByRole('button', { name: '对比（2）' }));
  const comparison = within(screen.getByRole('dialog', { name: '报价对比' }));
  expect(comparison.getByRole('rowheader', { name: /订阅保障.*有差异/ })).toBeInTheDocument();
  fireEvent.click(comparison.getAllByRole('button', { name: /移除/ })[0]);
  expect(comparison.queryByText('有差异')).not.toBeInTheDocument();
});

test('retired rapid and warranty-scope facets never appear as selectable conditions', async () => {
  mockApi({ facets: [{ name: 'intended_use', value: 'rapid' }, { name: 'warranty_scope', value: 'first_login' }, { name: 'region', value: 'us' }] });
  await renderWithOffers(); fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  fireEvent.change(await screen.findByRole('combobox', { name: '地区' }), { target: { value: '美国' } });
  expect(screen.getByRole('option', { name: '美区' })).toBeVisible();
  expect(screen.queryByRole('checkbox', { name: /速刷|首登/ })).not.toBeInTheDocument();
});

test('retired bookmark conditions are explicitly invalidated while comparison remains available', async () => {
  window.history.replaceState({}, '', '/?' + new URLSearchParams({ tag: '{"name":"intended_use","value":"rapid"}' }));
  const calls = mockApi(); await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  expect(screen.getByRole('alert')).toHaveTextContent('旧筛选条件已失效');
  expect(calls.every(url => !url.searchParams.getAll('tag').length)).toBe(true);
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]); fireEvent.click(screen.getByRole('button', { name: '对比（1）' }));
  expect(screen.getByRole('dialog', { name: '报价对比' })).toHaveTextContent('¥12.5');
});

test('rapid words stay literal search text instead of producing retired intent chips', async () => {
  window.history.replaceState({}, '', '/?' + new URLSearchParams({ q: 'Claude 日抛 速刷' }));
  mockApi(); await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  expect(screen.getByRole('textbox', { name: '搜索商品' })).toHaveValue('Claude 日抛 速刷');
  expect(screen.queryByLabelText('已识别购买条件')).not.toBeInTheDocument();
});

test.each(['质保 12 天', '质保 2.5 小时', '质保（期限未注明）'])('detail warranty input uses a lower bound independent of sample value %s', async value => {
  window.history.replaceState({}, '', '/products/42');
  const calls = mockApi({ facets: [{ name: 'subscription_warranty', value }] }); await renderWithOffers(); await screen.findByText('¥12.5');
  fireEvent.click(screen.getByRole('button', { name: '筛选', exact: true }));
  fireEvent.change(await screen.findByRole('spinbutton', { name: '订阅保障至少天数' }), { target: { value: '12' } });
  expect(screen.queryByRole('group', { name: '最低质保天数' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /应用筛选/ }));
  await waitFor(() => expect(calls.some(url => url.searchParams.has('detailKind') && url.searchParams.getAll('tag').includes(JSON.stringify({ name: 'subscription_warranty_min_days', value: 12 })))).toBe(true));
  expect(calls.every(url => !url.searchParams.has('warrantyDaysMin'))).toBe(true);
});

test('catalog tiles show the supplied platform beside the shop without adding payment controls', async () => {
  mockApi();
  const platform = offer => offer.productId === quote.productId ? { name: '示例平台', logo: '/platform.svg' } : null;
  render(<QuotePlatformContext.Provider value={platform}><App /></QuotePlatformContext.Provider>);
  fireEvent.click(await screen.findByRole('button', { name: product.name }));
  const logo = await screen.findByRole('img', { name: '示例平台' });
  expect(logo).toHaveAttribute('src', '/platform.svg');
  expect(logo.closest('.offer-shop')).toHaveTextContent(quote.shop);
  expect(document.querySelectorAll('.offer-shop img')).toHaveLength(1);
  expect(document.querySelector('.shop-tile .quote-payment')).toBeNull();
});

test('homepage shows compact settlement and listed prices with verification time in a hint and one click merchant links', async () => {
  mockApi(); await renderWithOffers();
  const title = await screen.findByRole('button', { name: 'Codex 手机接码' });
  if (title.getAttribute('aria-expanded') !== 'true') fireEvent.click(title);
  expect(within(title.closest('article')).getByRole('link', { name: '更多报价：Codex 手机接码' })).toHaveAttribute('href', '/products/42?newcomer=false');
  expect(screen.getAllByText('¥12.5')).toHaveLength(2);
  expect(document.querySelector('.tile-price')).toHaveTextContent('¥12.5 / 标价 ¥9');
  expect(document.querySelector('.lowest-note')).toHaveTextContent('¥12.5 起');
  expect(document.querySelector('.lowest-note')).not.toHaveTextContent('标价');
  expect(screen.getByLabelText(/预估价.*售价/).closest('.tile-price')).toHaveTextContent(/^¥18预估$/);
  expect(document.querySelector('.tile-price.price-unavailable')).not.toBeInTheDocument();
  expect(screen.queryByText(/核验|核价于|支付宝/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Codex 手机接码' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.queryByText(quote.spec)).not.toBeInTheDocument();
  expect(screen.getByTitle(/支付宝.*核价于/)).toHaveClass('tile-price');
  expect(screen.queryByText('¥0')).not.toBeInTheDocument();
  const merchant = screen.getAllByRole('link', { name: '去商家' })[0];
  expect(merchant).toHaveAttribute('href', 'https://example.com/buy');
  expect(merchant).toHaveAttribute('rel', 'nofollow noreferrer');
});

test.each([
  ['15.10', '15.1'], ['15.00', '15'], ['15.05', '15.05'], ['15.126', '15.13'], ['0.00', '0'],
])('omits a repeated listed price for %s without claiming fees are zero', async (price, expected) => {
  mockApi({ price, listedPrice: price }); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  expect(document.querySelector('.tile-price').textContent).toBe(`¥${expected}`);
});

test.each([
  ['12.50', '12.5'], ['350.00', '350'], ['350.10', '350.1'], ['350.05', '350.05'],
  ['0', '0'], [null, '—'], ['', '—'], [' ', '—'], ['invalid', '—'], ['Infinity', '—'], ['-1', '—'],
])('compact listed price %j displays as %s without replacing settlement', async (listedPrice, expected) => {
  mockApi({ listedPrice }); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  expect(document.querySelector('.tile-price').textContent).toBe(expected === '—' || expected === '12.5' ? '¥12.5' : `¥12.5 / 标价 ¥${expected}`);
});

test('direct product page is nonmodal, defaults to CNY and loads batches with dedicated SEO', async () => {
  window.history.replaceState({}, '', '/products/42'); const calls = mockApi(); await renderWithOffers();
  expect(await screen.findByRole('heading', { level: 1, name: 'Codex 手机接码' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  await screen.findByText('¥12.5');
  const request = calls.find(url => url.searchParams.has('detailKind'));
  expect(request.searchParams.get('currency')).toBe('CNY');
  expect(screen.queryByRole('combobox', { name: '价格币种' })).not.toBeInTheDocument();
  expect(screen.queryByRole('option', { name: '全部币种' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '加载更多报价' }));
  await waitFor(() => expect(calls.some(url => url.searchParams.get('detailPage') === '1')).toBe(true));
  expect(document.title).toContain('Codex 手机接码价格比较');
  expect(document.querySelector('link[rel="canonical"]').href).toContain('/products/42');
  expect(new URLSearchParams(window.location.search).has('detailPage')).toBe(false);
});

test('pinned toolbar starts with the catalog return link before the view tabs', async () => {
  window.history.replaceState({ catalogUrl: '/?q=plus' }, '', '/products/42');
  mockApi();
  let updateHeader;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe(target) {
      if (target.matches('.product-detail-controls')) updateHeader = bottom => this.callback([{ isIntersecting: bottom > 0, boundingClientRect: { bottom } }]);
    }
    disconnect() {}
  });
  await renderWithOffers();
  const form = await screen.findByRole('form', { name: '详情查询' });
  expect(within(form).queryByRole('link')).toBeNull();
  act(() => updateHeader(0));
  const back = within(form).getByRole('link', { name: '返回' });
  expect(back).toHaveAttribute('href', '/?q=plus');
  expect(form.firstElementChild).toBe(back);
  expect(back.nextElementSibling).toBe(within(form).getByRole('group', { name: '报价视图' }));
  act(() => updateHeader(80));
  expect(back).not.toBeInTheDocument();
});

test.each([[120, 500], [-120, 380]])('product search returns to the sticky origin only after scrolling past it at %i', async (bottom, target) => {
  window.history.replaceState({}, '', '/products/42');
  mockApi();
  const scrollTo = vi.fn();
  vi.stubGlobal('scrollTo', scrollTo);
  vi.spyOn(window, 'scrollY', 'get').mockReturnValue(500);
  await renderWithOffers();
  const input = await screen.findByRole('textbox', { name: '搜索商品名称、描述或规格' });
  vi.spyOn(document.querySelector('.product-detail-controls'), 'getBoundingClientRect').mockReturnValue({ bottom });
  fireEvent.change(input, { target: { value: '月付' } });
  await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, target));
});

test.each(['/', '/products/42'])('keeps buying notes off the quote pages after client rendering on %s', async path => {
  window.history.replaceState({}, '', path);
  mockApi();
  await renderWithOffers();
  await screen.findAllByText('¥12.5');
  expect(document.querySelectorAll('main h1')).toHaveLength(1);
  expect(document.querySelector('.catalog-seo-panel, .product-trade-note, .seo-faq')).toBeNull();
  expect(document.querySelector('main')).not.toHaveTextContent(/数字商品价格比较|核对 5 项购买条件|报价与购买常见问题/);
  expect(document.querySelector('main')).not.toHaveTextContent(/PriceAI|OpenPrice|AICheap|AIDeal/);
});

test('refresh keeps product page filters and starts continuous loading from the first batch', async () => {
  const params = new URLSearchParams({ detailPage: '1', detailPageSize: '12', currency: 'USD', offerSort: 'updated', q: '月付', searchMode: 'literal' });
  window.history.replaceState({}, '', '/products/42?' + params); const calls = mockApi(); await renderWithOffers();
  await screen.findByText('¥12.5');
  const request = calls.find(url => url.searchParams.has('detailKind'));
  expect(request.searchParams.get('detailPage')).toBe('0');
  expect(request.searchParams.get('currency')).toBe('USD');
  expect(new URLSearchParams(window.location.search).get('currency')).toBe('USD');
  expect(request.searchParams.get('q')).toBe('月付');
  expect(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' })).toHaveValue('月付');
  expect(screen.getByRole('button', { name: '报价排序' })).toHaveTextContent('最近更新');
});

test('product 404 and service failure remain distinct and retry is available', async () => {
  window.history.replaceState({}, '', '/products/42'); mockApi({ status: 404 }); const view = await renderWithOffers();
  expect(await screen.findByRole('heading', { name: '商品不存在或已下架' })).toBeInTheDocument();
  expect(document.querySelector('meta[name="robots"]').content).toContain('noindex');
  view.unmount(); mockApi({ status: 503 }); await renderWithOffers();
  expect(await screen.findByRole('heading', { name: '商品暂时无法加载' })).toBeInTheDocument();
  mockApi(); fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Codex 手机接码' })).toBeInTheDocument();
});

test('merged product replaces URL and a list return restores filters and scroll position', async () => {
  window.history.replaceState({}, '', '/products/41'); mockApi({ merged: true }); const view = await renderWithOffers();
  await screen.findByRole('heading', { level: 1, name: product.name });
  expect(window.location.pathname).toBe('/products/42'); view.unmount();
  window.history.replaceState({}, '', '/?platform=openai&sort=price'); mockApi();
  const scrollTo = vi.fn(); vi.stubGlobal('scrollTo', scrollTo); Object.defineProperty(window, 'scrollY', { configurable: true, value: 420 });
  await renderWithOffers();
  const title = await screen.findByRole('button', { name: product.name });
  if (title.getAttribute('aria-expanded') !== 'true') fireEvent.click(title);
  fireEvent.click(within(title.closest('article')).getByRole('link', { name: `更多报价：${product.name}` }));
  await screen.findByRole('heading', { level: 1, name: product.name });
  fireEvent.click(screen.getByRole('link', { name: '返回' }));
  await waitFor(() => expect(window.location.pathname).toBe('/'));
  expect(new URLSearchParams(window.location.search).get('platform')).toBe('openai');
  expect(new URLSearchParams(window.location.search).get('sort')).toBe('price');
  await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 420));
});

test('restores list scroll only after the virtual rows have measurable height', async () => {
  measurement.automatic = false;
  window.history.replaceState({}, '', '/products/42');
  const scrollTo = vi.fn(); vi.stubGlobal('scrollTo', scrollTo); mockApi(); await renderWithOffers();
  await screen.findByRole('heading', { level: 1, name: product.name });
  scrollTo.mockClear();
  act(() => {
    window.history.replaceState({ catalogScroll: 250 }, '', '/?platform=openai&standardProductId=42');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await screen.findByRole('button', { name: product.name });
  expect(scrollTo).not.toHaveBeenCalled();
  await act(async () => measurement.callback(0));
  expect(scrollTo).not.toHaveBeenCalled();
  await act(async () => measurement.callback(1500));
  await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 250));
});

test('a fresh catalog load ignores an old saved position without reapplying it on refresh', async () => {
  window.history.replaceState({ catalogScroll: 900, catalogNewcomer: false }, '', '/');
  const scrollTo = vi.fn(); vi.stubGlobal('scrollTo', scrollTo);
  mockApi(); await renderWithOffers();
  await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 0));
  expect(scrollTo).not.toHaveBeenCalledWith(0, 900);
  expect(window.history.state).toMatchObject({ catalogNewcomer: false });
  scrollTo.mockClear();
  fireEvent.click(screen.getByRole('button', { name: '刷新价格' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '刷新价格' })).toHaveAttribute('aria-busy', 'false'));
  expect(scrollTo).not.toHaveBeenCalled();
});

test('product pages keep official prices accessible from the product header', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi(); await renderWithOffers();
  await screen.findByRole('heading', { level: 1, name: product.name });
  expect(screen.getByRole('button', { name: '官网正价参考' }).closest('header')).toHaveClass('product-page-heading');
});

test('out-of-range product pages keep the official price entry', async () => {
  window.history.replaceState({}, '', '/products/42?page=4');
  mockApi(); await renderWithOffers();
  await screen.findByRole('heading', { name: '商品分页不存在' });
  expect(screen.getByRole('button', { name: '官网正价参考' })).toBeInTheDocument();
});

test('an open official price panel survives product loading', async () => {
  window.history.replaceState({}, '', '/products/42');
  mockApi();
  const original = fetch;
  let resolveProduct;
  vi.stubGlobal('fetch', vi.fn((url, options) => {
    if (url === '/api/catalog/products/42') return new Promise(resolve => { resolveProduct = resolve; });
    if (url === '/api/official-reference/catalog') return Promise.resolve(Response.json({ apps: [] }));
    return original(url, options);
  }));
  await renderWithOffers();
  fireEvent.click(screen.getByRole('button', { name: '官网正价参考' }));
  await screen.findByRole('dialog', { name: '官网正价参考' });
  await act(async () => resolveProduct(Response.json(product)));
  await screen.findByRole('heading', { level: 1, name: product.name });
  expect(screen.getByRole('dialog', { name: '官网正价参考' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '关闭官网正价参考' }));
  expect(screen.getByRole('button', { name: '官网正价参考' })).toHaveFocus();
});

test('visibility restoration refreshes observed quotes without changing their price status', async () => {
  const calls = mockApi({ expires: true }); await renderWithOffers();
  await screen.findAllByText('¥12.5');
  await screen.findAllByText('预估');
  await waitFor(() => expect(document.querySelector('.tile-price.best')).toHaveTextContent('¥12.5'));
  expect(document.querySelector('.lowest-note')).toHaveTextContent('¥12.5');
  expect(screen.queryByText('¥0')).not.toBeInTheDocument();
  const before = calls.filter(url => url.pathname === '/api/catalog').length;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await waitFor(() => expect(calls.filter(url => url.pathname === '/api/catalog').length).toBeGreaterThan(before));
});

test('a failed visibility refresh preserves the last observed minimum', async () => {
  const api = mockApi({ expires: true });
  const fetchMock = globalThis.fetch;
  let release;
  vi.stubGlobal('fetch', vi.fn(async input => {
    if (new URL(input, 'http://localhost').pathname === '/api/catalog' && api.some(url => url.pathname === '/api/catalog')) {
      return new Promise(resolve => { release = resolve; });
    }
    return fetchMock(input);
  }));
  await renderWithOffers(); await screen.findAllByText('¥12.5');
  await screen.findAllByText('预估');
  await waitFor(() => expect(document.querySelector('.tile-price.best')).toHaveTextContent('¥12.5'));
  expect(document.querySelector('.lowest-note')).toHaveTextContent('¥12.5');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  await act(async () => release(Response.json({}, { status: 503 })));
  expect(await screen.findByRole('alert')).toHaveTextContent('商品加载失败');
  expect(document.querySelector('.tile-price.best')).toHaveTextContent('¥12.5');
});

test.each(['/', '/products/42'])('opens SKU details without data requests and keeps nested report and comparison layers on %s', async path => {
  window.history.replaceState({}, '', path);
  const calls = mockApi({ pair: true, tags: [{ name: 'bulk_purchase', value: 'supported' }, { name: 'sms_verification', value: 'unverified' }, { name: 'duration', value: 30 }, { name: 'subscription_warranty', value: '质保 12 天' }] });
  await renderWithOffers(); await screen.findAllByText('¥12.5');
  expect(screen.queryByRole('button', { name: '举报此报价' })).not.toBeInTheDocument();
  const trigger = screen.getAllByRole('button', { name: /商品说明$/ })[0]; trigger.focus();
  const dataCalls = () => calls.filter(url => url.pathname !== '/api/analytics/collect');
  const before = dataCalls().length; fireEvent.click(trigger);
  let details = screen.getByRole('dialog', { name: quote.name });
  expect(details).toHaveTextContent(quote.spec);
  expect(details).toHaveTextContent('订阅质保12天'); expect(details).toHaveTextContent('1个月');
  expect(dataCalls()).toHaveLength(before);
  fireEvent.click(within(details).getByRole('button', { name: '举报此报价' }));
  const report = screen.getByRole('dialog', { name: '举报此报价' });
  fireEvent.keyDown(report, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '举报此报价' })).not.toBeInTheDocument();
  expect(details).toBeInTheDocument();
  fireEvent.keyDown(details, { key: 'Escape' }); expect(trigger).toHaveFocus();
  fireEvent.click(screen.getAllByRole('checkbox', { name: /对比报价/ })[0]);
  openComparison();
  const comparison = screen.getByRole('dialog', { name: '报价对比' });
  fireEvent.click(within(comparison).getAllByRole('button', { name: '商品说明', exact: true })[0]);
  details = screen.getByRole('dialog', { name: quote.name });
  expect(details).toHaveTextContent(quote.spec);
  fireEvent.keyDown(details, { key: 'Escape' }); expect(comparison).toBeInTheDocument();
});

test('aggregate details reuse the selected SKU and closing its explanation preserves the parent dialog', async () => {
  mockApi({ tags: [{ name: 'subscription_warranty', value: '质保 12 天' }] }); await renderWithOffers();
  fireEvent.click(await screen.findByRole('button', { name: '25 条报价' }));
  const parent = await screen.findByRole('dialog', { name: /报价/ });
  const trigger = (await within(parent).findAllByRole('button', { name: '商品说明', exact: true }))[0]; trigger.focus(); fireEvent.click(trigger);
  const details = screen.getByRole('dialog', { name: quote.name });
  expect(details).toHaveTextContent('订阅质保12天'); expect(details).toHaveTextContent(quote.spec);
  fireEvent.keyDown(details, { key: 'Escape' });
  expect(parent).toBeInTheDocument(); expect(trigger).toHaveFocus();
});

test('switching merchant products never carries conditions from the previous SKU', async () => {
  mockApi({ tags: [{ name: 'subscription_warranty', value: '质保 12 天' }] }); await renderWithOffers();
  await screen.findByRole('button', { name: product.name });
  const triggers = screen.getAllByRole('button', { name: '商品说明', exact: true });
  fireEvent.click(triggers[0]); expect(screen.getByRole('dialog', { name: quote.name })).toHaveTextContent('订阅质保12天');
  fireEvent.click(screen.getByRole('button', { name: '关闭商品说明' })); fireEvent.click(triggers[1]);
  expect(screen.getByRole('dialog', { name: quote.name })).not.toHaveTextContent('订阅质保12天');
});

test.each(['/', '/products/42'])('prioritizes short coverage and actual minimum purchase on %s', async path => {
  window.history.replaceState({}, '', path);
  mockApi({ settlementQuantity: 5, tags: [{ name: 'subscription_warranty', value: '质保 12 天' }, { name: 'bulk_purchase', value: 'required' }, { name: 'sms_verification', value: 'unverified' }] });
  await renderWithOffers(); await screen.findAllByText('¥12.5');
  const facts = screen.getByLabelText('商品标签');
  expect([...facts.querySelectorAll('span')].map(element => element.textContent)).toEqual(['订阅质保12天', path === '/' ? '按5件实测' : '未接码']);
  fireEvent.click(within(facts).getByRole('button', { name: path === '/' ? '查看全部商品条件，另有 2 项' : '查看全部商品条件，另有 1 项' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('需批量购买');
});

test('retired terms do not create details or a summary shortcut', async () => {
  const value = '首次进入遇到异常，请提交截图，我们会重新发放一份';
  mockApi({ tags: [{ name: 'sms_verification', value: 'verified' }, { name: 'warranty_terms', value }] });
  await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  const facts = screen.getByLabelText('商品标签');
  expect([...facts.querySelectorAll('span')].map(element => element.textContent)).toEqual(['已接码']);
  expect(facts).not.toHaveTextContent(value);
  expect(within(facts).queryByRole('button', { name: '保障条款' })).not.toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: '商品说明', exact: true })[0]);
  expect(screen.getByRole('dialog')).not.toHaveTextContent(value);
});

test.each([false, true])('summary priorities do not depend on incoming tag order: %s', async reversed => {
  const tags = [{ name: 'region', value: 'us' }, { name: 'access_channel', value: 'web' }, { name: 'duration', value: 30 }, { name: 'subscription_override', value: '无' }];
  mockApi({ tags: reversed ? tags.reverse() : tags }); await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  expect([...screen.getByLabelText('商品标签').querySelectorAll('span')].map(element => element.textContent)).toEqual(['不可覆盖订阅', '美区']);
});

test('identical display values in different fields retain their identities and overflow count', async () => {
  mockApi({ tags: [{ name: 'access_channel', value: 'web' }, { name: 'supported_client', value: 'web' }, { name: 'region', value: 'us' }, { name: 'region', value: 'us' }] });
  await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  fireEvent.click(within(screen.getByLabelText('商品标签')).getByRole('button', { name: '查看全部商品条件，另有 1 项' }));
  const details = screen.getByRole('dialog');
  expect(details.querySelector('[data-field="access_channel"]')).toHaveTextContent('网页');
  expect(details.querySelector('[data-field="supported_client"]')).toHaveTextContent('支持web');
});

test.each([[365, '1年'], [360, '12个月'], [0.5, '12小时']])('numeric duration %s is consistent in cards and details', async (value, label) => {
  mockApi({ tags: [{ name: 'duration', value }] }); await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  expect(screen.getByLabelText('商品标签')).toHaveTextContent(label);
  fireEvent.click(screen.getAllByRole('button', { name: '商品说明', exact: true })[0]);
  expect(screen.getByRole('dialog')).toHaveTextContent(label);
});

test('cards and dialogs share access and tool labels without inferring exclusive support', async () => {
  mockApi({ tags: [{ name: 'access_channel', value: 'web' }, { name: 'supported_client', value: 'codex' }, { name: 'supported_client', value: 'sub2api' }] });
  await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  expect(screen.getByLabelText('商品标签')).toHaveTextContent('网页支持Codex');
  fireEvent.click(within(screen.getByLabelText('商品标签')).getByRole('button', { name: '查看全部商品条件，另有 1 项' }));
  expect(screen.getByRole('dialog')).toHaveTextContent('支持Sub2API');
  expect(screen.getByRole('dialog')).not.toHaveTextContent('仅支持');
});

test('duration qualifiers remain visible with current product regions', async () => {
  mockApi({ tags: [{ name: 'region', value: 'us' }, { name: 'duration', value: { kind: 'approx', days: 90 } }] });
  await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  fireEvent.click(screen.getAllByRole('button', { name: '商品说明', exact: true })[0]);
  const dialog = screen.getByRole('dialog'); expect(dialog).toHaveTextContent('美区'); expect(dialog).toHaveTextContent('约3个月');
});

test('summarizes additional tags with only their count', async () => {
  mockApi({ tags: [
    { name: 'bulk_purchase', value: 'required' }, { name: 'access_channel', value: 'web' },
    { name: 'sms_verification', value: 'verified' }, { name: 'duration', value: 30 },
  ] });
  await renderWithOffers(); await screen.findByRole('button', { name: product.name });
  const facts = screen.getByLabelText('商品标签');
  const more = within(facts).getByRole('button', { name: '查看全部商品条件，另有 2 项' });
  expect(more).toHaveTextContent('+2');
  expect(facts).not.toHaveTextContent(/条件，请查看商品说明/);
  fireEvent.click(more);
  const details = screen.getByRole('dialog', { name: quote.name });
  expect(details).toHaveTextContent('网页');
  expect(details).toHaveTextContent('1个月');
});

test.each(['/', '/products/42'])('resizing switches the one/two-condition budget and keeps the overflow count accurate on %s', async path => {
  window.history.replaceState({}, '', path);
  const listeners = new Set();
  const media = { matches: false, addEventListener: vi.fn((_event, listener) => listeners.add(listener)), removeEventListener: vi.fn((_event, listener) => listeners.delete(listener)) };
  vi.stubGlobal('matchMedia', vi.fn(() => media));
  mockApi({ tags: [
    { name: 'subscription_warranty', value: '质保 12 天' }, { name: 'subscription_override', value: '无' },
    { name: 'sms_verification', value: 'unverified' }, { name: 'bulk_purchase', value: 'supported' },
  ] });
  await renderWithOffers();
  const facts = await screen.findByRole('group', { name: '商品标签' });
  expect([...facts.querySelectorAll('span')].map(tag => tag.textContent)).toEqual(['订阅质保12天']);
  fireEvent.click(within(facts).getByRole('button', { name: '查看全部商品条件，另有 3 项' }));
  const details = screen.getByRole('dialog', { name: quote.name });
  for (const text of ['订阅质保12天', '不可覆盖订阅', '未接码', '支持批量购买']) expect(details).toHaveTextContent(text);
  fireEvent.click(within(details).getByRole('button', { name: '关闭商品说明' }));
  await act(async () => { media.matches = true; listeners.forEach(listener => listener({ matches: true })); });
  expect([...facts.querySelectorAll('span')].map(tag => tag.textContent)).toEqual(['订阅质保12天', '不可覆盖订阅']);
  expect(within(facts).getByRole('button', { name: '查看全部商品条件，另有 2 项' })).toHaveTextContent('+2');
});
