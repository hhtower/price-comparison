import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import PublicPage from './PublicPage.jsx';

const features = [
  ['team_owner', '母号'], ['team_seat', '席位'],
  ['team_rotating', '轮转（短效）'], ['team_non_rotating', '非轮转（长效）'],
];
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

function setup({ tier = 'team', query = '', scoped = false, family = 'openai', product = 'chatgpt', platform = '', kinds = features } = {}) {
  const requests = [];
  const groups = kinds.map(([kind], index) => {
    const offer = { productId: kind, shopId: '1', shop: '会员店', name: `报价${index}`, membershipKind: kind,
      price: String(10 + index), currency: 'CNY', inStock: true, tags: [] };
    return { kind, offers: [offer], shopCount: 1, productCount: 1, minPrice: offer.price };
  });
  const item = { id: '17', name: product === 'email' ? 'Google邮箱' : family === 'anthropic' ? (tier === 'team_5x' ? 'Claude Team Premium' : 'Claude Team') : tier === 'team' ? 'ChatGPT Team' : 'ChatGPT Premium',
    platform: family, identity: { family, product, tier }, isAiMembership: product !== 'email',
    membershipGroups: groups, offers: groups.flatMap(group => group.offers), shopCount: 1, productCount: groups.length };
  const catalog = [item,
    { id: '18', name: 'ChatGPT Plus', platform: 'openai', isAiMembership: true, identity: { family: 'openai', product: 'chatgpt', tier: 'plus' } },
    { id: '19', name: 'Claude Team Premium 席位', platform: 'anthropic', isAiMembership: true, identity: { family: 'anthropic', product: 'claude', tier: 'team_5x' } },
    { id: '20', name: 'Gmail 邮箱', platform: 'google', isAiMembership: false },
    { id: '21', name: 'Claude Team', platform: 'anthropic', isAiMembership: true, identity: { family: 'anthropic', product: 'claude', tier: 'team' } },
  ];
  window.history.replaceState({}, '', '/?' + new URLSearchParams({ q: query, platform, ...(scoped ? { standardProductId: '17' } : {}) }));
  vi.stubGlobal('fetch', vi.fn(async input => {
    const url = new URL(input, 'http://localhost');
    requests.push(url);
    if (url.pathname === '/api/analytics/collect') return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/facets')) return Response.json({ tagFacets: [] });
    if (url.pathname.endsWith('/coverage')) return Response.json({ shopCount: 1, productCount: 4 });
    if (url.pathname === '/api/catalog/products') return Response.json({ items: catalog });
    if (url.pathname === '/api/catalog/products/17') return Response.json(item);
    return Response.json({ items: [item], total: 1, offerTotal: 4, platformFacets: ['openai'] });
  }));
  render(<VirtuosoMockContext.Provider value={{ viewportHeight: 1600, itemHeight: 300 }}><PublicPage /></VirtuosoMockContext.Provider>);
  return { requests, item };
}

test('Google邮箱 has five separately priced cards without subscription promises', async () => {
  const kinds = [['gmail_enterprise', '企业'], ['gmail_challenge', '人机'], ['gmail_appeal', '需申诉'], ['gmail_code', '仅收码'], ['gmail_personal', '个人']];
  setup({ tier: 'standard', family: 'google', product: 'email', kinds });
  for (const [kind, label] of kinds) {
    const title = await screen.findByRole('button', { name: `Google邮箱 · ${label}` });
    const card = title.closest('article');
    expect(card.textContent).not.toContain('商家保订阅');
    fireEvent.click(title);
    expect(within(card).getByRole('link', { name: `更多报价：Google邮箱 · ${label}` }))
      .toHaveAttribute('href', `/products/17/features/${kind}`);
  }
});

