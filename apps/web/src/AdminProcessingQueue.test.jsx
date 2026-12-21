import { beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AdminPage from './AdminPage.jsx';
import AiWorkbench from './AiWorkbench.jsx';
import { formatTime } from './api.js';

const product = {
  id: '21', name: '待核验商品', contentVersion: '3', contentFingerprint: 'source-21',
  standardizationRevision: '7', displayRevision: '2', contentChangedAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-28T10:00:00Z',
  processingSummary: { reasonCode: 'assignment_unavailable', reason: '原标准已不可用', processingDisposition: 'review_required' },
};
const stats = { total: 23, oldestContentChangedAt: product.contentChangedAt, reasons: [
  { reasonCode: 'assignment_unavailable', count: 12 }, { reasonCode: 'manual_quarantine', count: 11 },
] };
const page = (items = [product], extra = {}) => ({ items, total: items.length, page: 1, pageSize: 10, processingStats: stats, ...extra });

function install({ list = url => page([product], { page: Number(url.searchParams.get('page')), total: 23 }), review } = {}) {
  const reads = [], writes = [];
  vi.stubGlobal('fetch', vi.fn(async (input, init) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/admin/products/review') {
      const body = JSON.parse(init.body);
      writes.push(body);
      if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 500
        || body.products.some(item => typeof item.id !== 'string' || !/^[1-9]\d*$/.test(item.id)
          || ['contentVersion', 'standardizationRevision', 'displayRevision'].some(field => typeof item[field] !== 'string'
            || !/^\d{1,19}$/.test(item[field]) || BigInt(item[field]) > 9223372036854775807n))) {
        return Response.json({ message: '审核参数不符合 API 字符串及长度契约' }, { status: 400 });
      }
      return review ? review(body) : Response.json({ success: ['21'], skipped: [], conflicts: [] });
    }
    if (url.pathname === '/api/admin/products') {
      reads.push(url);
      return Response.json(await list(url));
    }
    return Response.json({ items: [], total: 0, page: 1, pageSize: 10 });
  }));
  return { reads, writes };
}

async function openQueue(user) {
  render(<AdminPage initialAuthenticated />);
  await user.click(await screen.findByRole('button', { name: '商品管理' }));
  await user.click(screen.getByRole('button', { name: '待处理', exact: true }));
  return screen.getByRole('region', { name: '待处理商品' });
}

async function openReview(user, action = '隔离待核验') {
  await user.click(screen.getByRole('button', { name: action, exact: true }));
  const dialog = screen.getByRole('dialog', { name: action });
  await user.type(within(dialog).getByLabelText('处理原因'), '资料互相矛盾');
  await user.type(within(dialog).getByLabelText('下次核验条件'), '商家补充规格后');
  return dialog;
}

