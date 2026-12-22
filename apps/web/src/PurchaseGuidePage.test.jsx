import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import App from './App.jsx';
import PurchaseGuide from './PurchaseGuide.jsx';
import { PURCHASE_GUIDE_CONTENT, PURCHASE_GUIDE_FIELDS, PURCHASE_GUIDE_GROUPS } from '@price-comparison/catalog/purchase-guide-content';

afterEach(() => { cleanup(); window.history.replaceState({}, '', '/'); });

vi.mock('./AssistantWidget.jsx', () => ({ default: ({ starterSubject }) => <aside>{starterSubject}</aside> }));

test('自定义指南可更新助手推荐主题，离开指南后不带入其他页面', () => {
  history.replaceState({}, '', '/guide');
  render(<App guideContent={({ onAssistantSubjectChange }) =>
    <button onClick={() => onAssistantSubjectChange('个人订阅')}>选择需求</button>} />);
  fireEvent.click(screen.getByRole('button', { name: '选择需求' }));
  expect(screen.getByRole('complementary')).toHaveTextContent('个人订阅');
  history.replaceState({}, '', '/tools');
  fireEvent(window, new PopStateEvent('popstate'));
  expect(screen.getByRole('complementary')).toBeEmptyDOMElement();
});

test('延迟加载的指南在内容就绪前保留自定义页面布局', () => {
  window.history.replaceState({}, '', '/guide');
  const Deferred = React.lazy(() => new Promise(() => {}));
  render(<App guideFallback={<main role="status" aria-label="选购指南占位" />} guideContent={<Deferred />} />);
  expect(screen.getByRole('status', { name: '选购指南占位' })).toBeVisible();
});

test.each([['/market?q=test', '/market?q=test'], ['https://example.org/', '/']])('custom guide layouts receive a checked return path for %s', (source, expected) => {
  window.history.replaceState({}, '', `/guide?returnTo=${encodeURIComponent(source)}#term`);
  render(<App catalogPage={{ path: '/market' }} guideContent={({ returnHref }) => <main>
    <a href={returnHref}>返回</a><details><summary>说明</summary><p id="term">术语</p></details>
  </main>} />);
  expect(screen.getByRole('main')).toBeVisible();
  expect(screen.getByRole('link')).toHaveAttribute('href', expected);
  expect(screen.getByText('术语')).toBeVisible();
});

test('custom guide content preserves nested term links and the product return path', () => {
  window.history.replaceState({}, '', '/guide?returnTo=%2Fproducts%2F42#duration');
  render(<App guideContent={<><h2>快速选购</h2><details><summary>完整定义</summary><PurchaseGuide full /></details></>} />);
  expect(screen.getByText('快速选购')).toBeVisible();
  expect(document.getElementById('duration')).toBeVisible();
  expect(screen.getByRole('link', { name: '返回商品详情' })).toHaveAttribute('href', '/products/42');
});

test('guide is directly readable with stable field anchors and ordinary navigation links', () => {
  window.history.replaceState({}, '', '/guide/?from=offer#duration');
  const { container } = render(<App />);
  expect(screen.getByRole('heading', { level: 1, name: '选购指南' })).toBeInTheDocument();
  for (const [name, field] of Object.entries(PURCHASE_GUIDE_FIELDS)) {
    expect(document.getElementById(name)).toHaveTextContent(field.explanation);
  }
  expect(document.getElementById('duration')).toBeVisible();
  expect(screen.getByRole('link', { name: '返回商品列表' })).toHaveAttribute('href', '/');
  expect(document.querySelector('link[rel="canonical"]')).toHaveAttribute('href', 'https://price.yufu.pub/guide');
});

test('guide opens additional terms before scrolling to field and group anchors', () => {
  window.history.replaceState({}, '', '/guide#duration');
  const { container } = render(<App />);
  expect(document.getElementById('duration').closest('details')).toHaveAttribute('open');
  expect(document.getElementById('region')).toBeVisible();
  const delivery = document.getElementById('region');
  delivery.scrollIntoView = vi.fn();
  window.history.replaceState({}, '', '/guide#region');
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  expect(delivery.scrollIntoView).toHaveBeenCalledOnce();
  expect(delivery).toBeVisible();
  expect(delivery.closest('details')).toHaveAttribute('open');
  document.getElementById('guide-more').open = false;
  window.history.replaceState({}, '', '/guide#guide-usage');
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  expect(document.getElementById('access_channel')).toBeVisible();
  expect(document.getElementById('guide-more')).toHaveAttribute('open');
  expect(container.querySelector('#guide-warranty_terms')).toBeNull();
  expect(container.querySelector('#guide-scenarios').tagName).toBe('H2');
});

test.each(['guide-checklist', 'guide-fields', 'guide-2fa'])('guide opens more information for the %s anchor', anchor => {
  window.history.replaceState({}, '', `/guide#${anchor}`);
  render(<App />);
  expect(document.getElementById(anchor)).toBeVisible();
  expect(document.getElementById('guide-more')).toHaveAttribute('open');
});


test('homepage guide stays a lightweight link without expanded instructions', () => {
  const { container } = render(<PurchaseGuide />);
  expect(container).toHaveTextContent('第一次购买？');
  expect(container.querySelector('details')).toBeNull();
  expect(container.querySelector('ol')).toBeNull();
  expect(container.querySelector('h2')).toBeNull();
  expect(screen.getByRole('link', { name: /查看选购说明/ })).toHaveAttribute('href', '/guide');
});

test('guide entry carries the product URL including search and filters', () => {
  const source = '/products/42?keyword=%E6%9C%88%E4%BB%98&offerSort=priceDesc';
  window.history.replaceState({}, '', source);
  render(<PurchaseGuide />);
  const url = new URL(screen.getByRole('link', { name: /查看选购说明/ }).href);
  expect(url.pathname).toBe('/guide');
  expect(url.searchParams.get('returnTo')).toBe(source);
});

