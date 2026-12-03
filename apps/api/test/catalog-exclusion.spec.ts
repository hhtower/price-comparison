import assert from 'node:assert/strict';
import test from 'node:test';
import { isExcludedApiRelay } from '../src/standardization/catalog-exclusion.js';
import { buildExtractionPayload } from '../src/ai/adaptive-batching.js';

test('explicit model API relay products are excluded before an LLM request', async () => {
  for (const name of [
    'Codex API 中转充值 100刀',
    'DeepSeek API 日卡 1500请求调用券',
    'Claude API credits 额度充值',
    '通用模型 API 号池月卡',
  ]) assert.equal(isExcludedApiRelay({ name }), true, name);

  assert.equal(isExcludedApiRelay({ name: '模型工具服务', sourceData: {
    evidence: '实际只交付模型中转 API URL 和 API KEY，Claude 号池余额。',
  } }), true);
  assert.equal(isExcludedApiRelay({ name: 'API积分-50条', sourceData: { description: '本卡密50积分，1积分=1条，API额度积分。' } }), true);
  const frozen = buildExtractionPayload({ id: 'relay', name: 'Codex API 中转充值 100刀', spec: '', sourceData: {} });
  assert.equal(isExcludedApiRelay(frozen, 'text'), true);
});

for (const name of [
  '【官方充值】Codex 500额度 非Api',
  '【官方直充】Codex 250点使用额度｜非API额度｜直充自己号｜官方点数补充',
  'Codex 500额度 非 API',
  'Codex 500额度 并非 API',
  'Codex 500额度 不是 API',
  'Codex 500额度 并不是 API',
]) test('negated API claims do not exclude credits: ' + name, () => {
  for (const fields of [{ name, spec: '' }, { name: 'Codex 点数补充', spec: name }]) {
    assert.equal(isExcludedApiRelay(fields), false);
    assert.equal(isExcludedApiRelay(buildExtractionPayload({ id: 'credits', ...fields }), 'text'), false);
  }
});

test('negated API and official claims do not bypass positive relay evidence', () => {
  for (const fields of Array.of<Omit<import('../src/ai/adaptive-batching.js').ExtractionInput, 'id' | 'spec'> & { spec?: string }>(
    { name: '【官方充值】Codex API 500额度' },
    { name: 'Codex 非API额度；Claude API 中转充值' },
    { name: 'Claude API 号池充值；Codex 非API额度' },
    { name: 'Codex 非API额度', spec: 'Claude API 中转充值' },
    { name: 'Claude API', spec: '100美元中转余额' },
    { name: 'Codex 非API额度', category: '模型 API 中转' },
    { name: 'Codex 非API额度', sourceData: { category: '额度兑换码' } },
    { name: '【官方充值】Codex 非API额度', sourceData: { evidence: '实际交付 Claude 中转 API 余额。' } },
    { name: '【官方充值】Codex 非API额度', sourceData: { evidence: '实际交付 API URL 和 API KEY，Claude 号池余额。' } },
  )) {
    assert.equal(isExcludedApiRelay(fields), true, JSON.stringify(fields));
    assert.equal(isExcludedApiRelay(buildExtractionPayload({ id: 'mixed-relay', spec: '', ...fields }), 'text'), true, JSON.stringify(fields));
  }
});

test('explicit relay categories exclude listings without requiring title or endpoint evidence', () => {
  for (const category of ['额度兑换码', '中转', 'API 中转', '模型 API 中转', '中转站', 'API relay']) {
    for (const fields of [{ category }, { sourceCategory: category }, { sourceData: { category } }]) {
      assert.equal(isExcludedApiRelay({ name: '通用服务', ...fields }), true, JSON.stringify(fields));
    }
    const frozen = buildExtractionPayload({ id: 'category-relay', name: '通用服务', spec: '', category });
    assert.equal(isExcludedApiRelay(frozen, 'text'), true, category);
  }
  assert.equal(isExcludedApiRelay({
    name: 'ChatGPT Plus 账号', category: '额度兑换码', sourceData: { evidence: '实际只交付 ChatGPT Plus 账号。' },
  }), true, 'explicit relay categories take precedence over account title and delivery claims');
});

