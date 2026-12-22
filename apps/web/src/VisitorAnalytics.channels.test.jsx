import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VisitorAnalytics from './VisitorAnalytics.jsx';

const endpoint = '/api/admin/analytics/channels';
const summary = {
  overview: { pageViews: 12, visitors: 5, sessions: 7, avgActiveMs: 0, actions: 8 },
  trend: [], pages: [], devices: [], browsers: [], sources: [], actions: [],
};
const visit = { id: 'one', visitorId: 'visitor-one', sessionId: 'session-one', page: 'catalog', device: 'desktop', browser: 'chrome', source: 'direct', activeMs: 0, actions: 0, startedAt: '2026-12-07T01:00:00Z' };
const channel = { code: 'a', name: '社区推广', enabled: true };
const json = data => ({ ok: true, status: 200, json: async () => data });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function mockAnalytics({ data = summary, items = [], channels = [], failRead = false, failSave = false } = {}) {
  const saved = channels.map(item => ({ ...item }));
  const fetch = vi.fn(async (url, options = {}) => {
    if (String(url).startsWith(endpoint)) {
      if (!options.method || options.method === 'GET') {
        if (failRead) throw new Error('渠道读取失败');
        return json({ items: saved.map(item => ({ ...item })) });
      }
      if (failSave) throw new Error('渠道保存失败');
      const body = JSON.parse(options.body);
      if (options.method === 'POST') {
        const created = { ...body, code: 'a1b2c3', enabled: true };
        saved.push(created);
        return json(created);
      }
      const updated = saved.find(item => url === endpoint + '/' + item.code);
      Object.assign(updated, body);
      return json(updated);
    }
    if (String(url).includes('/excluded-ips')) return json({ ips: [], currentIp: null });
    if (String(url).includes('/summary')) return json(typeof data === 'function' ? data(url) : data);
    return json({ items, total: items.length, page: 1, pageSize: 20 });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it('shows channel names, raw counts and outbound visitor conversion with a zero denominator', async () => {
  mockAnalytics({ data: { ...summary, channels: [
    { channel: 'a', channelName: '社区推广', visitors: 4, sessions: 8, pageViews: 12, productViews: 6, outboundVisitors: 1 },
    { channel: 'b', channelName: null, visitors: 3, sessions: 4, pageViews: 5, productViews: 2, outboundVisitors: 1 },
    { channel: null, channelName: null, visitors: 0, sessions: 0, pageViews: 0, productViews: 0, outboundVisitors: 0 },
  ] } });
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  const panel = await screen.findByRole('region', { name: '渠道对比' });
  const rows = within(panel).getAllByRole('row');
  expect(within(rows[1]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['社区推广a', '4', '8', '12', '6', '1', '25.0%']);
  expect(within(rows[2]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['b', '3', '4', '5', '2', '1', '33.3%']);
  expect(within(rows[3]).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['未标记渠道', '0', '0', '0', '0', '0', '0%']);
  expect(within(panel).getByRole('columnheader', { name: '独立访客 UV' })).toHaveAttribute('title', expect.stringContaining('跨渠道可重复'));
  expect(within(panel).getByRole('columnheader', { name: '出站转化率' })).toHaveAttribute('title', expect.stringContaining('不代表订单'));
});

it.each([undefined, []])('handles absent or empty channel summaries (%s)', async channels => {
  mockAnalytics({ data: { ...summary, ...(channels ? { channels } : {}) } });
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  const panel = await screen.findByRole('region', { name: '渠道对比' });
  expect(within(panel).getByText('所选时段暂无渠道数据')).toBeInTheDocument();
  expect(within(panel).queryByRole('table')).not.toBeInTheDocument();
});

it('shows visit channel codes and treats null and legacy missing values as unmarked', async () => {
  mockAnalytics({ items: [{ ...visit, channel: 'a' }, { ...visit, id: 'two', channel: null }, { ...visit, id: 'legacy' }] });
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '访问明细' }));
  const header = await screen.findByRole('columnheader', { name: '渠道' });
  const table = within(header.closest('table'));
  expect(table.getByRole('cell', { name: 'a' })).toBeInTheDocument();
  expect(table.getAllByRole('cell', { name: '未标记渠道' })).toHaveLength(2);
});

it('reloads the channel report and visit details for the selected date range', async () => {
  const fetch = mockAnalytics({ data: url => ({ ...summary, channels: [
    { channel: String(url).includes('days=30') ? 'month' : 'week', visitors: 1, sessions: 1, pageViews: 1, productViews: 0, outboundVisitors: 0 },
  ] }) });
  const user = userEvent.setup();
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  expect(await screen.findByRole('cell', { name: 'week' })).toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText('统计范围'), '30');
  expect(await screen.findByRole('cell', { name: 'month' })).toBeInTheDocument();
  expect(screen.queryByRole('cell', { name: 'week' })).not.toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith('/api/admin/analytics/summary?days=30&traffic=normal', expect.anything());
  await user.click(screen.getByRole('button', { name: '访问明细' }));
  expect(fetch).toHaveBeenCalledWith('/api/admin/analytics/visits?days=30&page=1&limit=20&traffic=normal', expect.anything());
});

it('creates a channel using only its name and copies the server-generated short link', async () => {
  const fetch = mockAnalytics();
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  const panel = await screen.findByRole('region', { name: '渠道管理' });
  expect(within(panel).queryByLabelText('渠道代码')).not.toBeInTheDocument();
  await user.type(within(panel).getByLabelText('渠道名称'), ' 社区推广 ');
  await user.click(within(panel).getByRole('button', { name: '创建渠道' }));
  const link = await within(panel).findByRole('textbox', { name: 'a1b2c3 渠道链接' });
  expect(link).toHaveValue(window.location.origin + '/?c=a1b2c3');
  expect(link).toHaveAttribute('readonly');
  expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: '社区推广' }) }));
  await user.click(within(panel).getByRole('button', { name: '复制 a1b2c3 链接' }));
  expect(copy).toHaveBeenCalledWith(window.location.origin + '/?c=a1b2c3');
  expect(within(panel).getByRole('status')).toHaveTextContent('链接已复制');
});

