import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import App from './App.jsx';
import './AssistantPage.jsx';
import { OfferExtrasContext, ProductMarketContext } from './PublicPage.jsx';

const originalHead = document.head.innerHTML;
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); document.head.innerHTML = originalHead; });
const product = { id: '42', name: 'ChatGPT GO', platform: 'openai', isAiMembership: true };
const offer = { productId: 'sku', shopId: '7', shop: '会员店', name: '租号报价', membershipKind: 'rental', price: '10', currency: 'CNY', inStock: true, tags: [] };
function mockApi({ ai = true, merged = false, identity, kind = 'rental', name = product.name, assistant = false } = {}) {
  const requests = [];
  const currentProduct = { ...product, name, identity, isAiMembership: ai };
  const currentOffer = { ...offer, membershipKind: kind };
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async input => {
    const url = new URL(input, 'http://localhost');
    requests.push(url);
    if (url.pathname.endsWith('/price-history')) return Response.json({ points: [] });
    if (url.pathname === '/api/catalog/products/41' && merged) return Response.json({ id: '41', mergedIntoId: '42' });
    if (url.pathname === '/api/catalog/products/42') return Response.json(currentProduct);
    if (url.pathname === '/api/catalog/facets') return Response.json({ tagFacets: [] });
    if (url.pathname === '/api/catalog') {
      const page = Number(url.searchParams.get('detailPage') || 0);
      const shops = url.searchParams.get('detailKind') === 'shops';
      return Response.json({ total: 1, platformFacets: ['openai'], items: [{ ...currentProduct, offers: [currentOffer], shopCount: 1, productCount: 25,
        membershipGroups: [{ kind, shopCount: 1, productCount: 25, minPrice: '10', maxPrice: '10', offers: [currentOffer] }],
        ...(url.searchParams.has('detailKind') ? { detail: { total: 25, page, pageSize: 12,
          entries: shops ? [{ key: '7', name: '会员店', count: 25, offer: currentOffer }] : [{ ...currentOffer, name: '租号报价' + page }] } } : {}) }] });
    }
    if (url.pathname === '/api/assistant/status') return Response.json({ enabled: assistant });
    if (url.pathname === '/api/assistant/sessions') return Response.json({ sessionId: crypto.randomUUID(), accessToken: 'test', revision: 0 });
    return Response.json({ items: [], enabled: false });
  }));
  return requests;
}
function mount(path) {
  window.history.replaceState({}, '', path);
  return render(<VirtuosoMockContext.Provider value={{ viewportHeight: 900, itemHeight: 300 }}><App /></VirtuosoMockContext.Provider>);
}
function expectScope(requests, kind = 'rental') {
  const scoped = requests.filter(url => url.searchParams.has('detailKind') || url.pathname.endsWith('/price-history') || url.pathname.endsWith('/facets'));
  expect(scoped.length).toBeGreaterThan(0);
  for (const url of scoped) {
    expect(url.searchParams.getAll('membershipKind')).toEqual([kind]);
    expect(url.searchParams.get('newcomer')).toBe('false');
  }
}

test('assistant follows the loaded product and feature, not arbitrary query text', async () => {
  mockApi({ assistant: true });
  mount('/products/42/features/rental?platform=anthropic');
  await screen.findByRole('heading', { name: 'ChatGPT GO · 租号', level: 1 });
  const launcher = await screen.findByRole('button', { name: '打开导购助手' });
  const panel = document.getElementById(launcher.getAttribute('aria-controls'));
  panel.show = panel.showModal;
  fireEvent.click(launcher);
  const dialog = screen.getByRole('dialog', { name: '导购助手' });
  expect(await within(dialog).findByRole('button', { name: 'ChatGPT GO · 租号 现在多少钱？' })).toBeVisible();
  history.pushState({}, '', '/products/42');
  fireEvent(window, new PopStateEvent('popstate'));
  expect(await within(dialog).findByRole('button', { name: 'ChatGPT GO 现在多少钱？' })).toBeVisible();
  fireEvent.click(within(dialog).getByRole('button', { name: '设置' }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '识别当前筛选' }));
  expect(within(dialog).getByRole('button', { name: 'ChatGPT Plus 现在多少钱？' })).toBeVisible();
  expect(within(dialog).queryByRole('button', { name: /ChatGPT GO/ })).toBeNull();
});