test.each(['/products/42', '/products/42/features/account', '/products/42/features/top_up', '/products/42/features/rental', '/products/42/features/short_term',
  '/products/42/features/team_owner', '/products/42/features/team_seat', '/products/42/features/team_rotating', '/products/42/features/team_non_rotating'])('guide returns to the originating detail %s after opening a field anchor', path => {
  const source = path + '?keyword=%E6%9C%88%E4%BB%98&offerSort=priceDesc';
  window.history.replaceState({}, '', `/guide?returnTo=${encodeURIComponent(source)}#duration`);
  render(<App />);
  expect(screen.getByRole('link', { name: '返回商品详情' })).toHaveAttribute('href', source);
});

test('guide entry uses the latest filters when the URL changes after rendering', () => {
  window.history.replaceState({}, '', '/products/42?offerSort=price');
  render(<PurchaseGuide />);
  const source = '/products/42?offerSort=priceDesc';
  window.history.replaceState({}, '', source);
  const link = screen.getByRole('link', { name: /查看选购说明/ });
  fireEvent.contextMenu(link);
  expect(new URL(link.href).searchParams.get('returnTo')).toBe(source);
});

test.each([
  ['/browse?platform=openai#offers', true], ['/browse/?page=2', true], ['/browse/orders', false], ['https://example.com/browse', false],
])('only the configured catalog route is a valid additional return path: %s', (source, allowed) => {
  window.history.replaceState({}, '', `/guide?returnTo=${encodeURIComponent(source)}`);
  render(<App catalogPage={{ path: '/browse' }} />);
  expect(screen.getByRole('link', { name: '返回商品列表' })).toHaveAttribute('href', allowed ? source : '/');
});

test('guide returns to the filtered homepage', () => {
  const source = '/?q=Plus&platform=openai';
  window.history.replaceState({}, '', `/guide?returnTo=${encodeURIComponent(source)}`);
  render(<App />);
  expect(screen.getByRole('link', { name: '返回商品列表' })).toHaveAttribute('href', source);
});

test.each(['https://example.com/products/42', '//example.com/products/42', '/admin', 'javascript:alert(1)', '/products/42/features/invalid', '/products/42/features/rental/extra', 'https://example.com/products/42/features/rental'])('guide rejects unrelated return destinations: %s', source => {
  window.history.replaceState({}, '', `/guide?returnTo=${encodeURIComponent(source)}`);
  render(<App />);
  expect(screen.getByRole('link', { name: '返回商品列表' })).toHaveAttribute('href', '/');
});

test('guide shows purchase types and protections upfront with optional examples and terms', () => {
  window.history.replaceState({}, '', '/guide');
  const { container } = render(<App />);
  expect(document.body).toHaveClass('guide-shell');
  const backLink = screen.getByRole('link', { name: '返回商品列表' });
  expect(backLink).toHaveClass('product-back-link');
  expect(backLink).toHaveAttribute('href', '/');
  expect(backLink.closest('header')).toContainElement(screen.getByRole('heading', { level: 1 }));
  expect(screen.queryByRole('navigation', { name: '网站导航' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '商品比价' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '检测工具' })).not.toBeInTheDocument();
  expect(screen.queryByRole('navigation', { name: '按购买需求阅读' })).not.toBeInTheDocument();
  for (const name of ['短期', '租号', '成品号', '代充', '母号', '席位', '轮转（短效）', '非轮转（长效）']) {
    expect(screen.getByRole('heading', { level: 3, name })).toBeVisible();
  }
  for (const scenario of PURCHASE_GUIDE_CONTENT.scenarios) {
    const target = document.getElementById(scenario.id);
    expect(target).toBeVisible();
    expect(target).toHaveTextContent(scenario.text);
  }
  for (const name of ['subscription_warranty', 'usage_warranty']) {
    expect(document.getElementById(name)).toBeVisible();
    expect(document.getElementById(name).closest('details')).toBeNull();
  }
  const more = document.getElementById('guide-more');
  expect(more).not.toHaveAttribute('open');
  expect(document.getElementById('guide-checklist')).not.toBeVisible();
  expect(document.getElementById('guide-fields')).not.toBeVisible();
  expect(container.querySelector('table')).not.toBeVisible();
  fireEvent.click(screen.getByText('购买前了解更多', { selector: 'summary' }));
  expect(document.getElementById('guide-checklist')).toBeVisible();
  expect(screen.getByRole('table', { name: PURCHASE_GUIDE_CONTENT.comparison.title })).toBeVisible();
  expect(container).toHaveTextContent('以下为虚构示例，不是实时报价。');
  for (const item of PURCHASE_GUIDE_CONTENT.checklist) expect(container).toHaveTextContent(item.text);
  for (const group of PURCHASE_GUIDE_GROUPS) {
    expect(document.getElementById(`guide-${group.id}`)).toBeVisible();
  }
  fireEvent.click(more.querySelector('summary'));
  expect(document.getElementById('guide-checklist')).not.toBeVisible();
  expect(document.getElementById('duration')).not.toBeVisible();
});


test('guide includes both Claude Team plans in all four Team scenarios', () => {
  window.history.replaceState({}, '', '/guide');
  render(<App />);
  for (const id of ['owner', 'seat', 'rotating', 'non-rotating']) {
    expect(document.getElementById('guide-team-' + id)).toHaveTextContent('Claude Team Standard / Premium');
  }
  for (const id of ['account', 'top-up', 'rental', 'short-term']) {
    expect(document.getElementById('guide-' + id)).toHaveTextContent('Claude Team Standard / Premium 以外');
  }
});
