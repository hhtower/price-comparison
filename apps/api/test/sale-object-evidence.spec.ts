import assert from 'node:assert/strict';
import test from 'node:test';
import { assessProductEvidence, explicitIdentityConflict, identityEvidenceConflict } from '../src/standardization/identity-policy.js';
import { buildExtractionPayload } from '../src/ai/adaptive-batching.js';
import { saleEvidenceView } from '../src/standardization/sale-evidence.js';
import { isExcludedApiRelay } from '../src/standardization/catalog-exclusion.js';

const team = { family: 'openai', product: 'chatgpt', tier: 'team' };
const team5x = { ...team, tier: 'team_5x' };
for (const format of ['raw', 'text'] as const) test('discount delivery requires affirmative coupon evidence: ' + format, () => {
  for (const [name, expected] of [
    ['ChatGPT Team 仅售优惠码', true],
    ['Team 优惠码', true],
    ['ChatGPT Team 开通账号不含优惠券', false],
    ['ChatGPT Team 购买账号不包含优惠码', false],
    ['ChatGPT Team 订阅不附带优惠码', false],
    ['Team 订阅不含优惠码', false],
  ] as const) {
    const raw = { id: 'discount', name, spec: '', sourceData: {} };
    const input = format === 'raw' ? raw : buildExtractionPayload(raw);
    const coupon = { family: 'openai', product: 'chatgpt_team_discount_code', tier: 'standard' };
    const sale = assessProductEvidence(input, format);
    assert.equal(sale.identity?.product === 'chatgpt_team_discount_code', expected, name);
    for (const check of [identityEvidenceConflict, explicitIdentityConflict]) {
      assert.equal(check(coupon, input, format) === null, expected, name);
      if (expected) assert.ok(check(team, input, format), name);
    }
  }
});

for (const [name, description] of [
  ['Team提链 CDK', '本商品仅提供结账链接生成工具，不包含账号、订阅费用及优惠券。'],
  ['Team优惠码', '仅售优惠码，不包含最终订阅费用，买家自行支付。'],
  ['Gmail 邮箱账号', '仅售邮箱，需买家自行开通Team订阅。'],
  ['Codex邀请积分', '交付邀请积分，Team账号不支持。'],
  ['ChatGPT 基础账号', '未订阅，买家需自行加入Team后再提取凭证。'],
] as const) test('reviewed distinct sale object: ' + name, () => {
  const raw = { name, sourceData: { evidence: description } };
  for (const [input, format] of [[raw, 'raw'], [buildExtractionPayload({ id: 'other-review', ...raw, spec: '' }), 'text']] as const) {
    assert.ok(identityEvidenceConflict(team, input, format));
    assert.ok(identityEvidenceConflict(team5x, input, format));
    assert.equal(isExcludedApiRelay(input, format), false);
  }
});

test('K12 alone cannot establish a Team subscription tier', () => {
  for (const name of ['G Team K12 成品']) {
    const raw = { name, sourceData: { evidence: 'JSON发货，仅支持Sub2API。' } };
    assert.ok(identityEvidenceConflict(team, raw));
    assert.ok(identityEvidenceConflict(team5x, raw));
    assert.equal(isExcludedApiRelay(raw), false);
  }
});

