import assert from 'node:assert/strict';
import test from 'node:test';
import { BoundedCandidateIndex, type CandidateDocument, type CandidateSearchQuery } from '../src/standardization/candidate-index.js';
import { VersionedCandidateIndex } from '../src/standardization/versioned-candidate-index.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';

function searchAll(documents: CandidateDocument[], query: CandidateSearchQuery, topK = 3) {
  const options = { maxScanned: 100, maxCompared: 10, topK };
  const incremental = VersionedCandidateIndex.build({ version: 1n, aliasPolicyVersion: 'test', documents: [] }, options);
  assert.equal(incremental.applyChanges(documents.map(document => ({
    version: 2n, standardProductId: document.id, operation: 'upsert' as const, document,
  })), 2n).targetVersionReady, true);
  const result = new BoundedCandidateIndex(documents, options).search(query);
  assert.deepEqual(incremental.search(query), result);
  assert.deepEqual(VersionedCandidateIndex.build({ version: 2n, aliasPolicyVersion: 'test', documents }, options).search(query), result);
  assert.ok(result.stats.scanned <= 100);
  assert.ok(result.stats.compared <= 10);
  assert.ok(result.candidates.length <= topK);
  return result.candidates;
}

const plans: CandidateDocument[] = [
  { id: 'a', family: 'acme', product: 'studio', tier: 'plus', displayName: 'Acme Studio Plus', aliases: [] },
  { id: 'b', family: 'bravo', product: 'editor', tier: 'plus', displayName: 'Bravo Editor Plus', aliases: [] },
  { id: 'c', family: 'acme', product: 'studio', tier: 'pro', displayName: 'Acme Studio Pro', aliases: [] },
  { id: 'd', family: 'acme', product: 'studio', tier: 'pro_plus', displayName: 'Acme Studio Pro+', aliases: [] },
];

test('a brandless explicit plan recalls alternatives without assigning a platform or folding Plus into Pro+', () => {
  const candidates = searchAll(plans, { text: 'Plus 月卡 官方直充自己账号' });
  assert.deepEqual(new Set(candidates.map(c => c.id)), new Set(['a', 'b']));
  assert.ok(candidates.every(c => !c.routes.includes('supplement') && !c.routes.includes('canonical')));
  assert.deepEqual(searchAll(plans, { text: 'Unrelatedbrand Pro+' }), []);
  assert.deepEqual(searchAll(plans, { text: '普通会员账号' }), []);
});

test('numbers and generic marketing words cannot establish primary identity relevance', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'acme', product: 'studio', tier: 'pro_100', displayName: 'Acme Pro 100', aliases: [] },
    { id: 'b', family: 'bravo', product: 'api', tier: 'standard', displayName: 'Bravo 官方 API', aliases: [] },
  ];
  assert.deepEqual(searchAll(documents, { text: '人工100%成功 官方直充' }), []);
});

test('explicit currency plan amounts remain searchable while percentages and quantities are not plan amounts', () => {
  const documents: CandidateDocument[] = [100, 200, 500].map(amount => ({
    id: String(amount), family: 'openai', product: 'chatgpt', tier: `pro_${amount}`,
    displayName: `ChatGPT Pro ${amount}`, aliases: [],
  }));
  for (const amount of [100, 200, 500]) {
    for (const text of [`Codex ${amount}刀套餐 成品号`, `Pro${amount} 成品号`, `Pro ${amount}$ 会员`, `Codex ${amount}💲套餐`]) {
      const candidates = searchAll(documents, { text });
      assert.equal(candidates[0]?.id, String(amount), text);
    }
  }
  assert.deepEqual(searchAll(documents, { text: '500个账号 100%成功' }), []);
  assert.ok(searchAll(documents, { primaryText: 'Codex 高档会员', text: 'Codex 高档会员 套餐原价500美金' }).some(c => c.id === '500'));
});

test('delivery durations and credentials do not hide an otherwise brandless Plus plan', () => {
  for (const text of ['Plus 月卡 24h自助 账号密码2FA CDK', 'Plus成品号 账密+2FA']) {
    assert.deepEqual(new Set(searchAll(plans, { text }).map(c => c.id)), new Set(['a', 'b']));
  }
});

