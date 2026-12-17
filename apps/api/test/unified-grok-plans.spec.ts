import assert from 'node:assert/strict';
import test from 'node:test';
import { assessProductEvidence, identityEvidenceConflict, isValidCatalogIdentity } from '../src/standardization/identity-policy.js';
import { buildExtractionPayload } from '../src/ai/adaptive-batching.js';
import { canonicalProductDisplayName, standardProductDisplayName, standardProductKind } from '@price-comparison/catalog/catalog-display';
import { parseStandardizationProtocolResponse } from '../src/ai/ai.schemas.js';
import { validateStandardizationEvidence } from '../src/ai/standardization-evidence.js';
import { specificationText } from '../src/products/product-spec.js';
import type { JsonValue } from '../src/database/types.js';

test('official unified plans are distinct from historical Grok and X subscriptions', () => {
  for (const tier of ['plus', 'premium', 'super', 'ultra']) {
    const identity = { family: 'xai', product: 'grok', tier };
    assert.equal(isValidCatalogIdentity(identity), true, tier);
    assert.equal(canonicalProductDisplayName(identity), `Grok·X·Cursor ${tier[0]!.toUpperCase() + tier.slice(1)}（统一订阅）`);
    assert.equal(standardProductKind(identity), '账号与订阅');
  }
  assert.equal(standardProductDisplayName('X Premium'), 'X Premium（旧版）');
  assert.equal(standardProductDisplayName('X Premium Plus'), 'X Premium Plus（旧版）');
  assert.equal(standardProductDisplayName('SuperGrok'), 'SuperGrok（旧版）');
  assert.equal(standardProductDisplayName('Grok Heavy'), 'Grok Heavy（旧版）');
});

test('selected unified plans pass raw and frozen evidence without becoming legacy subscriptions', () => {
  for (const [name, spec, tier] of [
    ['Grok Plus 1个月', '', 'plus'],
    ['GroK Premium 30刀新套餐 正规充值 一个月', '', 'premium'],
    ['Grok Super 新版统一会员15x', '', 'super'],
    ['Grok Ultra 50x 会员', '', 'ultra'],
    ['X Premium 新版三合一会员', '', 'premium'],
    ['Grok Plus / Premium / Super / Ultra', 'Premium 1个月', 'premium'],
    ['Grok Plus / Premium / Super / Ultra', 'Plus 1个月', 'plus'],
    ['Grok Plus / Premium / Super / Ultra', 'Super 15x 1个月', 'super'],
    ['Grok Plus / Premium / Super / Ultra', 'Ultra 1个月', 'ultra'],
  ]) {
    const input = { id: '1', name: name!, spec: spec!, sourceData: { evidence: 'Grok、X、Cursor统一订阅，共享AI使用池。' } };
    const identity = { family: 'xai', product: 'grok', tier: tier! };
    for (const [format, evidence] of [['raw', input], ['text', buildExtractionPayload(input)]] as const) {
      assert.deepEqual(assessProductEvidence(evidence, format).identity, identity, name + ' ' + format);
      assert.equal(identityEvidenceConflict(identity, evidence, format), null, name + ' ' + format);
      for (const old of [
        { family: 'x', product: 'premium_membership', tier: 'premium' },
        { family: 'xai', product: 'grok', tier: 'supergrok' },
      ]) assert.ok(identityEvidenceConflict(old, evidence, format), name + ' legacy ' + format);
    }
  }
});

test('selected options in canonical spec also establish the unified Super multiplier', () => {
  for (const selected of ['Super 15x', { plan: 'Super 15x' }, [{ name: 'plan', value: 'Super 15x' }]]) {
    const spec = specificationText(selected);
    const input = { id: '1', name: 'Grok Plus / Premium / Super / Ultra', spec,
      sourceData: { evidence: 'Grok、X、Cursor统一订阅,共享AI使用池。' } };
    const identity = { family: 'xai', product: 'grok', tier: 'super' };
    const payload = buildExtractionPayload(input);
    assert.equal(payload.spec, spec);
    assert.deepEqual(payload.sourceData, input.sourceData);
    for (const [format, evidence] of [['raw', input], ['text', payload]] as const) {
      assert.deepEqual(assessProductEvidence(evidence, format).identity, identity);
      assert.equal(identityEvidenceConflict(identity, evidence, format), null);
    }
  }
});

test('source spec aliases and SKU codes cannot select a unified plan from a shared menu', () => {
  const sources: JsonValue[] = [{ selectedOptions: 'Super 15x' }, { sku: { code: 'Super 15x' } }];
  for (const sourceData of sources) {
    const input = { id: '1', name: 'Grok Plus / Premium / Super / Ultra', spec: '', sourceData };
    for (const [format, evidence] of [['raw', input], ['text', buildExtractionPayload(input)]] as const) {
      assert.equal(assessProductEvidence(evidence, format).identity, undefined, format);
      for (const tier of ['plus', 'premium', 'super', 'ultra'])
        assert.ok(identityEvidenceConflict({ family: 'xai', product: 'grok', tier }, evidence, format), tier + ' ' + format);
    }
  }
});