test('incidental instructions never conceal a contradictory actual sale', () => {
  const plus = { family: 'openai', product: 'chatgpt', tier: 'plus' };
  for (const description of ['不提供教学，实际交付 Claude Pro 账号', '使用教程：实际只交付 API credits', '到期可当资格号使用，实际仅售资格，未开通订阅',
    'Claude Pro账号质保30天', 'ClaudePro账号质保30天', '提供Claude Pro账号并附教程', '已开通Claude Pro订阅，禁止改密', '未开通订阅']) {
    const raw = { name: 'ChatGPT Plus 账号', sourceData: { evidence: description } };
    const frozen = buildExtractionPayload({ id: 'contradiction', ...raw, spec: '' });
    assert.ok(identityEvidenceConflict(plus, raw), description);
    assert.ok(identityEvidenceConflict(plus, frozen, 'text'), description + ' frozen');
  }
  assert.ok(identityEvidenceConflict({ family: 'google', product: 'gemini', tier: 'ultra_5x' }, { name: 'G PRO 5X 菲区官方卡充 全自动' }));
  assert.ok(identityEvidenceConflict(plus, { name: 'Codex API credits 充值' }));
  assert.ok(identityEvidenceConflict(plus, { name: 'ChatGPT Plus 账号', sourceData: { evidence: '本商品为Claude Pro账号，质保30天，住宅IP。' } }));
  assert.ok(identityEvidenceConflict(plus, { name: 'ChatGPT Plus 账号', sourceData: { evidence: '账号现有Plus订阅禁止购买，本商品为Claude Pro账号。' } }));
  assert.ok(identityEvidenceConflict(plus, { name: 'ChatGPT Plus 账号', sourceData: { evidence: '使用教程：交付Claude Pro账号，质保30天。' } }));
  for (const description of ['账号封禁无售后，本商品为Claude Pro账号', '<p>以下情况不属于售后范围：</p><p>• API中转</p><p>• 实际交付Claude Pro账号</p>', '<p>以下情况不属于售后范围：</p><p>• API中转</p><p>实际只交付API credits</p>',
    '账号充值问题自行解决，交付 API credits。', '因官方风控，交付 API credits。', '以下情况不属于售后范围：API中转，交付API credits。',
    '账号封禁无售后， 提供 API credits。', '账号充值问题自行解决，出售Claude Pro账号。',
    ...['。', ';', '；', '!', '！', '?', '？'].map(boundary => `以下情况不属于售后范围：API中转${boundary}交付API credits。`)]) {
    const raw = { name: 'ChatGPT Plus 账号', sourceData: { evidence: description } };
    assert.ok(identityEvidenceConflict(plus, raw), description);
    assert.ok(identityEvidenceConflict(plus, buildExtractionPayload({ id: 'exclusions', ...raw, spec: '' }), 'text'), description);
  }
});

test('sold tutorials, API credits, mailboxes, menus and contradictory delivery remain protected', () => {
  for (const name of ['ChatGPT Plus 使用教程 PDF', 'Codex API Token 充值', 'Gmail 邮箱账号'])
    assert.equal(assessProductEvidence({ name }).kind, 'other', name);
  assert.equal(assessProductEvidence({ name: 'ChatGPT Plus/Pro 5x 订阅' }).kind, 'ambiguous');
  assert.equal(assessProductEvidence({ name: 'ChatGPT Plus 账号', sourceData: { evidence: '<p>实际交付 Claude Pro 账号</p>' } }).kind, 'ambiguous');
  assert.equal(assessProductEvidence({ name: 'Contoso 接码服务' }).kind, 'ambiguous');
  for (const name of ['ChatGPT Plus 注册邮箱', 'Google 邮箱账号']) assert.equal(assessProductEvidence({ name }).kind, 'other', name);
  const contradiction = { name: 'Codex Pro 5x 账号', sourceData: { evidence: '<p>曾用过 0 刀 Plus 卡密的账号禁止充值</p><p>实际交付 Claude Pro 账号</p>' } };
  for (const [input, format] of [[contradiction, 'raw'], [buildExtractionPayload({ id: 'conflict', ...contradiction, spec: '' }), 'text']] as const)
    assert.equal(assessProductEvidence(input, format).kind, 'ambiguous');
});

