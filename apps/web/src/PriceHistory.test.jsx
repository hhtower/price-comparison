import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import PriceHistory from './PriceHistory.jsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const point = { date: '2026-10-12', price: '10.30', verifiedAt: '2026-10-12T10:00:00Z', productId: '9', shop: '商铺甲', name: '月付会员', spec: '独享', quantity: 1, contentVersion: '1', paymentMethod: 'Alipay' };
function mount(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><PriceHistory standardProductId="42" {...props} /></QueryClientProvider>);
}
function response(points) { return Response.json({ currency: 'CNY', days: 30, startDate: '2026-09-16', endDate: '2026-10-15', points }); }

test('compact history shows a single record without drawing a trend', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response([point])));
  mount({ compact: true });
  const toggle = await screen.findByRole('button', { name: '价格走势' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(toggle);
  expect(await screen.findByRole('table')).toHaveTextContent(point.shop);
  expect(screen.queryByRole('img')).toBeNull();
});

test('two compact observations retain the different offers and verification details', async () => {
  const other = { ...point, date: '2026-10-15', price: '8', shop: '商铺乙', name: '另一套餐', paymentMethod: '微信' };
  vi.stubGlobal('fetch', vi.fn(async () => response([point, other])));
  mount({ compact: true });
  const toggle = await screen.findByRole('button', { name: '价格走势' });
  expect(screen.queryByRole('table')).toBeNull();
  expect(toggle.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  expect(toggle).not.toHaveTextContent(/有记录|10-12|10-15/);
  fireEvent.click(toggle);
  const rows = await screen.findAllByRole('row');
  expect(rows).toHaveLength(3);
  expect(rows[1].querySelector('details')).not.toHaveAttribute('open');
  expect(rows[1]).toHaveTextContent(/2026-10-12.*¥10.3.*商铺甲.*Alipay/);
  expect(rows[2]).toHaveTextContent(/2026-10-15.*¥8.*商铺乙.*另一套餐.*微信/);
  expect(screen.queryByRole('img')).toBeNull();
});

test.each([29, 30])('compact minimum requires full coverage, with %i daily records', async days => {
  const points = Array.from({ length: days }, (_, index) => ({ ...point,
    date: new Date(Date.UTC(2026, 8, 16 + index)).toISOString().slice(0, 10), price: String(index + 8) }));
  vi.stubGlobal('fetch', vi.fn(async () => response(points)));
  mount({ compact: true });
  const toggle = screen.getByRole('button');
  fireEvent.click(toggle);
  await screen.findByRole('img');
  fireEvent.click(toggle);
  expect(toggle).toHaveAccessibleName(days === 30 ? '近30天最低 ¥8' : '价格走势');
});

test('compact history only shows the trend on demand and joins consecutive observations', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response([point, { ...point, date: '2026-10-13' }, { ...point, date: '2026-10-15' }])));
  mount({ compact: true });
  const toggle = await screen.findByRole('button', { name: '价格走势' });
  expect(toggle.querySelector('line')).toBeNull();
  fireEvent.click(toggle);
  expect((await screen.findByRole('img')).querySelectorAll('.price-history-segment')).toHaveLength(1);
  expect(screen.getByRole('img')).toHaveTextContent('10-15');
  expect(screen.getByText('查看每日记录').closest('details')).not.toHaveAttribute('open');
});

test('pointer activation clears the history focus ring while keyboard activation keeps focus', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response([])));
  mount();
  await screen.findByText('近30天暂无价格记录');
  const toggle = screen.getByRole('button', { name: '近30天价格走势' });
  toggle.focus();
  fireEvent.click(toggle, { detail: 1 });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(toggle).not.toHaveFocus();
  toggle.focus();
  fireEvent.click(toggle, { detail: 0 });
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(toggle).toHaveFocus();
});

test('shows the full reporting window and price ticks with only two recent observations', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response([
    { ...point, date: '2026-10-14', price: '37.39' }, { ...point, date: '2026-10-15', price: '30.82' },
  ])));
  mount();
  const chart = await screen.findByRole('img');
  expect(chart).toHaveTextContent('09-16');
  expect(chart).toHaveTextContent('09-23');
  expect(chart).toHaveTextContent('09-30');
  expect(chart).toHaveTextContent('10-07');
  expect(chart).toHaveTextContent('10-15');
  expect(chart).toHaveTextContent('¥34');
  const dots = [...chart.querySelectorAll('circle')];
  expect(dots).toHaveLength(2);
  expect(Number(dots[0].getAttribute('cx'))).toBeGreaterThan(490);
  expect(Number(dots[1].getAttribute('cx'))).toBe(518);
});

test.each(['0', '0.10', '37.39'])('keeps a valid price scale for flat prices at %s', async price => {
  vi.stubGlobal('fetch', vi.fn(async () => response([{ ...point, price }])));
  mount();
  const chart = await screen.findByRole('img');
  expect(chart.innerHTML).not.toMatch(/NaN|Infinity/);
  const dot = chart.querySelector('circle');
  expect(Number(dot.getAttribute('cy'))).toBeGreaterThanOrEqual(24);
  expect(Number(dot.getAttribute('cy'))).toBeLessThanOrEqual(152);
});

