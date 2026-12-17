import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identityEvidenceConflict, explicitIdentityConflict } from '../src/standardization/identity-policy.js';
import { buildExtractionPayload } from '../src/ai/adaptive-batching.js';

test('known invalid identity hints cannot pass publication constraints even after model approval', () => {
  const cases = [
    ['ChatGPT Pro 100,000美元 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro 100-200美元 月卡', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro 100,000USD 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro $100,000 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro 100000美元 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro USD 100,000 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT 1,100美元 Pro 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro 100 ,000美元 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro 100美元-200美元 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro -100美元 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['ChatGPT Pro .100美元 账号', 'openai', 'chatgpt', 'pro_5x'],
    ['微软个人365邮箱', 'microsoft', 'outlook', 'standard'],
    ['Microsoft 个人365邮箱', 'microsoft', 'outlook', 'standard'],
    ['Codex 0额度', 'openai', 'codex', 'credits'],
    ['Codex 00积分', 'openai', 'codex', 'credits'],
    ['Codex 0.00额度', 'openai', 'codex', 'credits'],
    ['Codex -1额度', 'openai', 'codex', 'credits'],
  ] as const;
  for (const [name, family, product, tier] of cases) {
    assert.ok(identityEvidenceConflict({ family, product, tier }, { name }, 'text'), name);
    assert.ok(explicitIdentityConflict({ family, product, tier }, { name }, 'text'), name);
  }
});

test('currency-prefixed Pro menus and ranges cannot be hidden by unitless shorthand', () => {
  for (const name of ['ChatGPT Pro10/$200账号', 'ChatGPT Pro10 - $200账号',
    'ChatGPT Pro10 / USD 200账号', 'ChatGPT Pro10 - USD 200账号']) {
    for (const format of ['raw', 'text'] as const) for (const [amount, tier] of [[100, 'pro_5x'], [200, 'pro_20x']] as const) {
      const raw = { id: 'pro-menu', name, spec: '', sourceData: { evidence: `兑换后获得Pro${amount}美元订阅。` } };
      const evidence = format === 'raw' ? raw : buildExtractionPayload(raw);
      const identity = { family: 'openai', product: 'chatgpt', tier };
      assert.ok(identityEvidenceConflict(identity, evidence, format), name);
      assert.ok(explicitIdentityConflict(identity, evidence, format), name);
    }
  }
});

test('duration tokens are not Pro amount assertions in shared publication constraints', () => {
  const identity = { family: 'openai', product: 'chatgpt', tier: 'pro_20x' };
  for (const name of ['ChatGPT Pro 30天 20x 账号', 'ChatGPT Pro 1个月 20x 账号',
    'ChatGPT Pro 20X 500刀账号', 'ChatGPT Pro USD 200 账号', 'ChatGPT 200美元 Pro账号']) {
    for (const format of ['raw', 'text'] as const) {
      assert.equal(explicitIdentityConflict(identity, { name }, format), null, name);
      assert.equal(identityEvidenceConflict(identity, { name }, format), null, name);
    }
  }
});

test('unitless multiplier shorthand needs plan evidence without becoming a dollar amount', () => {
  const identity = { family: 'openai', product: 'chatgpt', tier: 'pro_5x' };
  for (const format of ['raw', 'text'] as const) {
    const body = { sourceData: { evidence: '兑换后获得Pro 100美元订阅。' } };
    assert.equal(identityEvidenceConflict(identity, { name: 'ChatGPT IOS渠道Pro10 CDK 官方充值', ...body }, format), null);
    assert.equal(explicitIdentityConflict(identity, { name: 'ChatGPT IOS渠道Pro10 CDK 官方充值', ...body }, format), null);
    assert.ok(identityEvidenceConflict(identity, { name: 'ChatGPT Pro10账号' }, format));
    for (const name of ['ChatGPT Pro10美元账号', 'ChatGPT Pro $10账号', 'ChatGPT Pro USD 10账号',
      'ChatGPT Pro1000美元账号', 'ChatGPT Pro100/200账号', 'ChatGPT Pro100-200美元账号',
      'ChatGPT Pro10/Pro200账号', 'ChatGPT Pro200/Pro10账号']) {
      assert.ok(identityEvidenceConflict(identity, { name, ...body }, format), name);
      assert.ok(explicitIdentityConflict(identity, { name, ...body }, format), name);
    }
  }
});