test.each([
  { tier: 'team' }, { tier: 'team_5x' },
  { family: 'anthropic', product: 'claude', tier: 'team' },
  { family: 'anthropic', product: 'claude', tier: 'team_5x' },
])('%j shows only its four feature filters and labels grouped cards', async identity => {
  const { requests, item } = setup({ ...identity, scoped: true });
  for (const [kind, label] of features) {
    const title = await screen.findByRole('button', { name: `${item.name} · ${label}` });
    const card = title.closest('article');
    expect(card.textContent.includes('商家保订阅')).toBe(['team_owner', 'team_seat'].includes(kind));
    fireEvent.click(title);
    expect(within(card).getByRole('link', { name: `更多报价：${item.name} · ${label}` }))
      .toHaveAttribute('href', `/products/17/features/${kind}`);
  }
  fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
  const group = await screen.findByRole('group', { name: 'AI会员类型' });
  expect(within(group).getAllByRole('checkbox')).toHaveLength(4);
  for (const [, label] of features) expect(within(group).getByRole('checkbox', { name: label })).not.toBeChecked();
  fireEvent.click(within(group).getByRole('checkbox', { name: '非轮转（长效）' }));
  fireEvent.click(screen.getByRole('button', { name: /^应用筛选/ }));
  await waitFor(() => expect(requests.filter(url => url.pathname === '/api/catalog').at(-1)
    .searchParams.getAll('membershipKind')).toEqual(['team_non_rotating']));
});

test.each([
  ['母号', 'team_owner'], ['席位', 'team_seat'], ['轮转', 'team_rotating'],
  ['非轮转', 'team_non_rotating'], ['短效', 'team_rotating'], ['长效', 'team_non_rotating'],
  ['轮转（短效）', 'team_rotating'], ['非轮转（长效）', 'team_non_rotating'],
])('global feature search consumes %s in a mixed catalog', async (query, kind) => {
  const { requests } = setup({ query });
  await waitFor(() => {
    const request = requests.filter(url => url.pathname === '/api/catalog').at(-1);
    expect(request?.searchParams.get('q')).toBe('');
    expect(request.searchParams.getAll('membershipKind')).toEqual([kind]);
    expect(request.searchParams.get('newcomer')).toBe('false');
  });
});

test.each([
  { query: 'Claude Team 席位', platform: 'claude' },
  { query: 'Claude Team Standard 标准席位', platform: 'anthropic' },
  { query: 'Claude Pro 母号', platform: 'anthropic' },
  { query: 'Gmail 母号' },
  { query: 'ChatGPT Plus 母号' },
  { query: '不要非轮转' },
  { query: '非轮转', scoped: true, family: 'anthropic', product: 'claude', tier: 'pro' },
])('keeps feature words literal outside Team scope: %j', async options => {
  const { requests } = setup(options);
  await waitFor(() => {
    const request = requests.filter(url => url.pathname === '/api/catalog').at(-1);
    expect(request?.searchParams.get('q')).toBe(options.query);
    expect(request.searchParams.getAll('membershipKind')).toEqual([]);
  });
});

test.each([false, true])('Claude seat wording remains a literal search (selected=%s)', async scoped => {
  const { requests } = setup({ family: 'anthropic', product: 'claude', tier: 'pro', query: 'Claude 席位', scoped });
  await waitFor(() => {
    const request = requests.filter(url => url.pathname === '/api/catalog').at(-1);
    expect(request?.searchParams.get('q')).toBe('Claude 席位');
    expect(request.searchParams.getAll('membershipKind')).toEqual([]);
  });
});

test('old Team feature words are not mapped or sent as removed feature filters', async () => {
  const { requests } = setup({ query: 'ChatGPT Team 代充', scoped: true });
  await waitFor(() => {
    const request = requests.filter(url => url.pathname === '/api/catalog').at(-1);
    expect(request?.searchParams.get('q')).toBe('ChatGPT Team 代充');
    expect(request.searchParams.getAll('membershipKind')).toEqual([]);
  });
});