test('body identity tokens are scanned before title fragments exhaust the budget', () => {
  const documents: CandidateDocument[] = [
    ...Array.from({ length: 30 }, (_, n) => ({
      id: `a${n}`, family: 'example', product: `tool_${n}`, tier: 'standard', displayName: `官方直充服务${n}`, aliases: [],
    })),
    { id: 'z', family: 'northstar', product: 'editor', tier: 'plus', displayName: 'Northstar Editor Plus', aliases: [] },
  ];
  assert.ok(searchAll(documents, {
    primaryText: '官方直充服务 月卡',
    text: '官方直充服务 月卡 Northstar Editor Plus 订阅',
  }).some(c => c.id === 'z'));
});

test('rare Chinese name fragments survive a scan budget consumed by common Latin fragments', () => {
  const documents: CandidateDocument[] = [
    ...Array.from({ length: 5 }, (_, n) => ({
      id: `a${n}`, family: 'abc', product: `tool_${n}`, tier: 'standard', aliases: [],
    })),
    { id: 'z', family: 'northstar', product: 'account', tier: 'standard', displayName: '北辰账号', aliases: [] },
  ];
  const options = { maxScanned: 10, maxCompared: 10, topK: 10 };
  const incremental = VersionedCandidateIndex.build({ version: 1n, aliasPolicyVersion: 'test', documents: [] }, options);
  incremental.applyChanges(documents.map(document => ({
    version: 2n, standardProductId: document.id, operation: 'upsert' as const, document,
  })), 2n);
  const query = { text: 'abc优选北辰账号' };
  const result = new BoundedCandidateIndex(documents, options).search(query);
  assert.ok(result.candidates.some(c => c.id === 'z'));
  assert.ok(result.stats.scanned <= 10);
  assert.deepEqual(incremental.search(query), result);
});

test('Chinese sale purpose recalls a tutorial instead of losing it behind unrelated tutorials and mailbox aliases', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'acme', product: 'email', tier: 'standard', displayName: 'Acme 邮箱', aliases: ['Acme Mail'] },
    { id: 'b', family: 'bravo', product: 'tutorial', tier: 'standard', displayName: 'Bravo 注册教程', aliases: [] },
    { id: 'z', family: 'acme', product: 'account_usage_tutorial', tier: 'standard', displayName: 'Acme 账号使用教程', aliases: [] },
  ];
  const candidates = searchAll(documents, { text: 'Acme Mail 详细注册教程 100%有效', primaryText: 'Acme Mail 详细注册教程 100%有效' }, 2);
  assert.ok(candidates.some(c => c.id === 'z'));
  assert.equal(candidates.some(c => c.id === 'b'), false);
});

test('meaningful Chinese name fragments recall a brand and binding service without generic account overlap', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'northstar', product: 'email', tier: 'standard', displayName: '星河邮箱', aliases: [] },
    { id: 'b', family: 'acme', product: 'binding', tier: 'standard', displayName: 'Acme 绑卡服务', aliases: [] },
    { id: 'c', family: 'bravo', product: 'account', tier: 'standard', displayName: 'Bravo 账号服务', aliases: [] },
  ];
  assert.equal(searchAll(documents, { text: '个人星河号 已开验证' })[0]?.id, 'a');
  assert.equal(searchAll(documents, { text: '人工绑卡成功' })[0]?.id, 'b');
  assert.deepEqual(searchAll(documents, { text: '普通账号服务' }), []);
});

test('already verified login wording does not fill the shortlist with unrelated verification services', () => {
  const documents: CandidateDocument[] = [
    ...Array.from({ length: 12 }, (_, n) => ({
      id: `a${n}`, family: `vendor${n}`, product: 'verification', tier: 'standard', displayName: `平台${n}登录验证服务`, aliases: [],
    })),
    { id: 'z', family: 'acme', product: 'email', tier: 'standard', displayName: 'Acme Mail', aliases: ['Acme Mail'] },
  ];
  const candidates = searchAll(documents, {
    primaryText: '成品号 已过验证可直接登录',
    text: '成品号 已过验证可直接登录。交付 Acme Mail 账号。',
  });
  assert.deepEqual(candidates.map(c => c.id), ['z']);
});

test('explicit multiword login verification remains a searchable service', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'acme', product: 'login_help', tier: 'standard', displayName: 'Acme 账号登录验证协助', aliases: [] },
  ];
  assert.equal(searchAll(documents, { text: '个人邮箱代扫码 过登录验证' })[0]?.id, 'a');
});