describe('待处理治理', () => {
  beforeEach(() => vi.unstubAllGlobals());

  test('队列、原因和年龄请求互斥正确，切换筛选重置分页与选择', async () => {
    const user = userEvent.setup(), { reads } = install();
    const region = await openQueue(user);
    await within(region).findByText(product.name);
    expect(reads.at(-1).searchParams.get('pending')).toBe('true');
    await user.click(within(region).getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(reads.at(-1).searchParams.get('page')).toBe('2'));
    await user.click(await within(region).findByLabelText(`选择 ${product.name}`));
    await user.selectOptions(screen.getByLabelText('处理状态'), 'quarantine');
    await waitFor(() => expect(reads.at(-1).searchParams.get('processingStatus')).toBe('quarantine'));
    expect(reads.at(-1).searchParams.has('pending')).toBe(false);
    expect(reads.at(-1).searchParams.get('page')).toBe('1');
    expect(screen.queryByText('已选 1 件')).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('处理原因筛选'), 'manual_quarantine');
    await user.selectOptions(screen.getByLabelText('资料等待时间'), '24');
    expect(reads.at(-1).searchParams.get('processingReason')).toBe('manual_quarantine');
    expect(reads.at(-1).searchParams.get('minAgeHours')).toBe('24');
    await user.selectOptions(screen.getByLabelText('资料等待时间'), '168');
    expect(reads.at(-1).searchParams.get('minAgeHours')).toBe('168');
    await user.selectOptions(screen.getByLabelText('处理状态'), 'exclude');
    expect(reads.at(-1).searchParams.get('processingStatus')).toBe('exclude');
    expect(reads.at(-1).searchParams.has('pending')).toBe(false);
    expect(reads.at(-1).searchParams.has('processingReason')).toBe(false);
    await user.selectOptions(screen.getByLabelText('处理状态'), 'pending');
    expect(reads.at(-1).searchParams.get('pending')).toBe('true');
    expect(reads.at(-1).searchParams.has('processingStatus')).toBe(false);
  });

  test('摘要使用队列总数和资料变更时间，不拿 updatedAt 计算积压', async () => {
    const user = userEvent.setup();
    install({ list: () => page([product]) });
    const region = await openQueue(user);
    expect(await within(region).findByText(/队列总数：23/)).toHaveTextContent(`最早资料更新时间：${formatTime(product.contentChangedAt)}`);
    expect(within(region).getByRole('option', { name: /原归属不可用.*12/ })).toBeInTheDocument();
    const row = within(region).getByText(product.name).closest('tr');
    expect(row).toHaveTextContent(formatTime(product.contentChangedAt));
    expect(row).not.toHaveTextContent(formatTime(product.updatedAt));
    await user.selectOptions(screen.getByLabelText('处理原因筛选'), 'assignment_unavailable');
    expect(within(region).getByText(/队列总数：23/)).toBeInTheDocument();
  });

  test('全部受支持的处理原因显示中文标题，同时保持查询使用原因代码', async () => {
    const reasons = [
      ['unmatched', '未匹配，待处理'], ['request_outcome_unknown', '模型请求结果未知'],
      ['invalid_response', '模型结果格式异常'], ['provider_error', '模型服务调用失败'],
      ['evidence_invalid', '商品证据引用无效'], ['attribute_conflict', '商品属性与证据冲突'],
      ['missing_id', '模型未返回该商品'], ['result_not_saved', '模型结果保存失败'],
      ['candidate_unavailable', '候选目录未覆盖'], ['insufficient_source', '商品资料不足'],
      ['identity_conflict', '标准商品身份冲突'], ['publication_blocked', '商品交付或目录需审核'],
      ['review_rejected', '标准匹配提议未通过复核'], ['manual_decision_preserved', '保留人工决定'],
      ['input_too_large', '商品资料过长'],
      ['not_processed', '尚未处理'], ['source_changed', '商品资料已变化'],
      ['unassigned', '当前未归类'], ['in_progress', '已有处理任务'], ['policy_stale', '处理规则已更新'],
      ['assignment_unavailable', '原归属不可用'], ['manual_quarantine', '人工隔离待核验'],
      ['manual_exclude', '人工排除'], ['other_unclassified', '其他待处理原因'],
      ['publication_error', '结果应用失败'], ['provider_policy_rejection', '模型服务策略拒绝'],
      ['api_relay_excluded', '模型中转商品不收录'],
    ];
    const user = userEvent.setup(), { reads } = install({ list: () => page([product], {
      processingStats: { ...stats, reasons: reasons.map(([reasonCode]) => ({ reasonCode, count: 1 })) },
    }) });
    await openQueue(user);
    const select = screen.getByLabelText('处理原因筛选');
    for (const [code, title] of reasons) {
      expect(within(select).getByRole('option', { name: `${title}（1）` })).toHaveValue(code);
      expect(within(select).queryByRole('option', { name: new RegExp(code) })).not.toBeInTheDocument();
    }
    await user.selectOptions(select, 'invalid_response');
    expect(reads.at(-1).searchParams.get('processingReason')).toBe('invalid_response');
  });

  test('当前原因筛选不再提供历史报价门槛，即使统计仍包含旧代码', async () => {
    install({ list: () => page([product], {
      processingStats: { ...stats, reasons: [...stats.reasons, { reasonCode: 'offer_unavailable', count: 1 }] },
    }) });
    await openQueue(userEvent.setup());
    const select = screen.getByLabelText('处理原因筛选');
    expect(Array.from(select.options, option => option.value)).not.toContain('offer_unavailable');
    expect(within(select).getByRole('option', { name: /原归属不可用/ })).toBeInTheDocument();
  });

  test('旧任务保留报价跳过数量并标明历史门槛，不再暗示等待恢复', async () => {
    vi.stubGlobal('EventSource', undefined);
    vi.stubGlobal('fetch', vi.fn(async input => {
      const url = new URL(input, 'http://localhost');
      return Response.json(url.pathname.endsWith('/task-queue') ? { items: [] } : {
        configured: true, model: 'test-model',
        job: { id: '8', status: 'succeeded', model: 'test-model' },
        progress: { results: { unclassified: 3, unclassifiedReasons: { offer_unavailable: 3 } } },
        currentBatches: [], errors: [],
      });
    }));
    render(<AiWorkbench shops={{ items: [] }} />);
    await userEvent.setup().click(screen.getByRole('tab', { name: '标准化' }));
    expect(await screen.findByText('历史报价门槛跳过 · 3 件')).toBeInTheDocument();
    expect(screen.queryByText(/等待报价恢复/)).not.toBeInTheDocument();
  });

  test('空队列保留零值统计，加载失败可刷新且不留下可操作旧行', async () => {
    const user = userEvent.setup();
    let fail = false;
    install({ list: () => { if (fail) throw new Error('队列读取失败'); return page([], { processingStats: { total: 0, oldestContentChangedAt: null, reasons: [] } }); } });
    const region = await openQueue(user);
    expect(await within(region).findByText(/队列总数：0/)).toHaveTextContent('最早资料更新时间：暂无时间');
    expect(within(region).getByText('暂无待处理商品')).toBeInTheDocument();
    fail = true;
    await user.click(within(region).getByRole('button', { name: '刷新队列' }));
    expect(await within(region).findByRole('alert')).toHaveTextContent('队列读取失败');
    expect(within(region).queryByRole('table')).not.toBeInTheDocument();
    fail = false;
    await user.click(within(region).getByRole('button', { name: '刷新队列' }));
    await waitFor(() => expect(within(region).queryByRole('alert')).not.toBeInTheDocument());
  });

  test.each([['隔离待核验', 'quarantine'], ['排除', 'exclude']])('%s 必填原因和下次核验条件，仅提交真实版本快照', async (label, action) => {
    const user = userEvent.setup(), { writes, reads } = install();
    await openQueue(user);
    await screen.findByText(product.name);
    await user.click(screen.getByRole('button', { name: label, exact: true }));
    const dialog = screen.getByRole('dialog', { name: label });
    fireEvent.submit(within(dialog).getByRole('button', { name: '确认处理' }).closest('form'));
    expect(writes).toHaveLength(0);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('处理原因');
    await user.type(within(dialog).getByLabelText('处理原因'), '资料互相矛盾');
    fireEvent.submit(within(dialog).getByRole('button', { name: '确认处理' }).closest('form'));
    expect(writes).toHaveLength(0);
    await user.type(within(dialog).getByLabelText('下次核验条件'), '商家补充规格后');
    const readCount = reads.length;
    await user.click(within(dialog).getByRole('button', { name: '确认处理' }));
    expect(writes).toEqual([{
      action, reason: '处理原因：资料互相矛盾\n下次核验条件：商家补充规格后',
      products: [{ id: '21', contentVersion: '3', contentFingerprint: 'source-21', standardizationRevision: '7', displayRevision: '2' }],
    }]);
    await waitFor(() => expect(reads.length).toBeGreaterThan(readCount));
    expect(screen.queryByRole('dialog', { name: label })).not.toBeInTheDocument();
    expect(screen.getByText(/成功 1/)).toBeInTheDocument();
  });

  test.each(['contentVersion', 'contentFingerprint', 'standardizationRevision', 'displayRevision'])('缺少 %s 禁止治理操作，不补造版本', async field => {
    const user = userEvent.setup();
    install({ list: () => page([{ ...product, [field]: undefined }]) });
    await openQueue(user);
    await screen.findByText(product.name);
    expect(screen.getByRole('button', { name: '隔离待核验', exact: true })).toBeDisabled();
    expect(screen.getByRole('button', { name: '排除', exact: true })).toBeDisabled();
    expect(screen.getByText(/缺少版本信息/)).toBeInTheDocument();
  });

  test('数据库整数版本字符串原样提交，避免大整数精度丢失', async () => {
    const user = userEvent.setup(), { writes } = install({ list: () => page([{
      ...product, contentVersion: '9007199254740993', standardizationRevision: '17',
    }]) });
    await openQueue(user);
    await screen.findByText(product.name);
    const dialog = await openReview(user);
    await user.click(within(dialog).getByRole('button', { name: '确认处理' }));
    expect(writes[0].products[0]).toEqual({
      id: '21', contentVersion: '9007199254740993', contentFingerprint: 'source-21', standardizationRevision: '17', displayRevision: '2',
    });
  });

  test('兼容数字 ID 和版本时也只向 API 提交字符串', async () => {
    const user = userEvent.setup(), { writes } = install({ list: () => page([{
      ...product, id: 21, contentVersion: 3, standardizationRevision: 7,
    }]) });
    await openQueue(user);
    await screen.findByText(product.name);
    const dialog = await openReview(user);
    await user.click(within(dialog).getByRole('button', { name: '确认处理' }));
    expect(writes[0].products[0]).toEqual({
      id: '21', contentVersion: '3', contentFingerprint: 'source-21', standardizationRevision: '7', displayRevision: '2',
    });
    expect(await screen.findByText(/成功 1/)).toBeInTheDocument();
  });

  test.each([237, 238])('合并原因包含标题和换行后检查 500 字符边界：核验条件 %i 字符', async conditionLength => {
    const user = userEvent.setup(), { writes } = install();
    await openQueue(user);
    await screen.findByText(product.name);
    const dialog = await openReview(user);
    const reason = '原'.repeat(250), condition = '待'.repeat(conditionLength);
    fireEvent.change(within(dialog).getByLabelText('处理原因'), { target: { value: reason } });
    fireEvent.change(within(dialog).getByLabelText('下次核验条件'), { target: { value: condition } });
    await user.click(within(dialog).getByRole('button', { name: '确认处理' }));
    if (conditionLength === 237) {
      expect(writes).toHaveLength(1);
      expect(writes[0].reason).toHaveLength(500);
      expect(await screen.findByText(/成功 1/)).toBeInTheDocument();
    } else {
      expect(writes).toHaveLength(0);
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('合并后的处理原因和下次核验条件不能超过 500 字符（当前 501 字符，含标题和换行）');
      expect(within(dialog).getByLabelText('处理原因')).toHaveValue(reason);
      expect(within(dialog).getByLabelText('下次核验条件')).toHaveValue(condition);
      fireEvent.change(within(dialog).getByLabelText('下次核验条件'), { target: { value: '等待补充资料' } });
      await user.click(within(dialog).getByRole('button', { name: '确认处理' }));
      expect(writes).toHaveLength(1);
      expect(await screen.findByText(/成功 1/)).toBeInTheDocument();
    }
  });

  test('慢查询期间可继续输入筛选，晚返回的旧队列不能覆盖新结果', async () => {
    const user = userEvent.setup();
    let resolveOld;
    const { reads } = install({ list: url => url.searchParams.get('keyword') === '旧'
      ? new Promise(resolve => { resolveOld = resolve; })
      : page([{ ...product, name: url.searchParams.get('keyword') === '新' ? '新结果' : product.name }]) });
    const region = await openQueue(user);
    await user.click(await screen.findByLabelText(`选择 ${product.name}`));
    fireEvent.change(screen.getByLabelText('搜索待处理商品'), { target: { value: '旧' } });
    await waitFor(() => expect(reads.at(-1).searchParams.get('keyword')).toBe('旧'));
    expect(screen.getByLabelText('搜索待处理商品')).toBeEnabled();
    expect(screen.getByLabelText('处理状态')).toBeEnabled();
    expect(within(region).queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText('已选 1 件')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('搜索待处理商品'), { target: { value: '新' } });
    await within(region).findByText('新结果');
    await act(async () => resolveOld(page([{ ...product, name: '过期结果' }])));
    expect(within(region).queryByText('过期结果')).not.toBeInTheDocument();
    expect(within(region).getByText('新结果')).toBeInTheDocument();
  });

  test('仅跳过记录不报告处理成功', async () => {
    const user = userEvent.setup();
    install({ review: () => Response.json({ success: [], skipped: ['21'], conflicts: [] }) });
    await openQueue(user);
    await screen.findByText(product.name);
    const dialog = await openReview(user);
    await user.click(within(dialog).getByRole('button', { name: '确认处理' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('本次未变更记录');
    expect(screen.queryByText(/成功 1/)).not.toBeInTheDocument();
  });

  test('请求期间禁止重复提交和关闭，失败保留表单及选择', async () => {
    const user = userEvent.setup();
    let reject;
    const { writes } = install({ review: () => new Promise((_, rejectRequest) => { reject = rejectRequest; }) });
    await openQueue(user);
    await user.click(await screen.findByLabelText(`选择 ${product.name}`));
    const dialog = await openReview(user);
    const submit = within(dialog).getByRole('button', { name: '确认处理' });
    await user.click(submit);
    fireEvent.submit(submit.closest('form'));
    expect(writes).toHaveLength(1);
    expect(submit).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(dialog).toHaveAttribute('open');
    await act(async () => reject(new Error('提交断网')));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('提交断网');
    expect(within(dialog).getByLabelText('处理原因')).toHaveValue('资料互相矛盾');
    expect(screen.getByLabelText(`选择 ${product.name}`)).toBeChecked();
    expect(submit).toBeEnabled();
  });

  test('版本冲突保留输入，不谎报成功，刷新版本后才能再次处理', async () => {
    const user = userEvent.setup();
    let changed = false;
    const { writes } = install({
      list: () => page([{ ...product, contentVersion: changed ? '4' : '3' }]),
      review: () => { changed = true; return Response.json({ success: [], skipped: [], conflicts: [{ id: '21', reason: '资料版本已变化' }] }); },
    });
    await openQueue(user);
    await screen.findByText(product.name);
    const dialog = await openReview(user);
    await user.click(within(dialog).getByRole('button', { name: '确认处理' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('资料版本已变化');
    expect(screen.queryByText(/成功 1/)).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('下次核验条件')).toHaveValue('商家补充规格后');
    expect(within(dialog).getByRole('button', { name: '确认处理' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    await user.click(screen.getByRole('button', { name: '刷新队列' }));
    await screen.findByText(product.name);
    const reopened = await openReview(user);
    await user.click(within(reopened).getByRole('button', { name: '确认处理' }));
    expect(writes[1].products[0].contentVersion).toBe('4');
  });

  test('刷新后的状态变化清除选择，隔离队列仍提供绑定和新建标准', async () => {
    const user = userEvent.setup();
    let changed = false;
    install({ list: () => page([{ ...product, processingSummary: changed
      ? { reasonCode: 'manual_quarantine', reason: '待核验', processingDisposition: 'review_required' }
      : product.processingSummary }]) });
    await openQueue(user);
    await user.click(await screen.findByLabelText(`选择 ${product.name}`));
    changed = true;
    await user.click(screen.getByRole('button', { name: '刷新队列' }));
    await waitFor(() => expect(screen.getByLabelText(`选择 ${product.name}`)).not.toBeChecked());
    await user.selectOptions(screen.getByLabelText('处理状态'), 'quarantine');
    await user.click(await screen.findByLabelText(`选择 ${product.name}`));
    expect(screen.getByRole('button', { name: '绑定标准商品', exact: true })).toBeEnabled();
    expect(screen.getByRole('button', { name: '新增标准商品', exact: true })).toBeEnabled();
  });
});