test('raw and frozen evidence preserve sales claims across HTML and sentence boundaries', () => {
  const cases = [
    [{ name: 'Codex Pro 5x 账号', sourceData: { evidence: '曾用过 0 刀 Plus 卡密的账号禁止充值；实际交付 Claude Pro 账号' } }, 'ambiguous'],
    [{ name: 'Codex Pro 5x 账号', sourceData: { evidence: '曾用过 0 刀 Plus 卡密的账号禁止充值 实际交付 Claude Pro 账号' } }, 'ambiguous'],
    [{ name: 'Codex Pro 5x 账号', sourceData: { evidence: '请先获取 Token 实际交付 Claude Pro 账号' } }, 'ambiguous'],
    [{ name: 'Codex Pro 5x 账号', sourceData: { evidence: '支持 Plus / Pro 覆盖续费 实际交付 Claude Pro 账号' } }, 'ambiguous'],
    [{ name: 'Gemini Pro 账号', sourceData: { evidence: '<p><b>使用教程</b></p><p>交付 Gemini Pro 账号</p>' } }, 'account'],
    [{ name: 'ChatGPT Plus 账号', sourceData: { evidence: '<p>实际交付<strong>微软接码</strong>服务</p>' } }, 'ambiguous'],
  ] as const;
  for (const [raw, expected] of cases) {
    const frozen = buildExtractionPayload({ id: 'case', name: raw.name, spec: '', sourceData: raw.sourceData });
    assert.equal(assessProductEvidence(raw, 'raw').kind, expected, raw.name + ' raw');
    assert.equal(assessProductEvidence(frozen, 'text').kind, expected, raw.name + ' frozen');
  }
  const encoded = { sourceData: { evidence: '&lt;b&gt;字面&lt;/b&gt;' } };
  assert.equal((saleEvidenceView(encoded, 'raw').sourceData as any).evidence, '<b>字面</b>');
  assert.equal((saleEvidenceView({ sourceData: { evidence: '<b>字面</b>' } }, 'text').sourceData as any).evidence, '<b>字面</b>');
});

for (const [name, description, identity] of [
  ['GP Plus 月卡', '交付 Plus 会员账号。买家需要自行接码，附带登录教程。', { family: 'openai', product: 'chatgpt', tier: 'plus' }],
  ['Gemini Pro 账号', '交付 Gemini Pro 成品。首次登录需自行接码；使用说明参考 ChatGPT 教程。', { family: 'google', product: 'gemini', tier: 'pro' }],
  ['Claude Team Premium 账号', '交付 Team Premium 订阅。额度与 Max 5x 相同，升级 Max 20x 需要另外付费。', { family: 'anthropic', product: 'claude', tier: 'team_5x' }],
] as const) test(`usage requirements and plan comparisons do not replace the sale object: ${name}`, () => {
  const evidence = { name, sourceData: { description } };
  assert.deepEqual(assessProductEvidence(evidence).identity, identity);
  assert.equal(identityEvidenceConflict(identity, evidence), null);
});

test('selected plan wins over an explicitly offered list but actual delivery contradictions require review', () => {
  const identity = { family: 'openai', product: 'chatgpt', tier: 'plus' };
  const evidence = { name: 'ChatGPT Plus/Pro 5x 订阅', spec: 'Plus', sourceData: { description: '套餐可选 Plus 或 Pro 5x' } };
  assert.deepEqual(assessProductEvidence(evidence).identity, identity);
  assert.equal(assessProductEvidence({ name: 'ChatGPT Plus/Pro 5x 订阅' }).kind, 'ambiguous');
  assert.equal(assessProductEvidence({ name: 'ChatGPT Plus 账号', sourceData: { description: '实际交付 Claude Pro 账号' } }).kind, 'ambiguous');
  assert.equal(assessProductEvidence({ ...evidence, sourceData: { ...evidence.sourceData, description: '实际交付 ChatGPT Pro 5x 账号' } }).kind, 'ambiguous');
});

test('SMS sale objects retain their identity with API transport and mailbox registration uses', () => {
  for (const evidence of [
    { name: 'Codex 短效单次接码 可接api', sourceData: { description: '交付美国手机号，用 API 收取短信验证码' } },
    { name: 'Google 邮箱注册接码', sourceData: { description: '交付手机号，只接一次短信，不出售邮箱账号。' } },
  ]) {
    const platform = evidence.name.startsWith('Codex') ? 'codex' : 'google';
    assert.deepEqual(assessProductEvidence(evidence).identity, { family: platform === 'codex' ? 'openai' : 'google', product: `${platform}_sms`, tier: 'standard' });
  }
});

