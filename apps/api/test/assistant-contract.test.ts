import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ASSISTANT_LIMITS, emptyShoppingNeeds, isTurnTerminal, validateAssistantInput,
  validateAssistantReply, validateNeedsPatch, validateSessionSnapshot,
  validateShoppingNeeds, validateTurnSnapshot, validateAssistantAnswerScope,
  type AssistantReply, type TurnSnapshot,
} from '@price-comparison/catalog/assistant-contract';
import { applyNeedsPatch, parseUnderstanding, separateProductAttributes } from '../src/assistant/assistant.schemas.js';

test('quote plans accept explicit product and period filters with current-message evidence', () => {
  for (const [period, days] of [['年卡', 365], ['月卡', 30]] as const) {
    const plan = { intent: 'quote', patch: { product: 'ChatGPT Plus', requiredTags: [{ name: 'duration', value: days }] },
      evidence: [{ field: 'product', quote: 'ChatGPT Plus' }, { field: 'requiredTags', quote: period }],
      question: null, options: [] };
    assert.deepEqual(parseUnderstanding(plan, `ChatGPT Plus${period}什么价格`), plan);
  }
  const followup = { intent: 'quote', patch: { requiredTags: [{ name: 'duration', value: 30 }] },
    evidence: [{ field: 'requiredTags', quote: '月卡' }], question: null, options: [] };
  assert.deepEqual(parseUnderstanding(followup, '月卡呢'), followup);
});

test('quote plans require evidence and reuse only explicitly permitted historical product identity', () => {
  const plan = { intent: 'quote', patch: { product: 'ChatGPT Plus' },
    evidence: [{ field: 'product', quote: 'ChatGPT Plus' }], question: null, options: [] };
  assert.throws(() => parseUnderstanding({ ...plan, evidence: [] }, 'ChatGPT Plus什么价'), /missing evidence/u);
  assert.throws(() => parseUnderstanding(plan, '年卡呢'), /evidence quote/u);
  assert.deepEqual(parseUnderstanding(plan, '年卡呢', { product: ['ChatGPT Plus'] }), plan);
  assert.throws(() => parseUnderstanding({ ...plan, patch: { requiredTags: [{ name: 'duration', value: 365 }] },
    evidence: [{ field: 'requiredTags', quote: '年卡' }] }, '月卡呢', { product: ['年卡'] }), /evidence quote/u);
  assert.throws(() => parseUnderstanding({
    ...plan, patch: { requiredTags: [{ name: 'duration', value: -1 }] },
    evidence: [{ field: 'requiredTags', quote: '年卡' }],
  }, '年卡什么价格'), /Invalid assistant/u);
  assert.throws(() => parseUnderstanding({ ...plan, filters: { product: 'ChatGPT Plus' } }, 'ChatGPT Plus什么价'),
    /fields/u);
});

test('quote keeps answerScope an optional non-authorizing display hint', () => {
  const plan = { intent: 'quote', patch: { requiredTags: [{ name: 'duration', value: 30 }] },
    evidence: [{ field: 'requiredTags', quote: '月卡' }], question: null, options: [] };
  assert.deepEqual(parseUnderstanding(plan, '月卡呢'), plan);
  for (const answerScope of [null, { kind: 'price_overview' }, { kind: 'shop_identity', name: '夏天的风' }]) {
    assert.deepEqual(parseUnderstanding({ ...plan, answerScope }, '月卡呢'), { ...plan, answerScope });
    assert.throws(() => parseUnderstanding({ ...plan, answerScope }, '年卡呢'), /evidence quote/u);
  }
  assert.deepEqual(parseUnderstanding({ ...plan, answerScope: { kind: 'unknown' } }, '月卡呢'), plan);
});

test('adding quote leaves purchase evidence and answer/explain patch restrictions unchanged', () => {
  const plan = { intent: 'quote', patch: { requiredTags: [{ name: 'duration', value: 365 }] },
    evidence: [{ field: 'requiredTags', quote: '年卡' }], question: null, options: [] };
  assert.deepEqual(parseUnderstanding(plan, '年卡什么价'), plan);
  const purchase = { ...plan, intent: 'recommend' };
  assert.deepEqual(parseUnderstanding(purchase, '买年卡'), purchase);
  assert.throws(() => parseUnderstanding(purchase, '买月卡'), /evidence quote/u);
  for (const intent of ['answer', 'explain']) {
    assert.throws(() => parseUnderstanding({ ...plan, intent }, '年卡是什么'), /consultation patch/u);
  }
});