test('restricts the daily minimum to the selected verified quantity', async () => {
  const fetcher = vi.fn(async () => response([point]));
  vi.stubGlobal('fetch', fetcher);
  const tag = JSON.stringify({ name: 'duration', value: 30 });
  mount({ quantity: 1, tags: [tag] });
  await screen.findByRole('table');
  expect(fetcher.mock.calls[0][0]).toContain('quantity=1');
  expect(screen.getByText(/按当前最低价的规格和支付方式比较，每次购买 1 件/)).toBeInTheDocument();
  expect(fetcher.mock.calls[0][0]).toContain(`tag=${encodeURIComponent(tag)}`);
});

test('loads aggregate daily history with purchase conditions and accessible data', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response([point, { ...point, date: '2026-10-13', price: '2.002', quantity: 5, productId: '10', name: '5件起购会员' }])));
  mount();
  expect(await screen.findByRole('img', { name: /每日最低结算单价走势/ })).toBeInTheDocument();
  fireEvent.click(screen.getByText('查看每日记录'));
  expect(screen.getByRole('table', { name: '每日价格记录' })).toHaveTextContent('¥2');
  expect(screen.getByRole('table')).toHaveTextContent('按5件实测');
  expect(screen.getByRole('table')).toHaveTextContent('5件起购会员');
});

test('a single merchant observation opens directly as a dated record', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response([point])));
  mount({ productId: '9', quantity: 1 });
  const toggle = screen.getByRole('button', { name: '价格历史' });
  expect(toggle).toHaveTextContent(/^$/);
  expect(toggle.querySelector('svg')).toBeInTheDocument();
  fireEvent.click(toggle);
  expect(await screen.findByRole('table')).toHaveTextContent(/2026-10-12.*¥10.3/);
  expect(screen.queryByRole('img')).toBeNull();
});

test('fetches individual history only when expanded and does not join changed conditions or missing days', async () => {
  const fetcher = vi.fn(async () => response([point, { ...point, date: '2026-10-13', price: '9.00' },
    { ...point, date: '2026-10-14', quantity: 5, price: '2.00' },
    { ...point, date: '2026-10-15', quantity: 5, contentVersion: '2', price: '3.00' },
    { ...point, date: '2026-10-16', quantity: 5, contentVersion: '2', paymentMethod: 'WeChat', price: '4.00' },
    { ...point, date: '2026-10-18', quantity: 5, contentVersion: '2', paymentMethod: 'WeChat', price: '8.00' }]));
  vi.stubGlobal('fetch', fetcher);
  const { container } = mount({ productId: '9' });
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '价格历史' }));
  await screen.findByRole('img');
  expect(fetcher.mock.calls[0][0]).toBe('/api/catalog/products/42/price-history?currency=CNY&productId=9&newcomer=false');
  expect(container.querySelectorAll('svg line.price-history-segment')).toHaveLength(1);
});

test('shows empty and single-point states without inventing a trend', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response([])));
  mount();
  expect(await screen.findByText('近30天暂无价格记录')).toBeInTheDocument();
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  cleanup();
  vi.stubGlobal('fetch', vi.fn(async () => response([point])));
  mount();
  expect((await screen.findByRole('img')).querySelectorAll('line.price-history-segment')).toHaveLength(0);
});

test('shows loading and allows retry after a failed request', async () => {
  let resolve;
  const fetcher = vi.fn(() => new Promise(done => { resolve = done; }));
  vi.stubGlobal('fetch', fetcher);
  mount();
  expect(screen.getByRole('status')).toHaveTextContent('正在加载价格历史');
  resolve(new Response('{}', { status: 503 }));
  expect(await screen.findByRole('alert')).toHaveTextContent('价格历史加载失败');
  fetcher.mockImplementation(async () => response([point]));
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('img')).toBeInTheDocument();
});

test('scope changes isolate queries and hide the previous curve while loading', async () => {
  const pending = new Map();
  const fetcher = vi.fn(input => new Promise(resolve => pending.set(input, resolve)));
  vi.stubGlobal('fetch', fetcher);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, placeholderData: previous => previous } } });
  const view = props => <QueryClientProvider client={client}><PriceHistory standardProductId="42" {...props} /></QueryClientProvider>;
  const { rerender } = render(view({ membershipKinds: ['account', 'top_up'] }));
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  const first = fetcher.mock.calls[0][0];
  expect(new URL(first, 'http://localhost').searchParams.getAll('membershipKind')).toEqual(['account', 'top_up']);
  pending.get(first)(response([point]));
  await screen.findByRole('img');
  rerender(view({ membershipKinds: ['short_term'], newcomer: true }));
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  const second = fetcher.mock.calls[1][0];
  expect(new URL(second, 'http://localhost').searchParams.getAll('membershipKind')).toEqual(['short_term']);
  expect(new URL(second, 'http://localhost').searchParams.get('newcomer')).toBe('false');
  pending.get(second)(response([{ ...point, price: '1.20' }]));
  expect(await screen.findByRole('img')).toHaveTextContent('¥1.2');
  rerender(view({ newcomer: true }));
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  const third = new URL(fetcher.mock.calls[2][0], 'http://localhost');
  expect(third.searchParams.get('newcomer')).toBe('true');
  expect(third.searchParams.getAll('membershipKind')).toEqual([]);
  rerender(view({ membershipKinds: ['account', 'top_up'] }));
  expect(screen.getByRole('img')).toHaveTextContent('¥10.3');
});
