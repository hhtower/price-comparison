import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SITE_NAME } from '@price-comparison/catalog/site-brand';
import App from './App.jsx';

const adminChunk = vi.hoisted(() => {
  let resolve;
  const ready = new Promise(done => { resolve = done; });
  return { ready, resolve };
});
vi.mock('./PublicPage.jsx', () => ({ default: () => <main>公开报价页面</main> }));
vi.mock('./AdminPage.jsx', async () => {
  await adminChunk.ready;
  return { default: () => <main><h1>管理端内容</h1></main> };
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

test('MCP route renders its application, cleans credentials and applies private referrer policy', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ enabled: true, endpoint: '/api/mcp' })));
  window.history.replaceState({}, '', '/mcp#verify=route-token');
  render(<App />);
  expect(window.location.hash).toBe('');
  expect(await screen.findByRole('button', { name: '验证邮箱' })).toBeInTheDocument();
  expect(document.title).toContain('MCP');
  expect(document.querySelector('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer');
  expect(document.querySelector('meta[name="robots"]')?.content).toContain('noindex');
  expect(document.querySelector('link[rel="canonical"]')?.href).toBe('https://price.yufu.pub/mcp');
});

test.each(['tools', 'assistant', 'mcp'])('a host header replaces the %s navigation without replacing the page', async page => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ enabled: false })));
  window.history.replaceState({}, '', '/' + page);
  render(<App PageHeader={({ page }) => <header aria-label="站点导航">{page}</header>} />);
  expect(screen.getByRole('banner', { name: '站点导航' })).toHaveTextContent(page);
  expect(document.querySelector('.assistant-header')).toBeNull();
  if (page === 'assistant') {
    await act(() => vi.dynamicImportSettled());
    await screen.findByText('导购助手暂未启用');
  }
  if (page === 'tools') expect(screen.getByText('检测结果仅供参考')).toBeVisible();
  expect(screen.getByRole('main')).toBeVisible();
  expect(document.querySelector('.quality-header, .assistant-header, .mcp-header')).toBeNull();
});

test('tools route keeps its SEO title on mount and keyboard switching', () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  window.history.replaceState({}, '', '/tools');
  render(<App />);
  expect(document.title).toBe('AI 与 IP 检测工具 - ' + SITE_NAME);
  expect(screen.getByRole('button', { name: '官网正价参考' }).closest('nav')).toHaveAttribute('aria-label', '检测工具导航');
  const aiTab = screen.getByRole('tab', { name: 'AI检测' });
  const ipTab = screen.getByRole('tab', { name: 'IP检测' });
  aiTab.focus();
  fireEvent.keyDown(aiTab, { key: 'ArrowRight' });
  expect(ipTab).toHaveFocus();
  expect(ipTab).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel', { name: 'IP检测' })).toBeInTheDocument();
  expect(document.title).toBe('AI 与 IP 检测工具 - ' + SITE_NAME);
  fireEvent.keyDown(ipTab, { key: 'Home' });
  expect(aiTab).toHaveFocus();
  expect(document.title).toBe('AI 与 IP 检测工具 - ' + SITE_NAME);
});

test('public route stays usable before the admin chunk loads and history navigation updates the shell', async () => {
  window.history.replaceState({}, '', '/');
  render(<App />);
  expect(screen.getByText('公开报价页面')).toBeInTheDocument();
  expect(document.body).toHaveClass('public-shell');

  window.history.pushState({}, '', '/admin/');
  fireEvent(window, new PopStateEvent('popstate'));
  expect(screen.getByRole('status')).toHaveTextContent('正在加载管理端');
  expect(document.body).toHaveClass('admin-shell');
  expect(screen.queryByRole('button', { name: '官网正价参考' })).not.toBeInTheDocument();
  expect(document.title).toBe(SITE_NAME + ' · 管理端');

  await act(async () => { adminChunk.resolve(); });
  expect(await screen.findByRole('heading', { name: '管理端内容' })).toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();

  window.history.pushState({}, '', '/');
  fireEvent(window, new PopStateEvent('popstate'));
  expect(screen.getByText('公开报价页面')).toBeInTheDocument();
  expect(document.body).toHaveClass('public-shell');
  expect(document.title).toBe('数字商品比价平台 - ' + SITE_NAME);
});