test('mailboxes, eligibility accounts, K12 and sold tutorials never acquire the compared subscription', () => {
  for (const evidence of [
    { name: 'Gmail 邮箱账号', sourceData: { description: '用于注册 ChatGPT，可能需要手机接码，不保证 OpenAI 业务。' } },
    { name: 'iCloud 邮箱取件 API', sourceData: { description: '交付邮箱，通过 API 接收邮件验证码。' } },
    { name: 'Claude Max 20x 开通资格号', sourceData: { description: '只售开通资格，未开通会员，买家自行订阅。' } },
    { name: 'Gemini K12 教育资格号', sourceData: { description: '仅提供资格，可申请 Gemini Pro，未开通订阅。' } },
    { name: 'K12 成品号', sourceData: { description: '可以申请Plus学生优惠。' } },
    { name: 'Plus学生认证', sourceData: { description: '通过认证后购买一个月Plus，再领取学生优惠。' } },
    { name: 'Codex新手一站式安装服务', sourceData: { description: '指导注册Google邮箱及ChatGPT账号。' } },
    { name: 'ChatGPT Plus 使用教程 PDF', sourceData: { description: '拍下交付 PDF，教程涉及手机接码。' } },
  ]) {
    assert.equal(assessProductEvidence(evidence).kind, 'other', evidence.name);
    assert.ok(identityEvidenceConflict({ family: 'openai', product: 'chatgpt', tier: 'plus' }, evidence), evidence.name);
  }
});

test('explicitly false mailbox titles conflict with mailbox identities', () => {
  const evidence = { name: 'Gmail 母号', sourceData: { description: '不是谷歌邮箱，实际交付 ChatGPT 普号。' } };
  assert.ok(identityEvidenceConflict({ family: 'google', product: 'gmail', tier: 'standard' }, evidence));
});

test('explicit SMS API inventory is distinct from model API credits with registration instructions', () => {
  for (const name of ['Codex 短信 API 接码服务', 'OpenAI SMS API verification service']) {
    assert.deepEqual(assessProductEvidence({ name, sourceData: { description: '交付手机号和短信验证码，API 自动取码。' } }).identity, { family: 'openai', product: 'codex_sms', tier: 'standard' }, name);
  }
  assert.equal(assessProductEvidence({ name: 'Codex API credits', sourceData: { description: '注册账号需要手机接码' } }).kind, 'other');
});

test('sale assertions are not erased by instructions earlier in the same sentence', () => {
  const evidence = { name: 'ChatGPT Plus 账号', sourceData: { description: '买家自行接码，实际交付 Claude Pro 账号' } };
  assert.equal(assessProductEvidence(evidence).kind, 'ambiguous');
  assert.equal(assessProductEvidence({ name: 'ChatGPT Plus 账号', sourceData: { description: '实际仅交付手机接码服务，不提供会员账号' } }).kind, 'ambiguous');
  assert.equal(assessProductEvidence({ name: 'ChatGPT Plus 账号 支持 Gemini 模型，实际交付 Claude Pro 账号' }).kind, 'ambiguous');
});

test('comparison and after-sales clauses preserve the selected account without proving entitlement elsewhere', () => {
  const evidence = { name: 'Claude Team Premium 账号', sourceData: { description: '额度相当于 Max 5x；升级为 Max 20x 需另外付费；售后不负责 Google 接码。' } };
  assert.deepEqual(assessProductEvidence(evidence).identity, { family: 'anthropic', product: 'claude', tier: 'team_5x' });
});

test('selected SKU cannot erase conflicting product-content assertions formatted as a menu', () => {
  const raw = { name: 'OpenAI Pro5x 官方充值', spec: 'Pro5x',
    sourceData: { evidence: '<p>商品内容：Plus/Team账号。</p>' } };
  for (const format of ['raw', 'text'] as const) {
    const input = format === 'raw' ? raw : buildExtractionPayload({ id: 'product-content-conflict', ...raw });
    assert.equal(assessProductEvidence(input, format).kind, 'ambiguous', format);
  }
});

test('selected platforms resolve advertised menus while a single contradicting title remains ambiguous', () => {
  const selected = { name: 'Google / Codex 接码服务', spec: 'Google' };
  assert.deepEqual(assessProductEvidence(selected).identity, { family: 'google', product: 'google_sms', tier: 'standard' });
  assert.equal(assessProductEvidence({ name: 'Google / Codex 接码服务' }).kind, 'ambiguous');
  assert.equal(assessProductEvidence({ name: 'Codex 接码服务', spec: 'Google' }).kind, 'ambiguous');
  assert.deepEqual(assessProductEvidence({ name: 'ChatGPT / Claude 订阅', spec: 'Claude Pro' }).identity, { family: 'anthropic', product: 'claude', tier: 'pro' });
});