test('homepage feature link opens a fixed feature page and feature modal cannot reset its scope', async () => {
  const requests = mockApi();
  mount('/');
  const title = await screen.findByRole('button', { name: 'ChatGPT GO · 租号' });
  fireEvent.click(within(title.closest('article')).getByRole('button', { name: '25 条报价' }));
  const dialog = await screen.findByRole('dialog', { name: 'ChatGPT GO · 租号 · 报价' });
  fireEvent.click(within(dialog).getByRole('button', { name: '重置' }));
  expect(within(dialog).queryByRole('switch', { name: '新手' })).not.toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: '筛选', exact: true })).toBeInTheDocument();
  await within(dialog).findByText(/^租号报价0/);
  expectScope(requests);
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭报价详情' }));
  fireEvent.click(title);
  const link = within(title.closest('article')).getByRole('link', { name: '更多报价：ChatGPT GO · 租号' });
  expect(link).toHaveAttribute('href', '/products/42/features/rental');
  fireEvent.click(link);
  await screen.findByRole('heading', { name: 'ChatGPT GO · 租号', level: 1 });
  expect(window.location.pathname).toBe('/products/42/features/rental');
});

test('extra offer conditions scope details and reset without mislabelling product history', async () => {
  const requests = mockApi();
  history.replaceState({}, '', '/products/42/features/rental?offerCondition=plan-a');
  const Filter = ({ value, onChange }) => <button onClick={() => onChange('plan-b')}>{value || '所有方案'}</button>;
  render(<OfferExtrasContext.Provider value={{ Filter }}><App /></OfferExtrasContext.Provider>);
  const scopes = () => requests.filter(url => url.searchParams.has('detailKind')).map(url => url.searchParams.get('offerCondition'));
  await waitFor(() => expect(scopes()).toContain('plan-a'));
  fireEvent.click(screen.getByRole('button', { name: 'plan-a' }));
  await waitFor(() => expect(scopes()).toContain('plan-b'));
  expect(requests.some(url => url.pathname.endsWith('/price-history') && !url.searchParams.has('productId'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '重置' }));
  await waitFor(() => expect(scopes()).toContain(null));
  expect(window.location.search).not.toContain('offerCondition');
});

test('feature headers pass the fixed scope to the market extension independently of offer filters', async () => {
  mockApi();
  history.replaceState({}, '', '/products/42/features/rental?quantity=3&membershipKind=account');
  const Market = vi.fn(() => null);
  render(<ProductMarketContext.Provider value={Market}><App /></ProductMarketContext.Provider>);
  await screen.findByRole('heading', { name: 'ChatGPT GO · 租号', level: 1 });
  expect(Market.mock.calls.at(-1)[0]).toEqual({ standardProductId: '42', feature: 'rental' });
});

test('route kind overrides malicious query and stays fixed after reset, clear, search, sort and shop navigation', async () => {
  const requests = mockApi();
  mount('/products/42/features/rental?membershipKind=account&membershipKind=top_up&newcomer=true&priceMax=50');
  await screen.findByRole('heading', { name: 'ChatGPT GO · 租号', level: 1 });
  await screen.findByText(/^租号报价0/);
  expect(screen.queryByRole('switch', { name: '新手' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '筛选（1）' }));
  expect(screen.queryByRole('group', { name: 'AI会员类型' })).not.toBeInTheDocument();
  fireEvent.click(await screen.findByRole('button', { name: '清除全部', exact: true }));
  fireEvent.click(screen.getByRole('button', { name: '应用筛选', exact: true }));
  expect(screen.getByRole('button', { name: '筛选', exact: true })).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索商品名称、描述或规格' }), { target: { value: '成品号' } });
  fireEvent.submit(screen.getByRole('form', { name: '详情查询' }));
  await waitFor(() => expect(requests.some(url => url.searchParams.get('q') === '成品号')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: '报价排序' }));
  fireEvent.click(screen.getByRole('button', { name: '最近更新' }));
  fireEvent.click(screen.getByRole('button', { name: '重置', exact: true }));
  fireEvent.click(screen.getByRole('button', { name: '按商铺', exact: true }));
  fireEvent.click(await screen.findByRole('button', { name: /会员店.*另有 24 条报价/ }));
  await waitFor(() => expect(requests.some(url => url.searchParams.get('shopId') === '7')).toBe(true));
  expectScope(requests);
});