test('generic categories and standalone endpoints stay eligible for LLM review', () => {
  for (const category of ['兑换码', '账号', '订阅', 'API 服务', '游戏充值卡', '邮箱']) {
    assert.equal(isExcludedApiRelay({ name: '通用服务', category }), false, category);
  }
  assert.equal(isExcludedApiRelay({
    name: '100元余额卡', sourceData: { apiEndpoint: 'https://relay.invalid/v1' },
  }), false);
});

test('non-model and negated relay categories stay eligible for semantic assessment', () => {
  for (const input of [
    { name: 'Gmail 邮箱 API 服务', category: '邮件中转' },
    { name: '邮箱 API 取件服务', category: 'SMTP relay' },
    { name: 'OpenAI 短信 API 接码服务', category: 'SMS relay' },
    { name: 'ChatGPT Plus 账号', category: '官方订阅（非中转）' },
    { name: 'API 接入教程', category: 'API 中转教程' },
    { name: '信号继电器', category: 'relay' },
  ]) assert.equal(isExcludedApiRelay(input), false, input.category);
});

test('model API relay risk disclaimers alone remain eligible for LLM review', async () => {
  assert.equal(isExcludedApiRelay({
    name: '【正规实付】Super Grok 12个月年卡 全程质保订阅',
    sourceData: { evidence: '账号封禁无售后：官方风控导致的账号封禁，99% 是由于违规使用（例如 API 中转、频繁切换节点），因此封号不在质保范围。' },
  }), false);
  assert.equal(isExcludedApiRelay({
    name: '普通会员年卡', sourceData: { evidence: 'API中转属于违规使用，封号不在售后范围。' },
  }), false);
});

test('separate delivery and negated API clauses do not combine into a relay sale', () => {
  for (const input of [
    { name: 'Codex 250额度 非API', spec: '', sourceData: { evidence:
      '本商品为 Codex 专用使用额度，不属于 OpenAI API 余额，也不是 API Credits，不能用于 API 接口调用。' } },
    { name: 'Grok Premium 订阅月卡', spec: '', sourceData: { evidence:
      '本商品包含 Grok、Cursor、X 订阅权益。\nAPI 不代表额外的独立余额。\n充值后获得订阅。' } },
    { name: 'Gemini Ultra 20x 成品号', spec: '', sourceData: { evidence:
      '发货格式：账号、密码、2FA。\n会员权益不等同于付费 Gemini API 额度。' } },
    { name: 'Codex 官方点数', spec: '', sourceData: { evidence:
      '实际交付非 OpenAI API 余额，而是 Codex 官方使用点数。' } },
  ]) {
    assert.equal(isExcludedApiRelay(input), false, input.name);
    assert.equal(isExcludedApiRelay(buildExtractionPayload({ id: 'separate-claims', ...input }), 'text'), false, input.name);
    const positive = { ...input, sourceData: { evidence: input.sourceData.evidence + '\n实际交付 Claude API 中转余额。' } };
    assert.equal(isExcludedApiRelay(positive), true, 'an independent positive delivery still excludes the offer');
  }
});

