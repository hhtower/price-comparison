import React from 'react';
import { afterEach, expect, test } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import CrawlerOverview from './CrawlerOverview.jsx';

afterEach(cleanup);

const fresh = {
  host: 'www.16688.store', activeShops: 3, lastSuccessAt: '2026-12-03T10:00:00.000Z',
  oldestSuccessAt: '2026-12-03T09:50:00.000Z', staleShops: 0, neverSucceededShops: 0,
  listSucceeded: 3, listFailed: 0, settlementFailed: 0, topErrors: [],
  publicOffers: 12, staleOffers: 0, status: 'fresh',
};
function snapshot(health, budgets = []) {
  return {
    workerCount: 1, instances: { queued: 0, running: 0, failedRecent: 0 },
    diagnostics: { targetIntervalMs: 2_700_000, staleAfterMs: 5_400_000, health, budgets },
  };
}

test('alerts on platform outage even with an online worker and explains the quote freshness threshold', () => {
  render(<CrawlerOverview status={snapshot([{
    ...fresh, status: 'no_success', staleShops: 3, listSucceeded: 0, listFailed: 14,
    settlementFailed: 2, staleOffers: 11,
    topErrors: [{ cause: '缺少店铺编号', list: 14, settlement: 2 }],
  }])} />);
  expect(screen.getByText('1 个进程在线')).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('www.16688.store');
  expect(screen.getByRole('alert')).toHaveTextContent('超过两个目标周期无列表成功');
  const health = screen.getByRole('region', { name: '平台新鲜度' });
  expect(health).toHaveTextContent('目标周期 45 分 0 秒');
  expect(health).toHaveTextContent('抓取时间');
  expect(health).toHaveTextContent('1 小时 30 分');
  const row = within(health).getByRole('row', { name: /www\.16688\.store/ });
  expect(row).toHaveTextContent('过期 11 / 12');
  expect(row).toHaveTextContent('缺少店铺编号：列表 14 / 补采 2');
  expect(row).toHaveTextContent('最近成功');
  expect(row).toHaveTextContent('最早成功');
});

test('alerts when a majority of shops is stale despite a recent success', () => {
  render(<CrawlerOverview status={snapshot([{ ...fresh, staleShops: 2, status: 'majority_stale' }])} />);
  expect(screen.getByRole('alert')).toHaveTextContent('多数店铺未及时更新');
  expect(screen.getByRole('alert')).not.toHaveTextContent('无列表成功');
});

test('alerts on mostly stale public offers despite fresh list successes with an accurate cause', () => {
  render(<CrawlerOverview status={snapshot([{ ...fresh, staleOffers: 7, status: 'stale_offers' }])} />);
  expect(screen.getByRole('alert')).toHaveTextContent('多数公开报价未及时更新');
  const row = screen.getByRole('row', { name: /www\.16688\.store/ });
  expect(row).toHaveTextContent('过期 7 / 12');
  expect(row).not.toHaveTextContent('正常');
  expect(screen.getByRole('alert')).not.toHaveTextContent('店铺未及时更新');
});

test('never-successful shops are shown honestly without inventing an outage duration', () => {
  render(<CrawlerOverview status={snapshot([{
    ...fresh, lastSuccessAt: null, oldestSuccessAt: null, status: 'no_history',
    neverSucceededShops: 3, listSucceeded: 0, publicOffers: 0,
  }])} />);
  const health = screen.getByRole('region', { name: '平台新鲜度' });
  expect(health).toHaveTextContent('暂无成功记录');
  expect(health).toHaveTextContent('从未成功 3');
  expect(health).toHaveTextContent('暂无公开在售报价');
  expect(health).not.toHaveTextContent('超过两个目标周期无列表成功');
  expect(within(health).queryByText('正常')).not.toBeInTheDocument();
});

test('shows fresh success and empty states without false alarms', () => {
  const view = render(<CrawlerOverview status={snapshot([fresh])} />);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('region', { name: '平台新鲜度' })).toHaveTextContent('正常');
  expect(screen.getByRole('region', { name: '平台新鲜度' })).toHaveTextContent('暂无失败');
  view.rerender(<CrawlerOverview status={snapshot([])} />);
  expect(screen.getByText('暂无启用店铺')).toBeInTheDocument();
  view.rerender(<CrawlerOverview status={{ workerCount: 1 }} />);
  expect(screen.queryByRole('region', { name: '平台新鲜度' })).not.toBeInTheDocument();
});

test('labels list-only round estimates and excludes verification and queue waits from capacity advice', () => {
  render(<CrawlerOverview status={snapshot([], [
    { host: 'wzyp.cn', sampledShops: 2, requests: 20, estimatedMs: 7_200_000 },
    { host: 'fresh.example', sampledShops: 1, requests: 1, estimatedMs: 60_000 },
  ])} />);
  const table = screen.getByRole('table', { name: '域名抓取负载' });
  expect(within(table).getByRole('columnheader', { name: '预计列表一轮 ↓' })).toHaveAttribute('aria-sort', 'descending');
  expect(within(table).getByRole('row', { name: /wzyp\.cn/ })).toHaveTextContent('超出目标周期');
  expect(within(table).getByRole('row', { name: /fresh\.example/ })).not.toHaveTextContent('超出目标周期');
  expect(screen.getByText(/仅作容量参考/)).toBeInTheDocument();
  expect(screen.getByText(/仅作容量参考/)).toHaveTextContent('最近成功列表样本');
  expect(screen.getByText(/仅作容量参考/)).toHaveTextContent('不含核验工作和排队等待');
});

test('labels deferred list and verification work without assuming a retry', () => {
  const status = snapshot([]);
  status.diagnostics.deferred = 4;
  status.diagnostics.settlementQueue = { queued: 2, running: 1, deferred: 1, failedRecent: 3 };
  render(<CrawlerOverview status={status} />);
  const labels = screen.getAllByText('延后执行');
  expect(labels).toHaveLength(2);
  expect(labels[0].parentElement).toHaveTextContent('延后执行4');
  for (const label of labels) expect(label.parentElement).toHaveAttribute('title', '包含域名冷却和重试退避');
  const supplement = screen.getByRole('region', { name: '报价补采' });
  expect(supplement).toHaveTextContent('待执行2');
  expect(supplement).toHaveTextContent('进行中1');
  expect(supplement).toHaveTextContent('延后执行1');
  expect(supplement).toHaveTextContent('近1小时失败3');
  expect(screen.queryByText('等待重试')).not.toBeInTheDocument();
});
