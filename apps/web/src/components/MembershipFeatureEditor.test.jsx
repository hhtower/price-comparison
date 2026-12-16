import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { membershipGroupKinds } from '@price-comparison/catalog/membership-policy';
import MembershipFeatureEditor from './MembershipFeatureEditor.jsx';

const context = {
  productId: '7', name: 'Team会员 非轮转 质保一天', standardProduct: { id: '4094', name: 'ChatGPT Premium' },
  membershipKind: 'team_owner', allowedKinds: ['team_owner', 'team_seat', 'team_rotating', 'team_non_rotating'],
  version: { contentVersion: '2', fingerprint: 'source', revision: '3' },
  contextFingerprint: 'b'.repeat(64),
  evidence: [{ path: 'name', text: 'Team会员 非轮转 质保一天' }, { path: 'sourceData.evidence', text: '非轮转账号，仅质保一天。' }],
};
const preview = {
  mode: 'preview', fingerprint: 'a'.repeat(64),
  contextFingerprint: 'b'.repeat(64),
  before: { member: { standard_product_id: '4094' }, product: {
    content_version: '2', content_fingerprint: 'source', standardization_revision: '3',
  } },
};
afterEach(() => vi.unstubAllGlobals());

function setup({ response = preview, failApply = false, editorContext = context } = {}) {
  const writes = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (!init?.body) return Response.json(editorContext);
    const body = JSON.parse(init.body);
    writes.push({ url, body });
    if (body.correction.mode === 'preview') return Response.json(response);
    return failApply
      ? Response.json({ error: { message: '商品资料已变化，请重新预览' } }, { status: 409 })
      : Response.json({ mode: 'apply', auditEventId: '1' });
  }));
  const onSaved = vi.fn(), onClose = vi.fn();
  render(<MembershipFeatureEditor productId="7" onSaved={onSaved} onClose={onClose} />);
  return { writes, onSaved, onClose };
}
test('Google邮箱仅展示五类邮箱特性，修改需预览确认', async () => {
  const { writes, onSaved } = setup({ editorContext: { ...context, name: '个人邮箱', membershipKind: 'gmail_code',
    standardProduct: { id: '4094', name: 'Google邮箱' }, evidence: [{ path: 'name', text: '个人邮箱' }],
    allowedKinds: membershipGroupKinds({ family: 'google', product: 'email', tier: 'standard' }) } });
  const select = await screen.findByLabelText('邮箱特性');
  expect(select).toHaveValue('gmail_code');
  expect([...select.options].filter(option => !option.disabled).map(option => option.text))
    .toEqual(['企业', '人机', '需申诉', '仅收码', '个人']);
  await userEvent.selectOptions(select, 'gmail_personal');
  await userEvent.type(screen.getByLabelText('修改理由'), '交付个人邮箱');
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  await userEvent.click(await screen.findByRole('button', { name: '确认保存' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(writes.map(({ body }) => [body.correction.mode, body.correction.membershipKind]))
    .toEqual([['preview', 'gmail_personal'], ['apply', 'gmail_personal']]);
});

async function edit() {
  await screen.findByLabelText('会员特性');
  await userEvent.selectOptions(screen.getByLabelText('会员特性'), 'team_non_rotating');
  await userEvent.type(screen.getByLabelText('修改理由'), '原文明确非轮转，保障期限单独展示');
}

test('预览后才保存特性，保留标准归属和历史，成功后刷新父列表', async () => {
  const { writes, onSaved } = setup();
  await edit();
  expect(screen.getByRole('combobox', { name: '会员特性' }).querySelectorAll('option:not([disabled])')).toHaveLength(4);
  expect(screen.getByRole('option', { name: '母号' })).toHaveValue('team_owner');
  expect(screen.getByRole('option', { name: '席位' })).toHaveValue('team_seat');
  expect(screen.getByRole('option', { name: '轮转（短效）' })).toHaveValue('team_rotating');
  expect(screen.getByRole('option', { name: '非轮转（长效）' })).toHaveValue('team_non_rotating');
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  expect(await screen.findByRole('button', { name: '确认保存' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '确认保存' })).toHaveFocus();
  expect(screen.getByRole('status')).toHaveTextContent('母号 → 非轮转（长效）');
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toEqual({
    standardProductId: '4094', correction: {
      mode: 'preview', reason: '原文明确非轮转，保障期限单独展示', membershipKind: 'team_non_rotating',
      membershipEvidence: [{ path: 'name', quote: 'Team会员 非轮转 质保一天' }],
    },
  });
  await userEvent.click(screen.getByRole('button', { name: '确认保存' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(writes[1].body.correction).toEqual({ ...writes[0].body.correction, mode: 'apply', fingerprint: preview.fingerprint });
  expect(writes.every(w => w.url === '/api/admin/products/7/standard-product')).toBe(true);
});

test('预览后编辑任何依据或分类都会丢弃旧预览', async () => {
  const { writes } = setup();
  await edit();
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  await screen.findByRole('button', { name: '确认保存' });
  await userEvent.selectOptions(screen.getByLabelText('依据来源'), '1');
  expect(screen.getByLabelText('引用内容')).toHaveValue('非轮转账号，仅质保一天。');
  expect(screen.queryByRole('button', { name: '确认保存' })).not.toBeInTheDocument();
  expect(writes).toHaveLength(1);
  fireEvent.change(screen.getByLabelText('引用内容'), { target: { value: '不存在的保障' } });
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('引用内容必须来自所选原文');
  expect(writes).toHaveLength(1);
});

test.each([
  { ...preview, before: { ...preview.before, member: { standard_product_id: '99' } } },
  { ...preview, before: { ...preview.before, product: { ...preview.before.product, content_version: '3' } } },
  { ...preview, contextFingerprint: 'c'.repeat(64) },
])('读取后变更归属或内容时不允许按过期页面保存', async response => {
  const { onSaved, writes } = setup({ response });
  await edit();
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('已变化');
  expect(screen.queryByRole('button', { name: '确认保存' })).not.toBeInTheDocument();
  expect(writes).toHaveLength(1);
  expect(onSaved).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '重新读取' })).toBeInTheDocument();
});

test('提交冲突保留用户输入但要求重新读取，不显示成功', async () => {
  const { onSaved } = setup({ failApply: true });
  await edit();
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  await userEvent.click(await screen.findByRole('button', { name: '确认保存' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('已变化');
  expect(screen.getByLabelText('修改理由')).toHaveValue('原文明确非轮转，保障期限单独展示');
  expect(onSaved).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: '确认保存' })).not.toBeInTheDocument();
});

test('证据冲突需人工确认后重新预览，不能自动绕过', async () => {
  const writes = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    if (!init?.body) return Response.json(context);
    const body = JSON.parse(init.body); writes.push(body);
    return body.confirmEvidenceConflict ? Response.json(preview)
      : Response.json({ error: { code: 'CATALOG_PUBLICATION_BLOCKED', message: '标题与正文存在冲突，请核对' } }, { status: 400 });
  }));
  render(<MembershipFeatureEditor productId="7" onClose={vi.fn()} onSaved={vi.fn()} />);
  await edit();
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('存在冲突');
  expect(writes).toHaveLength(1);
  await userEvent.click(screen.getByLabelText('已核对原文冲突，确认保留当前标准并修改特性'));
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  await screen.findByRole('button', { name: '确认保存' });
  expect(writes[1].confirmEvidenceConflict).toBe(true);
  expect(writes[1].correction.mode).toBe('preview');
});