for (const [name, body, expected] of [
  ['会员兑换卡', '实际交付不包含任何 Gemini API 余额。', false],
  ['会员兑换卡', '实际交付不包含独立付费 Gemini API 余额。', false],
  ['会员兑换卡', '实际交付不是额外的 Gemini API 余额。', false],
  ['非官方 Claude API 中转充值100刀', '', true],
  ['并非官方的 Claude API 中转充值100刀', '', true],
  ['不是官方的Claude API中转充值100刀', '', true],
  ['并不是官方的Claude API中转充值100刀', '', true],
  ['不是独家渠道的Claude API中转充值100刀', '', true],
  ['会员兑换卡', '实际交付的并不是官方渠道的Claude API中转余额。', true],
  ['会员兑换卡', '并非实际交付Claude API余额。', false],
  ['会员兑换卡', '实际交付并不是任何独立付费的Gemini API余额。', false],
  ['会员兑换卡', '实际交付不包含官方Claude API余额。', false],
  ['会员兑换卡', '实际交付非常稳定的Claude API中转余额。', true],
  ['会员兑换卡', '并非实际交付 Claude API 中转余额。', false],
  ['会员兑换卡', '发货为会员账号。\n不包含模型中转 API URL 和 API KEY。', false],
  ['会员兑换卡', '实际交付不提供任何模型中转 API URL 和 API KEY。', false],
  ['会员兑换卡', '实际交付会员账号，不包含额外的 API URL 和 API KEY，Claude 号池余额。', false],
  ['Claude API 中转充值 100刀', '实际交付 Claude API 中转余额，不提供账号密码。', true],
  ['Claude API 中转充值 100刀', '实际交付不包含任何账号密码。', true],
  ['Claude API 中转充值 100刀', '发货为 API URL 和 API KEY，Claude 号池余额，不提供账号密码。', true],
  ['Claude API 中转充值 100刀', '实际只交付 Codex 账号，充值到买家自己的账号。', false],
  ['Claude API 中转充值 100刀', '实际交付会员账号。\n实际交付 Claude API 中转余额。', true],
  ['会员兑换卡', '实际交付不包含任何 Gemini API 余额。\n实际交付 Claude API 中转余额。', true],
  ['会员兑换卡', '发货为会员账号，不包含模型中转 API URL 和 API KEY。\n实际交付 API URL 和 API KEY，Claude 号池余额。', true],
  ['充值卡密', '实际交付 Claude API，100美元中转余额。', true],
  ['充值卡密', '实际交付 Claude API\n100美元中转余额。', true],
  ['充值卡密', '实际交付 Claude API，余额100美元。', true],
  ['充值卡密', '实际交付 Claude API，不含100美元中转余额。', false],
  ['充值卡密', '实际交付 Claude API，另售100美元邮箱额度。', false],
  ['充值卡密', '实际交付 Claude API，使用说明：100美元中转余额。', false],
  ['充值卡密', '实际交付 Claude API，不含额外余额。\n100美元中转余额。', false],
  ['充值卡密', '实际交付 Claude API，不含额外余额。\n实际交付 Gemini API 中转余额。', true],
  ['模型工具服务', '实际交付 API URL，API KEY，Claude 号池余额。', true],
  ['模型工具服务', '实际交付 API URL，不提供 API KEY，Claude 号池余额。', false],
  ['模型工具服务', '实际交付 API URL 和 API KEY，不包含 Claude 号池余额。', false],
] as const) {
  for (const format of ['raw', 'text'] as const) test(`scoped relay delivery (${format}): ${body || name}`, () => {
    const raw = { id: 'scoped-delivery', name, spec: '', sourceData: { evidence: body } };
    assert.equal(isExcludedApiRelay(format === 'raw' ? raw : buildExtractionPayload(raw), format), expected);
  });
}

test('relay delivery cannot borrow credentials or billing from another source field', () => {
  for (const sourceData of [
    { evidence: '实际交付会员账号。', description: '模型中转 API URL 和 API KEY，Claude 号池余额。' },
    { evidence: '实际交付 Claude API。', description: '100美元中转余额。' },
    { evidence: '实际交付 API URL 和 API KEY。', description: 'Claude 号池余额。' },
  ]) {
    const raw = { id: 'separate-fields', name: '会员兑换卡', spec: '', sourceData };
    assert.equal(isExcludedApiRelay(raw), false);
    assert.equal(isExcludedApiRelay(buildExtractionPayload(raw), 'text'), false);
  }
});

test('incidental API, balance and policy-warning evidence stays eligible for LLM review', async () => {
  const ambiguous = [
    { name: 'ChatGPT Plus 账号', sourceData: { evidence: 'API中转教程与使用说明。' } },
    { name: 'API服务', sourceData: { evidence: '实际交付 API URL 和 API KEY。' } },
    { name: 'Tavily API 每月1000次额度' },
    { name: 'Tavily API 每月1000次搜索额度' },
    { name: 'Tavily API 每月1000次额度', sourceData: { evidence: '实际交付 API Key，每月1000次搜索额度，供 Claude 和 Codex 模型调用。' } },
    { name: 'OpenAI 短信 API 接码服务' },
    { name: 'Codex API 接入教程' },
    { name: 'Codex 250额度（充值到你的账号）' },
    { name: 'Codex API 中转充值 100刀', sourceData: { evidence: '实际只交付 Codex 账号，充值到买家自己的账号。' } },
    { name: 'Claude API 服务' },
  ];
  for (const evidence of ambiguous) assert.equal(isExcludedApiRelay(evidence), false, evidence.name);
});