it('renames and toggles a channel without editing its code or deleting its history', async () => {
  const fetch = mockAnalytics({ channels: [channel] });
  const user = userEvent.setup();
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  await user.click(await screen.findByRole('button', { name: '改名 a' }));
  const input = screen.getByLabelText('a 新名称');
  await user.clear(input);
  await user.type(input, ' 新社区 ');
  await user.click(screen.getByRole('button', { name: '数据概览' }));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '推广渠道' }));
  expect(await screen.findByLabelText('a 新名称')).toHaveValue(' 新社区 ');
  await user.click(screen.getByRole('button', { name: '保存 a 名称' }));
  expect(await screen.findByRole('cell', { name: '新社区' })).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith(endpoint + '/a', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: '新社区', enabled: true }) }));
  await user.click(screen.getByRole('button', { name: '停用 a' }));
  expect(await screen.findByRole('cell', { name: '已停用' })).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'a 渠道链接' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '复制 a 链接' })).not.toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith(endpoint + '/a', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: '新社区', enabled: false }) }));
  await user.click(screen.getByRole('button', { name: '启用 a' }));
  expect(await screen.findByRole('textbox', { name: 'a 渠道链接' })).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith(endpoint + '/a', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: '新社区', enabled: true }) }));
  expect(fetch.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(false);
});

it('keeps a visible readonly link when clipboard permission is denied', async () => {
  mockAnalytics({ channels: [channel] });
  const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  await user.click(await screen.findByRole('button', { name: '复制 a 链接' }));
  expect(await screen.findByRole('status')).toHaveTextContent('复制失败，请手动复制');
  expect(screen.getByRole('textbox', { name: 'a 渠道链接' })).toHaveValue(window.location.origin + '/?c=a');
});

it('isolates management load failures from reports and disables writes', async () => {
  mockAnalytics({ failRead: true });
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  const panel = await screen.findByRole('region', { name: '渠道管理' });
  expect(await within(panel).findByRole('alert')).toHaveTextContent('渠道读取失败');
  expect(within(panel).getByRole('button', { name: '创建渠道' })).toBeDisabled();
  expect(await screen.findByRole('region', { name: '渠道对比' })).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '数据概览' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(within(screen.getByLabelText('浏览量 PV')).getByText('12')).toBeInTheDocument();
});

it('retains an unsaved name and the active link after a failed update', async () => {
  mockAnalytics({ channels: [channel], failSave: true });
  const user = userEvent.setup();
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  await user.click(await screen.findByRole('button', { name: '改名 a' }));
  await user.clear(screen.getByLabelText('a 新名称'));
  await user.type(screen.getByLabelText('a 新名称'), '待重试名称');
  await user.click(screen.getByRole('button', { name: '保存 a 名称' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('渠道保存失败');
  expect(screen.getByLabelText('a 新名称')).toHaveValue('待重试名称');
  expect(screen.getByRole('textbox', { name: 'a 渠道链接' })).toBeInTheDocument();
});

it('rejects whitespace-only names before creating a channel', async () => {
  const fetch = mockAnalytics();
  const user = userEvent.setup();
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  const input = await screen.findByLabelText('渠道名称');
  await waitFor(() => expect(input).toBeEnabled());
  expect(input).toHaveAttribute('maxlength', '60');
  await user.type(screen.getByLabelText('渠道名称'), '   ');
  await user.click(screen.getByRole('button', { name: '创建渠道' }));
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(0);
});

it('rejects control characters in names without sending a mutation', async () => {
  const fetch = mockAnalytics();
  const user = userEvent.setup();
  render(<VisitorAnalytics />);
  await userEvent.click(screen.getByRole('button', { name: '推广渠道' }));
  const input = await screen.findByLabelText('渠道名称');
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(screen.getByLabelText('渠道名称'), { target: { value: 'bad\u0001name' } });
  await user.click(screen.getByRole('button', { name: '创建渠道' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('不能包含控制字符');
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(0);
});