test('answerScope accepts omitted or null scope and preserves exact bounded shop identity text', () => {
  const plan = { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
  assert.deepEqual(parseUnderstanding(plan, '是什么'), plan);
  assert.equal(Object.hasOwn(parseUnderstanding(plan, '是什么'), 'answerScope'), false);
  for (const answerScope of [
    null,
    { kind: 'price_overview' },
    ...['夏天的风', '  AI 小店  ', "O'Brien & Sons", '店'.repeat(ASSISTANT_LIMITS.cardTitleMaxChars)]
      .map(name => ({ kind: 'shop_identity', name })),
  ]) {
    assert.deepEqual(parseUnderstanding({ ...plan, answerScope }, '解释一下'), { ...plan, answerScope });
  }
});

test('strict answerScope validation rejects malformed hints while planning discards them', () => {
  const plan = { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
  for (const answerScope of [
    undefined, false, 42, 'price_overview', [], {}, new Date(),
    { kind: 'unknown' }, { kind: 'PRICE_OVERVIEW' }, { kind: 1 },
    { kind: 'price_overview', name: '夏天的风' }, { kind: 'price_overview', detail: true },
    { kind: 'shop_identity' }, { kind: 'shop_identity', name: '夏天的风', product: 'Plus' },
    { kind: 'shop_identity', name: '夏天的风', requests: [] },
    Object.create({ kind: 'price_overview' }) as object,
    { kind: 'price_overview', [Symbol('extra')]: true },
    Object.defineProperty({ kind: 'price_overview' }, 'extra', { value: true }),
  ]) {
    assert.throws(() => validateAssistantAnswerScope(answerScope), /Invalid assistant/u);
    const parsed = parseUnderstanding({ ...plan, answerScope }, '解释一下');
    assert.deepEqual(parsed, plan);
    assert.equal(Object.hasOwn(parsed, 'answerScope'), false);
  }
});

test('discarding an invalid answerScope does not mutate the original plan or hint', () => {
  const answerScope = Object.freeze({ kind: 'price_overview', name: '不该出现的字段' });
  const plan = Object.freeze({ intent: 'answer', patch: {}, evidence: [], question: null, options: [], answerScope });
  const before = JSON.stringify(plan);
  const parsed = parseUnderstanding(plan, '解释一下');
  assert.equal(Object.hasOwn(parsed, 'answerScope'), false);
  assert.equal(plan.answerScope, answerScope);
  assert.equal(JSON.stringify(plan), before);
});

test('invalid answerScope cannot hide invalid actions, evidence, tools or unknown top-level fields', () => {
  const plan = { intent: 'recommend', patch: {}, evidence: [], question: null, options: [],
    answerScope: { kind: 'unknown' } };
  assert.throws(() => parseUnderstanding({
    ...plan, patch: { preferences: ['lower_price'] }, evidence: [{ field: 'preferences', quote: '不存在的引文' }],
  }, '想买便宜的'), /evidence quote/u);
  assert.throws(() => parseUnderstanding({ ...plan, intent: 'buy' }, '想买便宜的'), /intent/u);
  assert.throws(() => parseUnderstanding({ ...plan, patch: { preferences: ['lower_price'] } }, '想买便宜的'),
    /missing evidence/u);
  assert.throws(() => parseUnderstanding({ ...plan, requests: [{ tool: 'shell' }] }, '想买便宜的'), /requests/u);
  assert.throws(() => parseUnderstanding({ ...plan, extra: true }, '想买便宜的'), /fields/u);
});

test('null answerScope has no effect on intent or needs authorization', () => {
  const plan = { intent: 'recommend', patch: { preferences: ['lower_price'] },
    evidence: [{ field: 'preferences', quote: '便宜' }], question: null, options: [] };
  const parsed = parseUnderstanding({ ...plan, answerScope: null }, '想买便宜的');
  assert.equal(parsed.answerScope?.kind, undefined);
  assert.equal(parsed.answerScope, null);
  const { answerScope: _scope, ...withoutScope } = parsed;
  assert.deepEqual(withoutScope, parseUnderstanding(plan, '想买便宜的'));
  assert.deepEqual(applyNeedsPatch(emptyShoppingNeeds(), parsed.patch),
    { ...emptyShoppingNeeds(), preferences: ['lower_price'] });
  assert.throws(() => parseUnderstanding({ ...plan, answerScope: null }, '你好'), /evidence quote/u);
  assert.throws(() => validateNeedsPatch({ answerScope: null }), /fields/u);
});

test('answerScope shop names use the single-line card-title text boundary without coercion', () => {
  const plan = { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
  const controls = Array.from({ length: 32 }, (_, index) => `店${String.fromCharCode(index)}名`);
  for (const name of [
    undefined, null, false, 42, {}, [], '', '   ', '店'.repeat(ASSISTANT_LIMITS.cardTitleMaxChars + 1),
    ...controls, '店\u007f名',
  ]) {
    const answerScope = { kind: 'shop_identity', name };
    assert.throws(() => validateAssistantAnswerScope(answerScope), /Invalid assistant/u);
    assert.deepEqual(parseUnderstanding({ ...plan, answerScope }, '解释一下'), plan);
  }
});

test('answerScope presentation hints do not impose extra intent, detail or read-tool combinations', () => {
  for (const kind of ['price_overview', 'shop_identity'] as const) {
    const answerScope = kind === 'price_overview' ? { kind } : { kind, name: '不在当前原文中的店名' };
    for (const intent of ['answer', 'explain', 'recommend', 'compare', 'clarify', 'quote']) {
      for (const detail of [false, true]) {
        const plan = { intent, patch: {}, evidence: [], question: intent === 'clarify' ? '想了解哪一种？' : null,
          options: [], detail, answerScope,
          ...(intent === 'clarify' ? {} : { requests: [{ tool: 'knowledge' }] }) };
        assert.deepEqual(parseUnderstanding(plan, '说一下'), plan);
      }
    }
  }
});

test('answerScope does not authorize a needs patch or become persisted shopping needs', () => {
  const answerScope = { kind: 'shop_identity', name: '夏天的风' };
  const plan = { intent: 'recommend', patch: { preferences: ['lower_price'] },
    evidence: [{ field: 'preferences', quote: '便宜' }], question: null, options: [], answerScope };
  const parsed = parseUnderstanding(plan, '想买便宜的');
  assert.deepEqual(parsed, plan);
  assert.deepEqual(applyNeedsPatch(emptyShoppingNeeds(), parsed.patch),
    { ...emptyShoppingNeeds(), preferences: ['lower_price'] });
  assert.throws(() => parseUnderstanding(plan, '夏天的风是什么'), /evidence quote/u);
  assert.throws(() => parseUnderstanding({ ...plan, evidence: [] }, '想买便宜的'), /missing evidence/u);
  assert.throws(() => parseUnderstanding({ ...plan, intent: 'answer' }, '想买便宜的'), /consultation patch/u);
  assert.throws(() => validateNeedsPatch({ answerScope }), /fields/u);
  assert.throws(() => validateShoppingNeeds({ ...emptyShoppingNeeds(), answerScope }), /fields/u);
});

test('answerScope cannot authorize nested tool filters or extend the data-request protocol', () => {
  const plan = { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
    answerScope: { kind: 'price_overview' } };
  for (const requests of [
    [{ tool: 'products', scope: 'catalog', filters: { product: 'Plus' }, evidence: [] }],
    [{ tool: 'products', scope: 'catalog', filters: { answerScope: { kind: 'price_overview' } } }],
    [{ tool: 'knowledge', answerScope: { kind: 'price_overview' } }],
  ]) assert.throws(() => parseUnderstanding({ ...plan, requests }, '说一下'), /Invalid assistant/u);
});

test('explicit identity context supplies product/platform quotes but cannot authorize other requirements or clearing', () => {
  const context = { product: ['gpt plus价格走势'], platform: ['gpt plus价格走势'] };
  const plan = { intent: 'recommend', patch: { product: 'ChatGPT Plus', platform: 'openai', preferences: ['lower_price'] },
    evidence: [{ field: 'product', quote: 'gpt plus' }, { field: 'platform', quote: 'gpt plus' },
      { field: 'preferences', quote: '便宜' }], question: null, options: [] };
  assert.deepEqual(parseUnderstanding(plan, '我喜欢便宜的，买哪种？', context), plan);
  assert.throws(() => parseUnderstanding(plan, '我喜欢便宜的，买哪种？'), /evidence quote/u);
  for (const patch of [{ product: null }, { preferences: ['lower_price'] }, { budget: { amount: '100', currency: 'CNY', basis: 'purchase' } }]) {
    const field = Object.keys(patch)[0]!;
    assert.throws(() => parseUnderstanding({ intent: 'recommend', patch, evidence: [{ field, quote: 'gpt plus' }],
      question: null, options: [] }, '帮我查', context), /evidence quote/u);
  }
  assert.throws(() => parseUnderstanding({ intent: 'answer', patch: {}, evidence: [], question: null, options: [],
    requests: [{ tool: 'history', scope: 'catalog', filters: { product: 'ChatGPT Plus' },
      evidence: [{ field: 'product', quote: 'gpt plus' }] }] }, '帮我查', context), /evidence quote/u);
});

test('consultation plans accept only bounded read requests and never update shopping needs', () => {
  const plan = { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
    requests: [{ tool: 'knowledge' }, { tool: 'statistics', scope: 'catalog', groupBy: 'membership',
      filters: { membershipKinds: ['account', 'short_term'] }, evidence: [{ field: 'membershipKinds', quote: '这两类' }] }] };
  assert.deepEqual(parseUnderstanding(plan, '解释区别并统计这两类数量'), plan);
  for (const requests of [
    [{ tool: 'sql', query: 'select * from users' }],
    [{ tool: 'statistics', scope: 'admin' }],
    [{ tool: 'statistics', scope: 'catalog', filters: { sql: 'x' } }],
    [{ tool: 'statistics', scope: 'catalog', currency: 'usd' }],
    [{ tool: 'history', scope: 'current', groupBy: 'membership' }],
    [{ tool: 'statistics', scope: 'catalog', groupBy: ['total'] }],
    [{ tool: 'statistics', scope: 'current', filters: { budget: null } }],
    [{ tool: 'statistics', scope: 'catalog', currency: 'USD', currencyQuote: '美元' }],
    [{ tool: 'statistics', scope: 'catalog', filters: { platform: 'openai' }, evidence: [{ field: 'platform', quote: '不存在原文' }] }],
    Array.from({ length: 5 }, () => ({ tool: 'knowledge' })),
  ]) assert.throws(() => parseUnderstanding({ ...plan, requests }, '问题'));
  assert.throws(() => parseUnderstanding({ ...plan, patch: { membershipKinds: ['account'] },
    evidence: [{ field: 'membershipKinds', quote: '成品号' }] }, '成品号是什么'));
});

test('product discovery uses the same original-text evidence boundary and rejects grouping or invented filters', () => {
  const plan = { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
    requests: [{ tool: 'products', scope: 'catalog', filters: { product: 'Plus' },
      evidence: [{ field: 'product', quote: 'Plus' }] }] };
  assert.deepEqual(parseUnderstanding(plan, '有哪些Plus套餐'), plan);
  assert.throws(() => parseUnderstanding(plan, '有哪些套餐'));
  assert.throws(() => parseUnderstanding({ ...plan, requests: [{ ...plan.requests[0], groupBy: 'platform' }] }, 'Plus'));
});

test('temporary query filters keep current-turn evidence without writing a needs patch', () => {
  const plan = { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
    requests: [{ tool: 'statistics', scope: 'current', filters: { budget: null },
      evidence: [{ field: 'budget', quote: '本次取消预算' }], currency: 'USD', currencyQuote: '美元' }] };
  assert.deepEqual(parseUnderstanding(plan, '本次取消预算，查美元报价'), plan);
});

test('answer sources survive validation and reject external or unsafe paths', () => {
  const sources = [{ title: '选购指南', path: '/guide' }, { title: '商品详情', path: '/products/42' }];
  assert.deepEqual(validateAssistantReply({ ...reply(), sources }).sources, sources);
  for (const path of ['https://evil.invalid', '//evil.invalid', '/admin', '/products/0', '/guide?redirect=evil']) {
    assert.throws(() => validateAssistantReply({ ...reply(), sources: [{ title: '来源', path }] }));
  }
});

test('short answer messages are bounded and match the backwards-compatible text exactly', () => {
  const messages = ['先说明分类。', '再看适用条件。', '需要时继续选购。'];
  const details = [{ title: '完整依据', text: '较长的查询口径与原始说明。' }];
  const value = { ...reply(), text: messages.join('\n\n'), messages, details };
  assert.deepEqual(validateAssistantReply(value), value);
  for (const changed of [
    { messages: [] }, { messages: [...messages, '额外回复。'] }, { messages: ['字'.repeat(201)] },
    { text: '不匹配的正文' }, { details: [{ title: '依据', text: '' }] },
  ]) assert.throws(() => validateAssistantReply({ ...value, ...changed }));
  assert.doesNotThrow(() => validateAssistantReply(reply()));
});

test('reply details preserve legacy entries and include optional summary and path only when supplied', () => {
  const details = [
    { title: 'Legacy', text: 'Full artifact' },
    { title: 'Summary', text: 'Full artifact', summary: 'Short fact' },
    { title: 'Path', text: 'Full artifact', path: '/guide' },
    { title: 'Both', text: 'Full artifact', summary: 'Short fact', path: '/products/42' },
  ];
  assert.deepEqual(validateAssistantReply({ ...reply(), details }).details, details);
  assert.equal(Object.hasOwn(validateAssistantReply(reply()), 'details'), false);
});

test('detail critical flags preserve true and false without adding flags to legacy artifacts', () => {
  const detail = { title: 'Evidence', text: 'Full artifact', summary: 'Short fact', path: '/' };
  const details = [detail, { ...detail, critical: true }, { ...detail, critical: false }];
  assert.deepEqual(validateAssistantReply({ ...reply(), details }).details, details);
  assert.equal(Object.hasOwn(validateAssistantReply({ ...reply(), details: [detail] }).details![0]!, 'critical'), false);
});

test('detail critical flags reject every non-boolean value without coercion', () => {
  for (const critical of [undefined, null, 0, 1, '', 'true', 'false', [], {}]) {
    assert.throws(() => validateAssistantReply({ ...reply(), details: [
      { title: 'Evidence', text: 'Full artifact', critical },
    ] }), /detail critical/);
  }
});

test('detail groups preserve local ASCII identifiers without adding groups to legacy artifacts', () => {
  const detail = { title: 'Evidence', text: 'Full artifact', summary: 'Short fact', path: '/', critical: false };
  const details = [detail, ...['q1', 'm1', 'a', 'q1_part-2', 'a'.repeat(64)].map(group => ({ ...detail, group }))];
  assert.deepEqual(validateAssistantReply({ ...reply(), details }).details, details);
  assert.equal(Object.hasOwn(validateAssistantReply({ ...reply(), details: [detail] }).details![0]!, 'group'), false);
});

test('detail groups reject invalid identifiers and non-string values without coercion', () => {
  for (const group of ['', ' ', 'a'.repeat(65), 'Q1', '1q', '_q', '-q', 'q 1', 'q/1', 'q.1',
    'q1\n', 'q1\r', 'q\t1', 'q\u00001', 'q\u007f1', '\uff511', '\u4e2d', null, undefined, 1, true, ['q1'], {}]) {
    assert.throws(() => validateAssistantReply({ ...reply(), details: [
      { title: 'Evidence', text: 'Full artifact', group },
    ] }), /detail group/);
  }
});

test('detail summaries follow the detail text safety and 4000-character boundary', () => {
  const detail = { title: 'Evidence', text: 'Full artifact' };
  for (const summary of ['Short fact', 'Line one\nLine two\r\n\tIndented', 'x'.repeat(4000)]) {
    assert.equal(validateAssistantReply({ ...reply(), details: [{ ...detail, summary }] }).details?.[0]?.summary, summary);
  }
  for (const summary of ['', ' \t\r\n', 'x'.repeat(4001), 'bad\u0000text', 'bad\u000btext',
    'bad\u001ftext', 'bad\u007ftext', null, undefined, false, 42, {}, []]) {
    assert.throws(() => validateAssistantReply({ ...reply(), details: [{ ...detail, summary }] }), /detail summary/);
  }
});

test('detail paths reuse the source path boundary including the product ID length', () => {
  const detail = { title: 'Evidence', text: 'Full artifact' };
  for (const path of ['/', '/guide', '/products/1', '/products/42', '/products/9999999999999999999']) {
    assert.equal(validateAssistantReply({ ...reply(), details: [{ ...detail, path }] }).details?.[0]?.path, path);
    assert.equal(validateAssistantReply({ ...reply(), sources: [{ title: detail.title, path }] }).sources?.[0]?.path, path);
  }
  for (const path of ['', ' ', 'https://evil.invalid', 'https://user:secret@evil.invalid',
    '//user:secret@evil.invalid', '/admin', '/products/0', '/products/01', '/products/-1',
    '/products/1.5', '/products/10000000000000000000', '/products/1/', '/guide/',
    '/guide?token=secret', '/products/1#fragment', '/products/1?redirect=evil',
    '/guide/../admin', '/%67uide', '\\guide', '/guide\n', null, undefined, 42, {}]) {
    assert.throws(() => validateAssistantReply({ ...reply(), details: [{ ...detail, path }] }), /source path/);
    assert.throws(() => validateAssistantReply({ ...reply(), sources: [{ title: detail.title, path }] }), /source path/);
  }
});

test('detail metadata never replaces required title and text or permits extra fields', () => {
  const detail = { title: 'Evidence', text: 'Full artifact', summary: 'Short fact', path: '/guide', group: 'q1' };
  for (const changed of [
    { ...detail, title: undefined }, { ...detail, text: undefined },
    { ...detail, title: '' }, { ...detail, text: '' },
    { text: detail.text, summary: detail.summary, path: detail.path },
    { title: detail.title, summary: detail.summary, path: detail.path },
    { ...detail, url: 'https://evil.invalid' }, { ...detail, token: 'secret' },
  ]) assert.throws(() => validateAssistantReply({ ...reply(), details: [changed] }));
});

test('detail byte budget includes all optional metadata at the exact serialized limit', () => {
  const details: NonNullable<AssistantReply['details']> = Array.from({ length: 8 },
    () => ({ title: 'Evidence', text: 'x'.repeat(4000) }));
  details.push({ title: 'Tail', text: '' });
  details[8]!.text = 'x'.repeat(ASSISTANT_LIMITS.evidenceMaxBytes - Buffer.byteLength(JSON.stringify(details)));
  assert.equal(Buffer.byteLength(JSON.stringify(details)), ASSISTANT_LIMITS.evidenceMaxBytes);
  assert.deepEqual(validateAssistantReply({ ...reply(), details }).details, details);
  for (const extra of [{ summary: 's' }, { path: '/' }, { critical: true }, { critical: false }, { group: 'q1' },
    { text: `${details[8]!.text}x` }]) {
    const oversized = [...details.slice(0, 8), { ...details[8], ...extra }];
    assert.throws(() => validateAssistantReply({ ...reply(), details: oversized }), /details size/);
  }
});

test('large summaries cannot bypass the byte budget through UTF-8 or JSON escaping', () => {
  for (const summary of ['\u4e2d'.repeat(4000), '\t'.repeat(3999) + 'x']) {
    const detail = { title: 'Evidence', text: 'Full artifact', summary };
    assert.deepEqual(validateAssistantReply({ ...reply(), details: [detail] }).details, [detail]);
    assert.throws(() => validateAssistantReply({ ...reply(), details: Array(5).fill(detail) }), /details size/);
  }
});

test('rental needs, understanding and quote snapshots accept the fourth kind', () => {
  const membershipKinds = ['account', 'top_up', 'rental', 'short_term'];
  assert.deepEqual(validateNeedsPatch({ membershipKinds }), { membershipKinds });
  const understanding = parseUnderstanding({ intent: 'recommend', patch: { membershipKinds: ['rental'] },
    evidence: [{ field: 'membershipKinds', quote: '租号' }], question: null, options: [] }, '只看租号');
  assert.deepEqual(understanding.patch.membershipKinds, ['rental']);
  const offer = { name: 'Rental', shop: 'Shop', spec: '', productUrl: '', tags: [], membershipKind: 'rental' };
  assert.equal(validateAssistantReply({ ...reply(), cards: [{ ...card, offer }] }).cards[0]?.offer?.membershipKind, 'rental');
  for (const kinds of [['rental', 'rental'], [...membershipKinds, 'rental'], ['unknown']]) {
    assert.throws(() => validateNeedsPatch({ membershipKinds: kinds }));
  }
});

test('unclassified is allowed in assistant queries but never as an approved quote kind', () => {
  assert.deepEqual(validateNeedsPatch({ membershipKinds: ['unclassified', 'account'] }),
    { membershipKinds: ['unclassified', 'account'] });
  const understanding = parseUnderstanding({ intent: 'recommend', patch: { membershipKinds: ['unclassified'] },
    evidence: [{ field: 'membershipKinds', quote: '未分类' }], question: null, options: [] }, '只看未分类');
  assert.deepEqual(understanding.patch.membershipKinds, ['unclassified']);
  const offer = { name: 'Pending', shop: 'Shop', spec: '', productUrl: '', tags: [], membershipKind: null };
  assert.equal(validateAssistantReply({ ...reply(), cards: [{ ...card, offer }] }).cards[0]?.offer?.membershipKind, null);
  assert.throws(() => validateAssistantReply({ ...reply(), cards: [{ ...card, offer: { ...offer, membershipKind: 'unclassified' } }] }));
});

test('optional membership preferences validate without rewriting old stored needs', () => {
  const old = emptyShoppingNeeds();
  assert.deepEqual(validateShoppingNeeds(old), old);
  assert.deepEqual(validateNeedsPatch({ membershipKinds: ['short_term'], newcomer: false }),
    { membershipKinds: ['short_term'], newcomer: false });
  assert.deepEqual(applyNeedsPatch(old, { membershipKinds: null, newcomer: true }),
    { ...old, membershipKinds: null, newcomer: true });
  for (const patch of [{ membershipKinds: [] }, { membershipKinds: ['all'] }, { membershipKinds: ['account', 'account'] },
    { membershipKinds: 'account' }, { membershipKinds: undefined }, { newcomer: null }, { newcomer: 'false' }]) {
    assert.throws(() => validateNeedsPatch(patch));
  }
});

test('assistant quote snapshots preserve validated membership kinds while accepting old snapshots', () => {
  const offer = { name: 'Quote', shop: 'Shop', spec: '', productUrl: '', tags: [], membershipKind: 'top_up' };
  const result = validateAssistantReply({ ...reply(), cards: [{ ...card, offer }] });
  assert.equal(result.cards[0]?.offer?.membershipKind, 'top_up');
  assert.throws(() => validateAssistantReply({ ...reply(), cards: [{ ...card, offer: { ...offer, membershipKind: 'all' } }] }));
});

test('product attribute separation uses numeric days and preserves membership words literally', () => {
  const needs = { ...emptyShoppingNeeds(), product: 'ChatGPT Plus 1个月',
    requiredTags: [{ name: 'duration', value: 30 }], budget: { amount: '80', currency: 'CNY', basis: 'purchase' as const } };
  const before = structuredClone(needs);
  const result = separateProductAttributes(needs);
  assert.ok(result);
  assert.equal(result.product, 'chatgpt plus');
  assert.deepEqual(result.requiredTags, needs.requiredTags);
  assert.deepEqual(result.budget, needs.budget);
  assert.deepEqual(needs, before);
  assert.equal(separateProductAttributes({ ...emptyShoppingNeeds(), product: '1个月' }), null);
  assert.equal(separateProductAttributes({ ...needs, requiredTags: [{ name: 'duration', value: 365 }] }), null);
  for (const product of [undefined, 'ChatGPT Plus', 'ChatGPT Plus 代充', 'ChatGPT 商业版', 'ChatGPT Pro 5x']) {
    const plain = { ...emptyShoppingNeeds(), ...(product ? { product } : {}) };
    assert.deepEqual(separateProductAttributes(plain), plain);
  }
});

const sessionId = '12345678-1234-4234-8234-123456789abc';
const clientMessageId = '22345678-1234-4234-8234-123456789abc';
const budget = { amount: '80.00', currency: 'CNY', basis: 'purchase' as const };
const card = {
  standardProductId: '1', productId: '2', shopId: '3', title: 'Example plan',
  price: '50.00', currency: 'CNY', capturedAt: '2026-10-31T01:00:00Z',
  priceExpiresAt: '2026-10-31T02:00:00Z', detailPath: '/products/1',
  reasons: ['Fits the documented purpose'], caveats: ['Check the current quote'],
  evidenceIds: ['capability-1'],
};
const reply = (): AssistantReply => ({
  kind: 'recommendation', text: 'A documented candidate', options: [],
  needs: emptyShoppingNeeds(), cards: [structuredClone(card)],
});
const turn = (): TurnSnapshot => ({
  id: '1', sessionId, clientMessageId, inputText: 'Help me choose',
  expectedRevision: 0, eventVersion: 1, status: 'queued', phase: 'queued',
  reply: null, errorCode: null,
});
const understanding = (patch: unknown = {}, evidence: unknown = []) => ({
  intent: 'recommend', patch, evidence, question: null, options: [],
});

test('reference quote expiry is optional metadata and does not restrict the capture time', () => {
  for (const priceExpiresAt of [null, '2020-01-01T00:00:00Z', card.capturedAt]) {
    assert.equal(validateAssistantReply({ ...reply(), cards: [{ ...card, priceExpiresAt }] })
      .cards[0]?.priceExpiresAt, priceExpiresAt);
  }
  assert.throws(() => validateAssistantReply({ ...reply(), cards: [{ ...card, priceExpiresAt: 'invalid' }] }));
});

test('product choice persists across follow-ups and quote details reject unsafe or malformed data', () => {
  const selected = applyNeedsPatch(emptyShoppingNeeds(), { product: 'ChatGPT Plus' });
  assert.equal(applyNeedsPatch(selected, { preferences: ['lower_price'] }).product, 'ChatGPT Plus');
  const offer = { name: 'Plus 一个月代充', shop: '示例店铺', spec: '一个月',
    productUrl: 'https://shop.invalid/item/2', tags: [{ name: 'duration', value: 30 }] };
  const detailed = { ...reply(), cards: [{ ...card, offer }] };
  assert.deepEqual(validateAssistantReply(detailed).cards[0]?.offer, offer);
  for (const patch of [{ productUrl: 'javascript:alert(1)' }, { productUrl: '//evil.invalid' },
    { tags: [{ name: 'delivery', value: 1 }] }, { name: 'x'.repeat(241) }]) {
    assert.throws(() => validateAssistantReply({ ...detailed, cards: [{ ...card, offer: { ...offer, ...patch } }] }));
  }
  assert.deepEqual(validateAssistantReply(reply()).cards[0], card, 'old stored replies remain readable');
});

test('empty needs have no implicit hard requirements and no shared mutable arrays', () => {
  const first = emptyShoppingNeeds();
  assert.deepEqual({ ...first }, {
    purpose: null, platform: null, budget: null, requiredTags: [],
    preferences: [],
  });
  first.requiredTags.push({ name: 'sms_verification', value: 'verified' });
  first.preferences.push('lower_price');
  assert.deepEqual(emptyShoppingNeeds().requiredTags, []);
  assert.deepEqual(emptyShoppingNeeds().preferences, []);
});

test('patch preserves omitted fields, replaces arrays, clears scalars, and never mutates input', () => {
  const current = {
    ...emptyShoppingNeeds(), purpose: 'Read papers', budget,
    requiredTags: [{ name: 'sms_verification', value: 'verified' }],
    preferences: ['simple_setup' as const],
  };
  const saved = structuredClone(current);
  const next = applyNeedsPatch(current, { purpose: null, requiredTags: [], preferences: ['lower_price'] });
  assert.deepEqual(next, { ...saved, purpose: null, requiredTags: [], preferences: ['lower_price'] });
  assert.deepEqual(current, saved);
  assert.deepEqual(applyNeedsPatch(current, { budget: null }).budget, null);
  next.budget!.amount = '1';
  assert.equal(current.budget.amount, '80.00', 'returned state must not alias confirmed needs');
});

test('a price preference preserves an existing hard budget', () => {
  const result = applyNeedsPatch({ ...emptyShoppingNeeds(), budget }, { preferences: ['lower_price'] });
  assert.deepEqual(result.budget, budget);
  assert.deepEqual(result.preferences, ['lower_price']);
});

test('strict needs and patches reject unknown fields, undefined, wrong shapes and non-finite integers', () => {
  for (const value of [null, [], 'needs', {}, { ...emptyShoppingNeeds(), extra: true },
    { ...emptyShoppingNeeds(), purpose: undefined }, { ...emptyShoppingNeeds(), preferences: null },
    { ...emptyShoppingNeeds(), warrantyDaysMin: Infinity },
    { ...emptyShoppingNeeds(), warrantyDaysMin: -1 }, { ...emptyShoppingNeeds(), warrantyDaysMin: 1.5 },
    { ...emptyShoppingNeeds(), preferences: ['lower_price', 'lower_price'] },
    { ...emptyShoppingNeeds(), preferences: ['newcomer'] }]) {
    assert.throws(() => validateShoppingNeeds(value), JSON.stringify(value));
  }
  for (const patch of [{ newcomer: 'true' }, { purpose: undefined }, { requiredTags: null },
    { budget: { ...budget, raw: 'secret' } }, JSON.parse('{"__proto__":{}}')]) {
    assert.throws(() => validateNeedsPatch(patch));
    assert.throws(() => applyNeedsPatch(emptyShoppingNeeds(), patch as never));
  }
  assert.deepEqual(validateNeedsPatch({}), {});
  assert.deepEqual(validateShoppingNeeds(emptyShoppingNeeds()), emptyShoppingNeeds());
});

test('budget amounts retain exact decimal strings and reject malformed or unbounded money', () => {
  for (const amount of ['0', '0.00', '50', '50.1', '50.12']) {
    assert.equal(validateNeedsPatch({ budget: { ...budget, amount } }).budget?.amount, amount);
  }
  for (const amount of ['-1', '+1', '.5', '1.', '1.001', '1e3', 'NaN', 'Infinity', ' 1', '1,000', '9'.repeat(100), 12]) {
    assert.throws(() => validateNeedsPatch({ budget: { ...budget, amount } }));
    assert.throws(() => validateAssistantReply({ ...reply(), cards: [{ ...card, price: amount }] }));
  }
  for (const patch of [{ currency: 'cny' }, { currency: 'CN' }, { currency: 'CNY\n' }, { basis: 'year' }]) {
    assert.throws(() => validateNeedsPatch({ budget: { ...budget, ...patch } }));
  }
});

test('required tags use the canonical policy and reject duplicate or mutually exclusive same-name values', () => {
  assert.deepEqual(validateNeedsPatch({ requiredTags: [{ name: 'sms_verification', value: 'verified' }] }),
    { requiredTags: [{ name: 'sms_verification', value: 'verified' }] });
  for (const requiredTags of [
    [{ name: 'access', value: 'exclusive' }], [{ name: '访问方式', value: '独享' }],
    [{ name: 'made_up', value: 'yes' }], [{ name: 'sms_verification', value: 'verified', count: 1 }],
    [{ name: 'sms_verification', value: 'verified' }, { name: 'sms_verification', value: 'unverified' }],
    [{ name: 'sms_verification', value: 'verified' }, { name: 'sms_verification', value: 'verified' }],
  ]) assert.throws(() => validateNeedsPatch({ requiredTags }));
  // Multiple values explicitly supported by the existing policy remain valid.
  assert.equal(validateNeedsPatch({ requiredTags: [
    { name: 'region', value: 'us' }, { name: 'region', value: 'jp' },
  ] }).requiredTags?.length, 2);
});

test('required tags and offer snapshots use the same typed canonical validation', () => {
  for (const value of [0.5, 30, 90, 365, { kind: 'range', min: 30, max: 60 },
    { kind: 'min', days: 30 }, { kind: 'max', days: 30 }, { kind: 'approx', days: 30 }, { kind: 'permanent' }]) {
    const tags = [{ name: 'duration', value }];
    assert.deepEqual(validateNeedsPatch({ requiredTags: tags }).requiredTags, tags);
    const offer = { name: 'Quote', shop: 'Shop', spec: '', productUrl: '', tags };
    assert.deepEqual(validateAssistantReply({ ...reply(), cards: [{ ...card, offer }] }).cards[0]?.offer?.tags, tags);
  }
  for (const tag of [
    { name: 'duration', value: '30' }, { name: 'duration', value: '1 month' },
    { name: 'duration', value: 0 }, { name: 'duration', value: -1 }, { name: 'duration', value: Infinity },
    { name: 'duration', value: { kind: 'range', min: 60, max: 30 } },
    { name: 'duration', value: { kind: 'min', days: 30, unit: 'day' } },
    { name: 'warranty_terms', value: '' }, { name: 'warranty_terms', value: 'x'.repeat(251) }, { name: 'warranty_days', value: '30' },
    { name: 'warranty_terms', value: '保订阅30天，封号不保' },
    { name: 'subscription_warranty', value: '首登' }, { name: 'usage_warranty', value: '首登保障' },
    { name: 'subscription_warranty', value: '质保 0 天' }, { name: 'usage_warranty', value: '质保 1e309 天' },
    { name: 'subscription_override', value: '有' }, { name: 'delivery', value: 'account' },
    { name: 'bulk_purchase', value: 'unknown' },
  ]) {
    assert.throws(() => validateNeedsPatch({ requiredTags: [tag] }));
    const offer = { name: 'Quote', shop: 'Shop', spec: '', productUrl: '', tags: [tag] };
    assert.throws(() => validateAssistantReply({ ...reply(), cards: [{ ...card, offer }] }));
  }
  for (const name of ['subscription_warranty', 'usage_warranty']) {
    for (const value of ['质保 2.5 小时', '质保 12 天', '质保（期限未注明）', ...(name === 'usage_warranty' ? ['首登'] : [])]) {
      const tags = [{ name, value }];
      assert.deepEqual(validateNeedsPatch({ requiredTags: tags }).requiredTags, tags);
      const offer = { name: 'Quote', shop: 'Shop', spec: '', productUrl: '', tags };
      assert.deepEqual(validateAssistantReply({ ...reply(), cards: [{ ...card, offer }] }).cards[0]?.offer?.tags, tags);
    }
    assert.throws(() => validateNeedsPatch({ requiredTags: [
      { name, value: '质保 2 天' }, { name, value: '质保 12 天' },
    ] }), /conflicting tags/u);
    for (const value of ['到手一小时内无法使用可联系处理', 'covered', '无质保']) {
      const tags = [{ name, value }];
      assert.throws(() => validateNeedsPatch({ requiredTags: tags }));
      const offer = { name: 'Quote', shop: 'Shop', spec: '', productUrl: '', tags };
      assert.throws(() => validateAssistantReply({ ...reply(), cards: [{ ...card, offer }] }));
    }
  }
  const original = { ...emptyShoppingNeeds(), requiredTags: [{ name: 'duration', value: { kind: 'min' as const, days: 30 } }] };
  const patched = applyNeedsPatch(original, {});
  (patched.requiredTags[0]!.value as { days: number }).days = 60;
  assert.equal(original.requiredTags[0]!.value.days, 30);
  assert.throws(() => validateNeedsPatch({ warrantyDaysMin: null }));
  assert.throws(() => validateNeedsPatch({ preferences: ['longer_warranty'] }));
});

test('each changed field requires a nonempty verbatim quote from the current message', () => {
  const valid = understanding({ purpose: 'Read papers' }, [{ field: 'purpose', quote: 'Read papers' }]);
  assert.deepEqual(parseUnderstanding(valid, 'Please help me Read papers'), valid);
  for (const evidence of [[], [{ field: 'purpose', quote: 'read papers' }],
    [{ field: 'purpose', quote: '' }], [{ field: 'purpose', quote: ' ' }],
    [{ field: 'platform', quote: 'Read papers' }], [{ field: 'unknown', quote: 'Read papers' }],
    [{ field: 'purpose', quote: 'Read papers', source: 'model' }]]) {
    assert.throws(() => parseUnderstanding(understanding({ purpose: 'Read papers' }, evidence), 'Read papers'));
  }
  assert.throws(() => parseUnderstanding(understanding({ purpose: null }), 'Clear purpose'));
  assert.throws(() => parseUnderstanding(understanding({ requiredTags: [] }), 'Shared is fine'));
});

test('understanding rejects unknown keys and malformed question/options combinations', () => {
  for (const value of [{ ...understanding(), raw: 'provider' }, { ...understanding(), intent: 'buy' },
    { ...understanding(), question: undefined }, { ...understanding(), options: ['A'] },
    { ...understanding(), intent: 'clarify' },
    { ...understanding(), intent: 'clarify', question: 'Which?', options: ['A', 'A'] },
    { ...understanding(), intent: 'clarify', question: 'Which?', options: Array(5).fill('A') }]) {
    assert.throws(() => parseUnderstanding(value, 'Help'));
  }
  const valid = { ...understanding(), intent: 'clarify', question: 'Which budget basis?', options: ['Monthly', 'This purchase'] };
  assert.deepEqual(parseUnderstanding(valid, 'Help'), valid);
});

test('clarification validates text shape and links without judging natural-language claims', () => {
  const valid = { ...understanding(), intent: 'clarify', question: '预算口径会影响结果。是每月预算吗？', options: ['每月预算', '本次付款'] };
  assert.deepEqual(parseUnderstanding(valid, 'Help'), valid);
  for (const unsafe of [
    '看 https://example.test',
    '看 www.example.test', '[详情](/products/42)', '[详情](//example.test)', '<a href="/products/42">详情</a>',
  ]) {
    assert.throws(() => parseUnderstanding({ ...valid, question: unsafe }, 'Help'), unsafe);
    assert.throws(() => parseUnderstanding({ ...valid, options: [unsafe] }, 'Help'), unsafe);
    assert.throws(() => validateAssistantReply({ kind: 'question', text: unsafe,
      options: [], needs: emptyShoppingNeeds(), cards: [] }), unsafe);
  }
  for (const question of ['每月预算吗？还是本次付款？', '商家说“永不封号”可信吗？', '不能保证绝对安全，你想比较哪些条件？']) {
    assert.equal(parseUnderstanding({ ...valid, question }, 'Help').question, question);
    assert.equal(validateAssistantReply({ kind: 'question', text: question, options: [],
      needs: emptyShoppingNeeds(), cards: [] }).text, question);
  }
});

test('ambiguous price and warranty preferences cannot silently become hard requirements', () => {
  const cases = [
    ['便宜一点就行', { budget }, 'budget'],
    ['尽量50元以内', { budget: { ...budget, amount: '50' } }, 'budget'],
    ['质保尽量长一点', { warrantyDaysMin: 30 }, 'warrantyDaysMin'],
    ['最好已接码', { requiredTags: [{ name: 'sms_verification', value: 'verified' }] }, 'requiredTags'],
    ['我是新手', { warrantyDaysMin: 30 }, 'warrantyDaysMin'],
    ['我是新手', { membershipKinds: ['account', 'top_up'] }, 'membershipKinds'],
    ['便宜一点', { newcomer: false }, 'newcomer'],
    ['不要关闭新手模式', { newcomer: false }, 'newcomer'],
  ] as const;
  for (const [text, patch, field] of cases) {
    assert.throws(() => parseUnderstanding(understanding(patch, [{ field, quote: text }]), text));
  }
  const preference = understanding({ preferences: ['lower_price'] }, [{ field: 'preferences', quote: '便宜一点' }]);
  assert.deepEqual(parseUnderstanding(preference, '便宜一点'), preference);
  for (const text of ['最多50元人民币，本次付款', '不要未接码，必须已接码']) {
    const patch = text.includes('50') ? { budget: { ...budget, amount: '50' } }
      : { requiredTags: [{ name: 'sms_verification', value: 'verified' }] };
    const field = text.includes('50') ? 'budget' : 'requiredTags';
    assert.deepEqual(parseUnderstanding(understanding(patch, [{ field, quote: text }]), text).patch, patch);
  }
  assert.deepEqual(parseUnderstanding(understanding({ requiredTags: [] },
    [{ field: 'requiredTags', quote: '共享也行' }]), '共享也行').patch, { requiredTags: [] });
});

test('soft preferences cannot be used as evidence for removing confirmed hard requirements', () => {
  for (const [patch, field] of [
    [{ budget: null }, 'budget'],
    [{ warrantyDaysMin: null }, 'warrantyDaysMin'],
    [{ requiredTags: [] }, 'requiredTags'],
  ] as const) {
    assert.throws(() => parseUnderstanding(understanding(patch,
      [{ field, quote: '便宜一点' }]), '便宜一点'));
  }
  assert.equal(parseUnderstanding(understanding({ budget: null },
    [{ field: 'budget', quote: '取消预算限制' }]), '取消预算限制').patch.budget, null);
});

test('literal evidence may express amounts in Chinese without an invented numeric-text parser', () => {
  const text = '本次最多五十元人民币';
  const value = understanding({ budget: { amount: '50', currency: 'CNY', basis: 'purchase' } },
    [{ field: 'budget', quote: text }]);
  assert.deepEqual(parseUnderstanding(value, text), value);
});

test('message and nested payload bounds reject excessive data without truncation', () => {
  assert.equal(validateAssistantInput('x'.repeat(2000)).length, 2000);
  for (const text of ['', ' \n ', 'x'.repeat(2001), 'x\u0000', 12]) {
    assert.throws(() => validateAssistantInput(text));
  }
  for (const value of [{ ...reply(), text: 'x'.repeat(ASSISTANT_LIMITS.replyMaxChars + 1) },
    { ...reply(), cards: Array(4).fill(card) }, { ...reply(), options: Array(5).fill('A') },
    { ...reply(), options: ['x'.repeat(10000)] },
    { ...reply(), cards: [{ ...card, reasons: ['x'.repeat(10000)] }] },
    { ...reply(), cards: [{ ...card, evidenceIds: Array(100).fill('e') }] }]) {
    assert.throws(() => validateAssistantReply(value));
  }
  assert.throws(() => validateNeedsPatch({ purpose: 'x'.repeat(2001) }));
  assert.throws(() => parseUnderstanding({ ...understanding(), raw: 'x'.repeat(ASSISTANT_LIMITS.outputMaxBytes) }, 'Help'));
});

test('reply validates complete cards and rejects extra fields and unsafe or mismatched detail links', () => {
  assert.deepEqual(validateAssistantReply(reply()), reply());
  for (const detailPath of ['https://evil.test/products/1', '//evil.test/products/1',
    'javascript:alert(1)', '/products/1?redirect=evil', '/products/1#x', '/products/../1',
    '/products/%31', '/products/2', '/products/3', '/products/1\n', '/products\\1']) {
    assert.throws(() => validateAssistantReply({ ...reply(), cards: [{ ...card, detailPath }] }));
  }
  for (const patch of [{ productId: 2 }, { shopId: '-1' }, { standardProductId: '0' },
    { capturedAt: '2026-02-30T01:00:00Z' }, { priceExpiresAt: 'yesterday' },
    { inventoryExpiresAt: '2026-10-31T02:00:00Z' }, { evidenceIds: [] }, { reasons: [] }]) {
    assert.throws(() => validateAssistantReply({ ...reply(), cards: [{ ...card, ...patch }] }));
  }
  for (const value of [{ ...reply(), raw: 'secret' }, { ...reply(), text: '' },
    { ...reply(), kind: 'unknown' }, { ...reply(), kind: 'question' },
    { ...reply(), cards: [card, card] }, { ...reply(), needs: { ...emptyShoppingNeeds(), newcomer: 'true' } }]) {
    assert.throws(() => validateAssistantReply(value));
  }
});

test('detail routes use the standard product ID rather than the source product ID', () => {
  const standardCard = { ...card, standardProductId: '42', productId: '9', detailPath: '/products/42' };
  assert.equal(validateAssistantReply({ ...reply(), cards: [standardCard] }).cards[0].detailPath, '/products/42');
  assert.throws(() => validateAssistantReply({
    ...reply(), cards: [{ ...standardCard, detailPath: '/products/9' }],
  }));
});

test('turn snapshots enforce identifiers, revisions and terminal reply/error consistency', () => {
  assert.deepEqual(validateTurnSnapshot(turn()), turn());
  const succeeded = { ...turn(), status: 'succeeded', phase: 'succeeded', reply: reply() };
  assert.deepEqual(validateTurnSnapshot(succeeded), succeeded);
  const failed = { ...turn(), status: 'failed', phase: 'failed', errorCode: 'invalid_response' };
  assert.deepEqual(validateTurnSnapshot(failed), failed);
  assert.equal(isTurnTerminal('succeeded'), true);
  assert.equal(isTurnTerminal('failed'), true);
  assert.equal(isTurnTerminal('cancelled'), true);
  assert.equal(isTurnTerminal('queued'), false);
  assert.equal(isTurnTerminal('running'), false);
  for (const patch of [{ id: '01' }, { id: '9223372036854775808' }, { sessionId: 'session' },
    { clientMessageId: 'message' }, { expectedRevision: -1 }, { expectedRevision: 0.5 },
    { eventVersion: Number.MAX_SAFE_INTEGER + 1 }, { status: 'done' }, { phase: 'unknown' },
    { status: 'running', phase: 'queued' }, { reply: reply() },
    { status: 'succeeded', phase: 'succeeded' }, { status: 'failed', phase: 'failed' },
    { errorCode: 'https://provider.test/secret' }, { raw: 'secret' }]) {
    assert.throws(() => validateTurnSnapshot({ ...turn(), ...patch }));
  }
  assert.throws(() => validateTurnSnapshot({ ...succeeded, errorCode: 'provider_error' }));
  assert.throws(() => validateTurnSnapshot({ ...failed, reply: reply() }));
});

test('terminal snapshots may retain the last processing phase used by storage', () => {
  for (const phase of ['understanding', 'searching', 'explaining']) {
    assert.equal(validateTurnSnapshot({ ...turn(), status: 'succeeded', phase, reply: reply() }).phase, phase);
    assert.equal(validateTurnSnapshot({ ...turn(), status: 'failed', phase, errorCode: 'invalid_response' }).phase, phase);
  }
  assert.equal(validateTurnSnapshot({ ...turn(), status: 'cancelled' }).phase, 'queued');
});

test('repository failed and cancelled snapshots preserve uppercase public error codes', () => {
  for (const [status, phase, errorCode] of [
    ['cancelled', 'queued', 'CANCELLED'],
    ['cancelled', 'explaining', 'CANCELLED'],
    ['failed', 'queued', 'TURN_TIMEOUT'],
    ['failed', 'understanding', 'REQUEST_OUTCOME_UNKNOWN'],
    ['failed', 'explaining', 'MODEL_INVALID_RESPONSE'],
    ['failed', 'searching', 'provider_error'],
    ['failed', 'searching', 'Provider_Error_2'],
  ] as const) {
    const snapshot = { ...turn(), status, phase, errorCode };
    assert.deepEqual(validateTurnSnapshot(snapshot), snapshot);
    assert.deepEqual(validateSessionSnapshot({
      id: sessionId, revision: 0, needs: emptyShoppingNeeds(), turns: [snapshot],
    }).turns[0], snapshot);
  }
  for (const errorCode of ['1_ERROR', '_ERROR', 'MODEL-ERROR', 'MODEL ERROR',
    'MODEL.ERROR', '错误', 'MODEL_ERROR\n', 'https://provider.test/secret', 'E'.repeat(65)]) {
    assert.throws(() => validateTurnSnapshot({
      ...turn(), status: 'failed', phase: 'explaining', errorCode,
    }), errorCode);
  }
});

test('session snapshots reject cross-session turns, duplicates and concurrent active turns', () => {
  const session = { id: sessionId, revision: 0, needs: emptyShoppingNeeds(), turns: [turn()] };
  assert.deepEqual(validateSessionSnapshot(session), session);
  for (const patch of [{ turns: [turn(), turn()] },
    { turns: [{ ...turn(), sessionId: clientMessageId }] },
    { turns: [turn(), { ...turn(), id: '2', clientMessageId: sessionId }] },
    { revision: -1 }, { revision: 31 }, { revision: 1.5 }, { revision: Number.MAX_SAFE_INTEGER + 1 },
    { turns: [{ ...turn(), expectedRevision: 1 }] }, { extra: true }]) {
    assert.throws(() => validateSessionSnapshot({ ...session, ...patch }));
  }
});

test('long conversations preserve full history and accept revisions beyond thirty', () => {
  const turns = Array.from({ length: 100 }, (_, index) => ({
    ...turn(), id: String(index + 1),
    clientMessageId: `${String(index + 1).padStart(8, '0')}-1234-4234-8234-123456789abc`,
    expectedRevision: index, status: 'succeeded' as const, phase: 'succeeded' as const, reply: reply(),
  }));
  const ending: TurnSnapshot[] = ['failed', 'cancelled', 'queued'].map((status, index) => ({
    ...turn(), id: String(101 + index),
    clientMessageId: `${String(101 + index).padStart(8, '0')}-1234-4234-8234-123456789abc`,
    expectedRevision: 100, status: status as TurnSnapshot['status'],
    phase: status === 'queued' ? 'queued' : 'searching', errorCode: status === 'failed' ? 'MODEL_ERROR' : null,
  }));
  const session = { id: sessionId, revision: 100, needs: emptyShoppingNeeds(), turns: [...turns, ...ending] };
  assert.deepEqual(validateSessionSnapshot(session), session);
  assert.deepEqual(validateTurnSnapshot(ending[2]), ending[2]);
  assert.throws(() => validateSessionSnapshot({ ...session, revision: 99 }));
  assert.throws(() => validateSessionSnapshot({ ...session, turns: [...turns, { ...ending[2], expectedRevision: 99 }] }));
  assert.throws(() => validateSessionSnapshot({ ...session, turns: [...turns, ending[2], ending[0]] }));
});

test('session snapshots preserve chronological revision history across success, failure and active work', () => {
  const success = { ...turn(), status: 'succeeded', phase: 'succeeded', reply: reply() };
  const failure = { ...turn(), id: '2', clientMessageId: sessionId, expectedRevision: 1,
    status: 'failed', phase: 'failed', errorCode: 'invalid_response' };
  const active = { ...turn(), id: '3', clientMessageId: '32345678-1234-4234-8234-123456789abc', expectedRevision: 1 };
  const session = { id: sessionId, revision: 1, needs: emptyShoppingNeeds(), turns: [success, failure, active] };
  assert.deepEqual(validateSessionSnapshot(session), session);
  for (const patch of [{ revision: 0 }, { revision: 2 },
    { turns: [success, { ...active, expectedRevision: 0 }] },
    { turns: [success, active, failure] },
    { turns: [failure, success] }]) {
    assert.throws(() => validateSessionSnapshot({ ...session, ...patch }));
  }
});