test('a selected tier can use body platform evidence despite incidental mailbox wording in the title', () => {
  const documents: CandidateDocument[] = [
    ...Array.from({ length: 6 }, (_, n) => ({
      id: `a${n}`, family: 'inbox', product: `mail_${n}`, tier: 'standard', displayName: `Inbox 邮箱收件${n}`, aliases: [],
    })),
    { id: 'z', family: 'acme', product: 'studio', tier: 'plus', displayName: 'Acme Plus', aliases: [] },
  ];
  assert.ok(searchAll(documents, {
    primaryText: 'Plus成品号 Inbox邮箱收件',
    text: 'Plus成品号 Inbox邮箱收件。实际交付 Acme Plus 订阅。',
  }, 2).some(c => c.id === 'z'));
});

test('sold tutorial and eligibility clues retain their own candidates within a crowded brand', () => {
  const documents: CandidateDocument[] = [
    ...Array.from({ length: 12 }, (_, n) => ({
      id: `a${n}`, family: 'acme', product: `account_${n}`, tier: 'standard', displayName: `Acme Mail 账号 ${n}`, aliases: [],
    })),
    { id: 'y', family: 'acme', product: 'eligibility', tier: 'standard', displayName: 'Acme 试用资格账号', aliases: [] },
    { id: 'z', family: 'acme', product: 'tutorial', tier: 'standard', displayName: 'Acme 账号使用教程', aliases: [] },
  ];
  for (const [text, expected] of [['Acme Mail 详细注册教程', 'z'], ['Acme Mail 试用资格号', 'y']]) {
    assert.ok(searchAll(documents, { text: text! }, 2).some(c => c.id === expected));
  }
});

test('included tutorials and denied eligibility are not promoted as the sold object', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'acme', product: 'tutorial', tier: 'standard', displayName: 'Acme 使用教程', aliases: [] },
    { id: 'b', family: 'acme', product: 'eligibility', tier: 'standard', displayName: 'Acme Plus 资格号', aliases: [] },
    { id: 'z', family: 'acme', product: 'studio', tier: 'plus', displayName: 'Acme Plus', aliases: [] },
  ];
  for (const text of ['Acme Plus 账号 附赠教程', 'Acme Plus 已开通账号，不是资格号']) {
    assert.equal(searchAll(documents, { text }, 1)[0]?.id, 'z', text);
  }
});

test('an explicit plan qualification keeps eligibility alternatives even without a platform identity', () => {
  const documents: CandidateDocument[] = [
    ...plans,
    { id: 'y', family: 'acme', product: 'eligibility', tier: 'standard', displayName: 'Acme Plus 试用资格号', aliases: [] },
    { id: 'z', family: 'bravo', product: 'eligibility', tier: 'standard', displayName: 'Bravo Plus 试用资格号', aliases: [] },
  ];
  assert.deepEqual(new Set(searchAll(documents, { text: '有免费Plus资格 账号2FA' }, 2).map(c => c.id)), new Set(['y', 'z']));
});

test('Team eligibility and binding services do not gain a subscription supplement', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'openai', product: 'chatgpt', tier: 'team', displayName: 'ChatGPT Team', aliases: [] },
    { id: 'b', family: 'openai', product: 'business_trial_eligibility', tier: 'standard', displayName: 'ChatGPT Business试用资格账号', aliases: [] },
    { id: 'c', family: 'openai', product: 'card_binding', tier: 'standard', displayName: 'ChatGPT 绑卡服务', aliases: [] },
  ];
  for (const text of ['ChatGPT Team 资格号 自行绑卡', 'ChatGPT Team 代绑卡服务', 'ChatGPT Team 注册教程']) {
    assert.equal(searchAll(documents, { text }).some(c => c.routes.includes('supplement')), false, text);
  }
});

test('a meaningful Chinese body action survives generic card tokens within the unchanged top20 budget', () => {
  const documents: CandidateDocument[] = [
    ...Array.from({ length: 20 }, (_, n) => ({
      id: `a${n}`, family: 'card', product: `card_${n}`, tier: 'standard', displayName: `Card ${n}`, aliases: [],
    })),
    ...Array.from({ length: 80 }, (_, n) => ({
      id: `u${n}`, family: `unrelated${n}`, product: `object${n}`, tier: 'standard', aliases: [],
    })),
    { id: 'z', family: 'acme', product: 'account_card_binding_service', tier: 'standard', displayName: 'Acme 绑卡服务', aliases: [] },
  ];
  const query = { primaryText: 'Team 代充 请自带资格号', text: 'Team 代充 请自带资格号。提交绑卡页面链接，由服务方完成绑定。1 card' };
  const incremental = VersionedCandidateIndex.build({ version: 1n, aliasPolicyVersion: 'test', documents: [] });
  incremental.applyChanges(documents.map(document => ({
    version: 2n, standardProductId: document.id, operation: 'upsert' as const, document,
  })), 2n);
  const result = new BoundedCandidateIndex(documents).search(query);
  assert.ok(result.candidates.some(c => c.id === 'z'));
  assert.ok(result.candidates.length <= 20);
  assert.ok(result.stats.scanned <= 2000);
  assert.ok(result.stats.compared <= 400);
  assert.deepEqual(incremental.search(query), result);
});