test.each([
  ['ChatGPT Team 母号', ['team_owner'], 'ChatGPT Team'],
  ['ChatGPT Team 席位', ['team_seat'], 'ChatGPT Team'],
  ['ChatGPT Team 长效', ['team_non_rotating'], 'ChatGPT Team'],
  ['ChatGPT Team 短效', ['team_rotating'], 'ChatGPT Team'],
  ['ChatGPT Team 非轮转', ['team_non_rotating'], 'ChatGPT Team'],
  ['ChatGPT Team 轮转', ['team_rotating'], 'ChatGPT Team'],
  ['ChatGPT Team 非轮转（长效）', ['team_non_rotating'], 'ChatGPT Team'],
  ['ChatGPT Team 轮转（短效）', ['team_rotating'], 'ChatGPT Team'],
  ['ChatGPT Team · 母号', ['team_owner'], 'ChatGPT Team'],
  ['ChatGPT Team · 席位', ['team_seat'], 'ChatGPT Team'],
  ['ChatGPT Team · 轮转（短效）', ['team_rotating'], 'ChatGPT Team'],
  ['ChatGPT Team · 非轮转（长效）', ['team_non_rotating'], 'ChatGPT Team'],
  ['Claude Team Standard 标准席位 · 轮转（短效）', ['team_rotating'], 'Claude Team Standard 标准席位'],
  ['Claude Team Premium 高级席位 · 非轮转（长效）', ['team_non_rotating'], 'Claude Team Premium 高级席位'],
  ['ChatGPT Team 不要轮转', [], 'ChatGPT Team 不要轮转'],
  ['ChatGPT Team 不要非轮转', [], 'ChatGPT Team 不要非轮转'],
  ['ChatGPT Team 非轮转 未说明共享', [], 'ChatGPT Team 非轮转 未说明共享'],
])('search preserves complete Team phrases and explicit negation: %s', async (query, kinds, text) => {
  const { requests } = setup({ query });
  await waitFor(() => {
    const request = requests.filter(url => url.pathname === '/api/catalog').at(-1);
    expect(request?.searchParams.get('q')).toBe(text);
    expect(request.searchParams.getAll('membershipKind')).toEqual(kinds);
  });
});


test.each(features.flatMap(([kind, label]) => [false, true].map(scoped => [kind, label, scoped])))('Claude Premium search consumes %s / %s (selected=%s)', async (kind, label, scoped) => {
  const platform = 'anthropic';
  const { requests } = setup({ family: 'anthropic', product: 'claude', tier: 'team_5x',
    query: 'Claude Team Premium · ' + label, scoped, platform });
  await waitFor(() => {
    const request = requests.filter(url => url.pathname === '/api/catalog').at(-1);
    expect(request?.searchParams.get('q')).toBe('Claude Team Premium');
    expect(request.searchParams.get('platform')).toBe(platform);
    expect(request.searchParams.getAll('membershipKind')).toEqual([kind]);
    expect(request.searchParams.get('newcomer')).toBe('false');
  });
});

test.each(['Claude Team 席位', 'Claude Team Standard 席位', 'Claude Team Premium 席位', 'Claude Team 5x 席位'])('Claude Team explicit identity search: %s', async query => {
  const { requests } = setup({ query });
  await waitFor(() => {
    const request = requests.filter(url => url.pathname === '/api/catalog').at(-1);
    expect(request?.searchParams.get('q')).toBe(query.replace(' 席位', ''));
    expect(request.searchParams.getAll('membershipKind')).toEqual(['team_seat']);
  });
});


test.each(features.flatMap(([, label]) => [false, true].map(scoped => [label, scoped])))('raw claude platform keeps %s literal (selected=%s)', async (label, scoped) => {
  const query = 'Claude Team Premium · ' + label;
  const { requests } = setup({ family: 'anthropic', product: 'claude', tier: 'team_5x', query, scoped, platform: 'claude' });
  await waitFor(() => {
    const request = requests.filter(url => url.pathname === '/api/catalog').at(-1);
    expect(request?.searchParams.get('q')).toBe(query);
    expect(request.searchParams.get('platform')).toBe('claude');
    expect(request.searchParams.getAll('membershipKind')).toEqual([]);
  });
});