test('请求进行中不能重复提交或关闭弹窗', async () => {
  let finish;
  const onClose = vi.fn();
  const writes = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    if (!init?.body) return Response.json(context);
    writes.push(init.body);
    return new Promise(resolve => { finish = () => resolve(Response.json(preview)); });
  }));
  render(<MembershipFeatureEditor productId="7" onClose={onClose} onSaved={vi.fn()} />);
  await edit();
  const form = screen.getByLabelText('修改理由').closest('form');
  fireEvent.submit(form); fireEvent.submit(form);
  expect(writes).toHaveLength(1);
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(onClose).not.toHaveBeenCalled();
  finish();
  await screen.findByRole('button', { name: '确认保存' });
});


test.each([['team', 'Standard'], ['team_5x', 'Premium']])('Claude %s 编辑复用四类、预览和保存且保留标准身份', async (tier, plan) => {
  const identity = { family: 'anthropic', product: 'claude', tier };
  const editorContext = { ...context, standardProduct: { id: '19', name: `Claude Team ${plan}`, identity },
    allowedKinds: membershipGroupKinds(identity).filter(kind => kind !== 'unclassified') };
  const response = { ...preview, before: { ...preview.before, member: { standard_product_id: '19' } } };
  const { writes, onSaved } = setup({ editorContext, response });
  await edit();
  const options = screen.getByRole('combobox', { name: '会员特性' }).querySelectorAll('option:not([disabled])');
  expect(Array.from(options, option => option.value)).toEqual(['team_owner', 'team_seat', 'team_rotating', 'team_non_rotating']);
  await userEvent.click(screen.getByRole('button', { name: '预览修改' }));
  await userEvent.click(await screen.findByRole('button', { name: '确认保存' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(writes.map(write => write.body)).toEqual(['preview', 'apply'].map(mode => ({
    standardProductId: '19', correction: {
      mode, reason: '原文明确非轮转，保障期限单独展示', membershipKind: 'team_non_rotating',
      membershipEvidence: [{ path: 'name', quote: context.evidence[0].text }],
      ...(mode === 'apply' ? { fingerprint: preview.fingerprint } : {}),
    },
  })));
});

test.each(['max_5x', 'pro'])('Claude %s 编辑继续使用通用分类', async tier => {
  const identity = { family: 'anthropic', product: 'claude', tier };
  setup({ editorContext: { ...context, membershipKind: 'account',
    standardProduct: { id: '20', name: 'Claude ' + tier, identity },
    allowedKinds: membershipGroupKinds(identity).filter(kind => kind !== 'unclassified') } });
  const select = await screen.findByRole('combobox', { name: '会员特性' });
  expect(Array.from(select.querySelectorAll('option:not([disabled])'), option => option.value))
    .toEqual(['account', 'top_up', 'rental', 'short_term']);
});