test('an explicit primary token outranks a weaker shared Chinese fragment', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'bravo', product: 'api_credits', tier: 'standard', displayName: 'Bravo 官方 API 额度与访问', aliases: ['API API API'] },
    { id: 'b', family: 'acme', product: 'tool', tier: 'standard', aliases: [] },
    { id: 'c', family: 'acme', product: 'editor', tier: 'standard', aliases: [] },
    { id: 'z', family: 'acme', product: 'credits', tier: 'standard', displayName: 'Acme 额度积分', aliases: [] },
  ];
  assert.equal(searchAll(documents, { text: 'Acme 额度补充 非API' }, 1)[0]?.family, 'acme');
});

test('a supported heuristic breaks a tier tie without overriding a different explicit primary brand', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'bravo', product: 'editor', tier: 'plus', displayName: 'Bravo Plus', aliases: [] },
    { id: 'z', family: 'acme', product: 'studio', tier: 'plus', displayName: 'Acme Studio Plus', aliases: [] },
  ];
  const hint = { canonicalKey: buildCanonicalStandardKey(documents[1]!), canonicalKeyConfidence: 'heuristic' as const };
  assert.equal(searchAll(documents, { ...hint, primaryText: 'Plus 月卡', text: 'Plus 月卡 Acme Bravo' }, 1)[0]?.id, 'z');
  assert.equal(searchAll(documents, { ...hint, primaryText: 'Bravo Plus 月卡', text: 'Bravo Plus 月卡 Acme' }, 1)[0]?.id, 'a');
});

test('shared-account adjectives do not displace a supported plan with an unrelated account service', () => {
  const target = { ...plans[0]!, id: 'z' };
  const documents = [
    { id: 'a', family: 'bravo', product: 'account_service', tier: 'standard', displayName: 'Bravo 独享账号服务', aliases: [] },
    target,
  ];
  assert.equal(searchAll(documents, { text: 'Channel Plus独享成品账号',
    canonicalKey: buildCanonicalStandardKey(target), canonicalKeyConfidence: 'heuristic' }, 1)[0]?.id, 'z');
});

test('required eligibility is a precondition rather than the object sold', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'acme', product: 'discount_eligibility', tier: 'standard', displayName: 'Acme 半价资格号', aliases: [] },
    { id: 'z', family: 'acme', product: 'studio', tier: 'super', displayName: 'Acme Super', aliases: [] },
  ];
  assert.equal(searchAll(documents, { text: 'Acme Super 充值 需半价资格' }, 1)[0]?.id, 'z');
});

test('phone verification status on an account does not promote a verification delivery', () => {
  const target = { ...plans[0]!, id: 'z' };
  const documents = [
    { id: 'a', family: 'bravo', product: 'sms', tier: 'standard', displayName: 'Bravo 手机验证码接收服务', aliases: [] },
    target,
  ];
  for (const status of ['未接手机验证码', '已接手机验证码', '已绑定手机号']) {
    assert.equal(searchAll(documents, { text: `Channel Plus成品号 ${status}`,
      canonicalKey: buildCanonicalStandardKey(target), canonicalKeyConfidence: 'heuristic' }, 1)[0]?.id, 'z', status);
  }
});

test('explicit body tokens stay ahead of incidental Chinese instruction fragments', () => {
  const documents: CandidateDocument[] = [
    ...Array.from({ length: 12 }, (_, n) => ({
      id: `b${n}`, family: 'beacon', product: `studio_${n}`, tier: 'standard', aliases: [],
    })),
    { id: 'a', family: 'other', product: 'guide', tier: 'standard', displayName: '操作指导服务', aliases: [] },
  ];
  assert.equal(searchAll(documents, {
    primaryText: '月卡',
    text: '月卡。交付 Beacon 账号，请先阅读操作指导说明。',
  }, 1)[0]?.family, 'beacon');
});

