import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStandardizationProtocolResponse, StandardizationValidationError } from '../src/ai/ai.schemas.js';
import { validateStandardizationEvidence } from '../src/ai/standardization-evidence.js';
import { explicitIdentityConflict } from '../src/standardization/identity-policy.js';

const candidate = { id: '91', family: 'openai', product: 'chatgpt', tier: 'plus', aliases: [] };
for (const standardProductId of ['91', null]) {
  test(`boundary does not reinterpret warranty and delivery attributes for ${standardProductId ?? 'insufficient_source'}`, () => {
    const payload = { name: 'ChatGPT Plus 账号 首登质保2小时',
      sourceData: { evidence: '提供Plus账号密码2FA。仅质保下单后1小时内首次登录。' } };
    const inputs = [{ id: '1', payload, candidateStandardProductIds: ['91'] }];
    const parsed = parseStandardizationProtocolResponse({ items: [{
      id: '1', standardProductId, nullReason: standardProductId ? null : 'insufficient_source', evidence: [{ path: 'name', quote: payload.name }],
    }] }, inputs);
    const validated = validateStandardizationEvidence(parsed, inputs, [candidate]);
    assert.equal(validated, parsed);
    assert.equal(validated.items[0]!.reasonCode, standardProductId ? null : 'insufficient_source');
    assert.equal(validated.items[0]!.diagnostic, undefined);
  });
}

for (const [name, target] of [
  ['GPT Team 账号', { family: 'anthropic', product: 'claude', tier: 'team' }],
  ['Claude Team Premium 席位', { family: 'openai', product: 'chatgpt', tier: 'team_5x' }],
  ['ChatGPT Team 标准席位', { family: 'openai', product: 'chatgpt', tier: 'team_5x' }],
  ['GPT账号', { family: 'anthropic', product: 'claude', tier: 'pro' }],
  ['ChatGPT Plus / Claude Pro 可选', { family: 'anthropic', product: 'claude', tier: 'pro' }],
] as const) {
  test(`a real citation cannot authorize a conflicting identity for ${name}`, () => {
    const inputs = [{ id: '1', payload: { name }, candidateStandardProductIds: ['91'] }];
    const parsed = parseStandardizationProtocolResponse({ items: [{
      id: '1', standardProductId: '91', nullReason: null, evidence: [{ path: 'name', quote: name }],
    }] }, inputs);
    assert.throws(() => validateStandardizationEvidence(parsed, inputs, [{ ...candidate, ...target }]), (error: unknown) => {
      assert.ok(error instanceof StandardizationValidationError);
      assert.equal(error.reasonCode, 'identity_conflict');
      assert.equal(error.diagnostic.itemId, '1');
      return true;
    });
  });
}

test('brandless titles still need AI, while supported-model mentions do not change the sold brand', () => {
  for (const [name, target] of [
    ['Team Premium 席位', { family: 'anthropic', product: 'claude', tier: 'team_5x' }],
    ['Claude Pro 账号 支持GPT模型', { family: 'anthropic', product: 'claude', tier: 'pro' }],
  ] as const) {
    const payload = { name };
    const inputs = [{ id: '1', payload, candidateStandardProductIds: ['91'] }];
    const parsed = parseStandardizationProtocolResponse({ items: [{
      id: '1', standardProductId: '91', nullReason: null, evidence: [{ path: 'name', quote: payload.name }],
    }] }, inputs);
    assert.equal(validateStandardizationEvidence(parsed, inputs, [{ ...candidate, ...target }]), parsed);
  }
});

test('negative guard stays active for ancillary denials and explicit body or structured brand evidence', () => {
  const gpt = { family: 'openai', product: 'chatgpt', tier: 'plus' };
  const claude = { family: 'anthropic', product: 'claude', tier: 'pro' };
  for (const payload of [
    { name: 'Claude Pro 账号 不提供教程' },
    { name: '会员账号', sourceData: { evidence: '实际交付 Claude Pro 账号' } },
    { name: 'Pro 账号', sourceData: { brand: 'Anthropic' } },
  ]) assert.ok(explicitIdentityConflict(gpt, payload, 'text'), payload.name);
  assert.ok(explicitIdentityConflict(claude, { name: 'ChatGPT Plus 账号 不含售后' }, 'text'));
  assert.equal(explicitIdentityConflict({ ...claude, tier: 'team_5x' },
    { name: 'Claude 6.25X 席位成品号', sourceData: { evidence: 'Team席位，Pro使用说明另见教程。' } }, 'text'), null,
    'an unresolved plan is not proof that an otherwise brand-consistent candidate is wrong');
});
