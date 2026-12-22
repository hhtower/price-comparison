import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { SITE_NAME } from '@price-comparison/catalog/site-brand';
import App from './App.jsx';
import { updatePageMetadata } from './page-metadata.js';

vi.mock('./PublicPage.jsx', () => ({ default: () => <main>商品比价</main> }));
vi.mock('./QualityToolsPage.jsx', () => ({ default: () => <main>检测工具</main> }));
vi.mock('./AdminPage.jsx', () => ({ default: () => <main>管理</main> }));
const originalHead = document.head.innerHTML;
afterEach(() => { cleanup(); document.head.innerHTML = originalHead; window.history.replaceState({}, '', '/'); });
const meta = name => document.querySelector('meta[name="' + name + '"]')?.content;
const canonical = () => document.querySelector('link[rel="canonical"]')?.getAttribute('href');
function navigate(path) { window.history.pushState({}, '', path); fireEvent(window, new PopStateEvent('popstate')); }

test('configured guide chapters keep server metadata after rendering and history changes', () => {
  const chapter = { path: '/guide/example', heading: '示例指南', title: '示例指南 - 比价', description: '选购示例' };
  window.history.replaceState({}, '', chapter.path + '?cursor=test#topic');
  const view = render(<App guidePages={[chapter]} guideContent={<p>示例正文</p>} />);
  expect(view.container.querySelector('h1')).toHaveTextContent(chapter.heading);
  expect(document.title).toBe(chapter.title);
  expect(meta('description')).toBe(chapter.description);
  expect(canonical()).toBe('https://price.yufu.pub/guide/example');
  const content = view.container.querySelector('main');
  navigate('/guide');
  expect(canonical()).toBe('https://price.yufu.pub/guide');
  expect(view.container.querySelector('main')).toBe(content);
  expect(content.querySelector('h1')).toHaveTextContent('选购指南');
  view.rerender(<App guideHeading="选购图解" guidePages={[chapter]} guideContent={<p>示例正文</p>} />);
  navigate(chapter.path);
  expect(content.querySelector('h1')).toHaveTextContent('选购图解');
  expect(document.title).toBe(chapter.title);
});

test('comparison metadata replaces legacy merchant markup even before quotes finish loading', () => {
  document.head.insertAdjacentHTML('beforeend', '<script id="page-structured-data" type="application/ld+json">'
    + JSON.stringify({ '@type': 'Product', url: 'https://price.yufu.pub/products/42',
      offers: [{ '@type': 'Offer', price: '12.50', priceCurrency: 'CNY' }] }) + '</script>');
  updatePageMetadata('product', { id: '42', name: 'ChatGPT Plus' });
  const graph = JSON.parse(document.querySelector('#page-structured-data').textContent)['@graph'];
  expect(graph.find(node => node['@type'] === 'CollectionPage')?.url).toBe('https://price.yufu.pub/products/42');
  expect(graph.find(node => node['@type'] === 'Product')).toBeUndefined();
});

test('client navigation keeps metadata aligned and removes private page structured data', () => {
  window.history.replaceState({}, '', '/');
  render(<App />);
  expect(document.title).toBe('数字商品比价平台 - ' + SITE_NAME);
  expect(canonical()).toBe('https://price.yufu.pub/');
  expect(meta('robots')).toContain('index, follow');
  navigate('/tools');
  expect(document.title).toBe('AI 与 IP 检测工具 - ' + SITE_NAME);
  expect(document.querySelector('meta[property="og:title"]').content).toBe(document.title);
  expect(meta('twitter:title')).toBe(document.title);
  expect(canonical()).toBe('https://price.yufu.pub/tools');
  expect(meta('description')).toContain('IP');
  expect(document.querySelector('meta[property="og:url"]')?.content).toBe('https://price.yufu.pub/tools');
  navigate('/admin/');
  expect(meta('robots')).toContain('noindex');
  expect(document.querySelector('#page-structured-data')).toBeNull();
  navigate('/');
  expect(meta('robots')).not.toContain('noindex');
  expect(canonical()).toBe('https://price.yufu.pub/');
  expect(document.querySelectorAll('meta[name="description"]')).toHaveLength(1);
  expect(document.querySelectorAll('#page-structured-data')).toHaveLength(1);
});

test('client preserves server configured canonical origin rather than browser host and tracking query', () => {
  document.head.insertAdjacentHTML('beforeend', '<link rel="canonical" href="https://comparison.example/">');
  window.history.replaceState({}, '', '/tools?utm_source=example');
  render(<App />);
  expect(canonical()).toBe('https://comparison.example/tools');
  expect(document.title).toBe('AI 与 IP 检测工具 - ' + SITE_NAME);
});