test('ordinary accounts keep their tier when paid tiers are only future upgrade options', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'acme', product: 'studio', tier: 'pro', displayName: 'Acme Pro', aliases: [] },
    { id: 'b', family: 'acme', product: 'studio', tier: 'max', displayName: 'Acme Max', aliases: [] },
    { id: 'z', family: 'acme', product: 'studio', tier: 'free', displayName: 'Acme 普通账号', aliases: [] },
  ];
  assert.equal(searchAll(documents, { text: 'Acme 普号 白号 可充值Pro Max' }, 1)[0]?.id, 'z');
  assert.equal(searchAll(documents, { text: 'Acme Pro 账号 非普通账号' }, 1)[0]?.id, 'a');
});

test('words inside incidental redemption URLs do not outrank the explicit body product', () => {
  const documents: CandidateDocument[] = [
    ...Array.from({ length: 12 }, (_, n) => ({
      id: `b${n}`, family: 'beacon', product: `studio_${n}`, tier: 'standard', aliases: [],
    })),
    { id: 'a', family: 'other', product: 'max', tier: 'standard', displayName: 'Other Max', aliases: [] },
  ];
  assert.equal(searchAll(documents, {
    primaryText: '月卡',
    text: '月卡。交付 Beacon 账号，兑换入口 https://max.example.test/help',
  }, 1)[0]?.family, 'beacon');
});

test('an explicit numbered plan label outranks a heuristic generic Pro suggestion', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'other', product: 'studio', tier: 'pro', displayName: 'Other Pro', aliases: [] },
    { id: 'z', family: 'acme', product: 'studio', tier: 'pro_5x', displayName: 'Acme Pro 100', aliases: [] },
  ];
  assert.equal(searchAll(documents, { primaryText: 'Pro100$ 月卡', text: 'Pro100$ 月卡 Other Acme',
    canonicalKey: buildCanonicalStandardKey(documents[0]!), canonicalKeyConfidence: 'heuristic' }, 1)[0]?.id, 'z');
});

test('Business alone does not establish a different primary brand', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'bravo', product: 'studio', tier: 'business', displayName: 'Bravo Business', aliases: [] },
    { id: 'z', family: 'acme', product: 'business_plan', tier: 'standard', displayName: 'Acme Business', aliases: [] },
  ];
  assert.equal(searchAll(documents, { text: 'Acme Business 年卡优惠码' }, 1)[0]?.id, 'z');
});

test('an explicitly named short subscription tier retains its supported identity', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'acme', product: 'code', tier: 'standard', displayName: 'Acme Code', aliases: [] },
    { id: 'z', family: 'acme', product: 'studio', tier: 'go', displayName: 'Acme Studio Go', aliases: [] },
  ];
  assert.equal(searchAll(documents, { text: 'Acme Code Go 月卡',
    canonicalKey: buildCanonicalStandardKey(documents[1]!), canonicalKeyConfidence: 'heuristic' }, 1)[0]?.id, 'z');
});

test('a restriction phrase cannot promote an unrelated product sharing a negation word', () => {
  const target = { ...plans[0]!, id: 'z' };
  assert.equal(searchAll([
    { id: 'a', family: 'game', product: 'tool', tier: 'standard', displayName: '英雄没有闪辅助脚本授权', aliases: [] },
    target,
  ], { text: 'Channel Plus成品号 没有五小时限制',
    canonicalKey: buildCanonicalStandardKey(target), canonicalKeyConfidence: 'heuristic' }, 1)[0]?.id, 'z');
});

test('a body Business clue can support explicit eligibility without becoming primary brand evidence', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'acme', product: 'studio', tier: 'team', displayName: 'Acme Team', aliases: [] },
    { id: 'z', family: 'acme', product: 'business_trial_eligibility_account', tier: 'standard', displayName: 'Acme Business试用资格账号', aliases: [] },
  ];
  assert.equal(searchAll(documents, { primaryText: 'Team免费资格号', text: 'Team免费资格号 Business免费资格号' }, 1)[0]?.id, 'z');
});

test('non-plan catalog tier words cannot elevate another brand over primary identity evidence', () => {
  const documents: CandidateDocument[] = [
    { id: 'a', family: 'other', product: 'account', tier: 'kyc', displayName: 'Other KYC', aliases: [] },
    { id: 'z', family: 'acme', product: 'kyc_service', tier: 'standard', displayName: 'Acme KYC认证服务', aliases: [] },
  ];
  assert.equal(searchAll(documents, { text: 'Acme KYC服务' }, 1)[0]?.id, 'z');
});