test('canonical selected Super rejects multiple plans, missing or conflicting multipliers and delivery conflicts', () => {
  for (const [spec, description] of [
    ['', '套餐可选：Plus 1x / Premium 4x / Super 15x / Ultra 50x'],
    ['Super 15x / Ultra 50x', ''],
    ['Super', ''],
    ['Super 4x', ''],
    ['Super 15x', '实际交付Grok Premium会员'],
    ['Super 15x', '实际仅交付Cursor账号，不提供Grok账号'],
  ] as const) {
    const input = { id: '1', name: 'Grok Plus / Premium / Super / Ultra', spec,
      sourceData: { evidence: description } };
    for (const [format, evidence] of [['raw', input], ['text', buildExtractionPayload(input)]] as const) {
      assert.ok(identityEvidenceConflict({ family: 'xai', product: 'grok', tier: 'super' }, evidence, format), spec + ' ' + format);
    }
  }
});

test('legacy names, menu ambiguity, gifts and prices cannot establish a unified plan', () => {
  for (const input of [
    { name: 'X Premium 旧版 1个月' },
    { name: 'X Premium+ 赠送SuperGrok，旧版不是最新三合一' },
    { name: 'SuperGrok 老版30刀会员' },
    { name: 'Grok Super 月订阅' },
    { name: 'Grok Plus / Premium 会员' },
    { name: 'Grok 30美元月卡' },
    { name: 'Grok 普号', sourceData: { evidence: '可升级Premium，售价30美元' } },
    { name: 'Grok Premium', sourceData: { evidence: '实际交付Grok Plus会员' } },
    { name: 'Grok Super 旧版' },
    { name: 'Grok Plus 安装服务' },
    { name: 'Grok Plus 镜像服务' },
    { name: 'Grok Plus mirror subscription' },
    { name: 'Grok Plus', sourceData: { evidence: '实际仅交付Cursor账号，不提供Grok账号' } },
    { name: 'ChatGPT Plus 会员 附赠Grok' },
    { name: 'Grok Plus', sourceData: { evidence: '实际仅交付ChatGPT Plus账号' } },
    { name: 'X Premium 会员 附赠 Grok' },
    { name: 'X Premium会员含Grok权益' },
    { name: 'Grok Plus 1x 1个月', sourceData: { evidence: 'Grok Premium 8刀正规充值' } },
    { name: 'Grok Premium 15x 新版会员' },
    { name: 'Grok Premium 15x 新版会员', spec: '1个月' },
    { name: 'Grok Super Heavy 新版会员' },
  ]) {
    for (const tier of ['plus', 'premium', 'super', 'ultra']) {
      assert.ok(identityEvidenceConflict({ family: 'xai', product: 'grok', tier }, input), input.name + ' ' + tier);
    }
  }
  assert.equal(identityEvidenceConflict({ family: 'x', product: 'premium_membership', tier: 'premium_plus' },
    { name: 'X Premium+ 赠送SuperGrok，旧版不是最新三合一' }), null);
});

test('approved unified and legacy candidates pass citation boundaries without a local identity policy veto', () => {
  for (const [name, family, product, tier] of [
    ['Grok Premium 4x 月卡', 'xai', 'grok', 'premium'],
    ['SuperGrok 旧版月付', 'xai', 'grok', 'supergrok'],
    ['Grok Super 月订阅', 'xai', 'grok', 'supergrok'],
    ['Grok Heavy 旧版', 'xai', 'grok', 'heavy'],
    ['X Premium 旧版 1个月', 'x', 'premium_membership', 'premium'],
    ['X Premium+ 旧版', 'x', 'premium_membership', 'premium_plus'],
    ['Cursor Pro 旧版', 'cursor', 'cursor', 'pro'],
  ] as const) {
    const candidate = { id: '91', family, product, tier, aliases: [] };
    const payload = buildExtractionPayload({ id: '1', name, spec: '' });
    const inputs = [{ id: '1', payload, candidateStandardProductIds: [candidate.id] }];
    const evidence = [{ path: 'name', quote: name }];
    const parsed = parseStandardizationProtocolResponse({ items: [{
      id: '1', standardProductId: candidate.id, nullReason: null, evidence,
    }] }, inputs);
    assert.equal(validateStandardizationEvidence(parsed, inputs, [candidate]), parsed, name);
    assert.equal(parsed.items[0]?.status, 'classified', name);
    assert.equal(parsed.items[0]?.reasonCode, null, name);
    assert.deepEqual(parsed.items[0]?.identity, { kind: 'existing', standardProductId: candidate.id }, name);
    assert.equal(Object.hasOwn(parsed, 'identities'), false);
  }
});