test.each(['42', '41'])('refresh and merge preserve feature canonical, schema and bookmarked batch: %s', async id => {
  const requests = mockApi({ merged: true });
  mount('/products/' + id + '/features/rental?page=2&membershipKind=short_term&newcomer=true');
  await screen.findByRole('heading', { name: 'ChatGPT GO · 租号', level: 1 });
  await screen.findByText(/^租号报价1/);
  expect(window.location.pathname).toBe('/products/42/features/rental');
  expect(document.title).toContain('租号');
  expect(new URL(document.head.querySelector('link[rel="canonical"]').href).pathname).toBe('/products/42/features/rental');
  expect(new URL(document.head.querySelector('link[rel="canonical"]').href).search).toBe('?page=2');
  expect(screen.queryByRole('link', { name: '上一页报价' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '下一页报价' })).not.toBeInTheDocument();
  expect(document.getElementById('page-structured-data').textContent).toContain('租号');
  expect(requests.some(url => url.searchParams.get('detailPage') === '1')).toBe(true);
  expectScope(requests);
});

test.each([['/products/42/features/unknown', true], ['/products/42/features/rental/extra', true], ['/products/42/features/rental', false]])('rejects invalid or non-AI feature routes: %s', async (path, ai) => {
  const requests = mockApi({ ai });
  mount(path);
  expect(await screen.findByRole('alert')).toHaveTextContent('商品特性不存在');
  expect(requests.some(url => url.searchParams.has('detailKind') || url.pathname.endsWith('/price-history'))).toBe(false);
  expect(document.head.querySelector('meta[name="robots"]').content).toBe('noindex, nofollow');
});

test.each(['team', 'team_5x'].flatMap(tier => ['account', 'top_up', 'top_up_half_price', 'rental', 'short_term'].map(kind => [tier, kind])))('rejects legacy feature routes for GPT %s / %s without requesting offers', async (tier, kind) => {
  const requests = mockApi({ identity: { family: 'openai', product: 'chatgpt', tier } });
  mount(`/products/42/features/${kind}`);
  expect(await screen.findByRole('alert')).toHaveTextContent('商品特性不存在');
  expect(requests.some(url => url.searchParams.has('detailKind') || url.pathname.endsWith('/price-history'))).toBe(false);
  expect(document.head.querySelector('meta[name="robots"]').content).toBe('noindex, nofollow');
});

test.each([
  ['team_owner', '母号'], ['team_seat', '席位'],
  ['team_rotating', '轮转（短效）'], ['team_non_rotating', '非轮转（长效）'],
])('Team feature route %s keeps offers and history scoped', async (kind, label) => {
  const requests = mockApi({ identity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' }, kind, name: 'ChatGPT Premium' });
  mount(`/products/42/features/${kind}?membershipKind=account&newcomer=true`);
  await screen.findByRole('heading', { name: `ChatGPT Premium · ${label}`, level: 1 });
  await screen.findByText(/^租号报价0/);
  expectScope(requests, kind);
  expect(screen.queryByRole('switch', { name: '新手' })).not.toBeInTheDocument();
});

test('Team features are unavailable to unrelated subscriptions', async () => {
  const requests = mockApi({ identity: { family: 'anthropic', product: 'claude', tier: 'pro' } });
  mount('/products/42/features/team_owner');
  expect(await screen.findByRole('alert')).toHaveTextContent('商品特性不存在');
  expect(requests.some(url => url.searchParams.has('detailKind'))).toBe(false);
});


for (const [tier, name] of [['team', 'Claude Team Standard 标准席位'], ['team_5x', 'Claude Team Premium 高级席位']]) test.each([
  ['team_owner', '母号'], ['team_seat', '席位'],
  ['team_rotating', '轮转（短效）'], ['team_non_rotating', '非轮转（长效）'],
])(`${name} feature route %s keeps offers and history scoped`, async (kind, label) => {
  const requests = mockApi({ identity: { family: 'anthropic', product: 'claude', tier }, kind, name });
  mount('/products/42/features/' + kind + '?membershipKind=account&newcomer=true');
  const displayName = tier === 'team' ? 'Claude Team' : 'Claude Team Premium';
  await screen.findByRole('heading', { name: displayName + ' · ' + label, level: 1 });
  await screen.findByText(/^租号报价0/);
  expectScope(requests, kind);
  expect(screen.queryByRole('switch', { name: '新手' })).not.toBeInTheDocument();
});

test.each(['account', 'top_up', 'rental', 'short_term'])('Claude Premium rejects legacy feature route %s', async kind => {
  const requests = mockApi({ identity: { family: 'anthropic', product: 'claude', tier: 'team_5x' } });
  mount('/products/42/features/' + kind);
  expect(await screen.findByRole('alert')).toHaveTextContent('商品特性不存在');
  expect(requests.some(url => url.searchParams.has('detailKind') || url.pathname.endsWith('/price-history'))).toBe(false);
});
