import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyShoppingNeeds, validateAssistantReply } from '@price-comparison/catalog/assistant-contract';
import { consultationKnowledge, renderConsultation } from '../src/assistant/assistant-consultation.js';

const facts = [
  { id: 'd1', title: '目录统计', text: '公开目录共有987条报价（全部类别，CNY）。', path: '/' },
  { id: 'd2', title: '分类说明', text: '短期包括保障或交付信息不明确的商品。', path: '/guide' },
];

test('consultation knowledge explains both top-up features and the limits of general eligibility', () => {
  const knowledge = consultationKnowledge(new Date());
  const topUp = knowledge.find(fact => fact.title === '代充');
  assert.ok(topUp);
  assert.match(topUp.text, /ChatGPT Plus.*通用.*半价资格.*其他会员显示.*代充/u);
  assert.match(topUp.text, /通用不保证.*其他购买限制/u);
});

test('category comparisons quote concise definitions while preserving full eligibility details', () => {
  const facts = consultationKnowledge(new Date()).map((fact, index) => ({ ...fact, id: `d${index + 1}` }));
  const result = renderConsultation({ text: '{{d1}}{{d2}}', evidenceIds: ['d1', 'd2'] }, facts);
  assert.equal(result.text, '成品号：用商家提供的账号。代充：用你自己的账号。');
  assert.ok(result.details?.some(detail => /半价资格.*通用不保证/u.test(detail.text)));
  const shortTerm = facts.find(fact => fact.title === '短期')!;
  assert.match(renderConsultation({ text: `{{${shortTerm.id}}}`, evidenceIds: [shortTerm.id] }, facts).text, /25/u);
});

test('fact placeholders preserve numbers while complete scope stays in expandable details', () => {
  const result = renderConsultation({ text: '先了解分类：{{d2}}', evidenceIds: ['d2'] }, facts, ['d1']);
  assert.equal(result.text, `先了解分类：${facts[1]!.text}`);
  assert.deepEqual(result.messages, [result.text]);
  assert.ok(result.details?.some(detail => detail.text === facts[0]!.text));
  assert.deepEqual(result.sources?.map(source => source.path), ['/guide', '/']);
  const inline = renderConsultation({ text: '{{d1}}', evidenceIds: ['d1'] }, facts, ['d1']);
  assert.equal(inline.text, facts[0]!.text);
});

test('a response contains one to three short messages, not three mandatory messages', () => {
  for (const messages of [['可以先了解分类。'], ['可以先了解分类。', '{{d2}}'], ['先看区别。', '{{d2}}', '需要时再继续选购。']]) {
    const result = renderConsultation({ text: messages.join('\n\n'), evidenceIds: ['d2'] }, facts);
    assert.equal(result.messages?.length, messages.length);
    assert.ok(result.messages!.every(message => message.length <= 200));
    assert.equal(result.text, result.messages?.join('\n\n'));
  }
});

test('ordinary model names, indefinite quantities and conversational numbers are accepted', () => {
  for (const text of ['GPT-5 和 GPT-4.1 的能力请以官方说明为准。', '成品号给你一个账号，代充用你自己的账号。',
    'Choose the one that fits your needs.', 'You can compare two options before choosing.',
    '先做第1步，再看第2步。', '今天跑了5公里，辛苦了。', '累了就休息一天。',
    '先看一条建议，再选一款适合自己的套餐。', 'Take one day off if you need a rest.',
    '仅给你一条建议：先核对条件。', '先了解共享方式，再选一款适合自己的套餐。',
    '成品号给你一个账号，不代表独享或共享。']) {
    assert.equal(renderConsultation({ text, evidenceIds: [] }, []).text, text);
  }
});

test('business quantities still require fact placeholders rather than model-written values', () => {
  for (const text of ['售价是20。', '价格为 USD20。', '$20 per month', '库存有2个', '目前共二款商品。',
    'There are 20 offers.', 'The price is twenty dollars.', '优惠百分之十。', '历史从2026-11-01开始。',
    '有２０条报价。', '保障三十天。', 'The warranty lasts thirty days.', '订阅有效期30天。',
    '库存仅剩一个。', 'There are one hundred offers.']) {
    assert.throws(() => renderConsultation({ text, evidenceIds: [] }, facts),
      error => error instanceof Error && Reflect.get(error, 'validationReason') === 'consultation_numeric_claim', text);
  }
});

test('answer diagnostics distinguish schema, reference, numeric and unsafe output without model text', () => {
  for (const [answer, reason] of [
    [{ text: 'private-model-text', evidenceIds: [], extra: true }, 'consultation_schema'],
    [{ text: '', evidenceIds: [] }, 'consultation_empty_text'],
    [{ text: 'private-model-text', evidenceIds: ['missing'] }, 'consultation_unknown_evidence'],
    [{ text: '{{d1}}', evidenceIds: [] }, 'consultation_placeholder'],
    [{ text: '售价为999元。', evidenceIds: [] }, 'consultation_numeric_claim'],
    [{ text: 'https://private-model-text.invalid', evidenceIds: [] }, 'consultation_unsafe_text'],
    [{ text: '保证永不封号。', evidenceIds: [] }, 'consultation_guarantee'],
  ] as const) {
    assert.throws(() => renderConsultation(answer, facts), error => {
      assert.ok(error instanceof Error);
      assert.equal(Reflect.get(error, 'validationReason'), reason);
      assert.doesNotMatch(JSON.stringify(error), /private-model-text|missing|999/u);
      return true;
    });
  }
});

test('currency, entitlements, history and inventory cannot bypass factual numeric checks', () => {
  for (const text of [
    '仅需20美元。', '套餐包含30天会员。', '历史覆盖30天。', '历史从2026年11月1日开始。',
    '目前仅剩一个报价。', '现有5个账号。', '只剩一家店有货。', '共有一款套餐。',
    '价格为20港币。', '会员使用期限为一个月。', '还剩one offer。', 'Only one offer remains.',
    '每月20 USD。', '每月20 CNY。', '这是30天会员套餐。', '提供30天质保。',
  ]) {
    assert.throws(() => renderConsultation({ text, evidenceIds: [] }, []),
      error => error instanceof Error && Reflect.get(error, 'validationReason') === 'consultation_numeric_claim', text);
  }
});

test('long model paragraphs and expanded facts are split without losing content', () => {
  for (const text of ['甲\n\n乙\n\n丙\n\n丁', '字'.repeat(201), '先看适用条件。'.repeat(32), '🌱'.repeat(160)]) {
    const result = renderConsultation({ text, evidenceIds: [] }, []);
    assert.ok(result.messages!.every(message => message.length <= 200));
    assert.ok(result.messages!.length <= 3);
    assert.equal(result.messages!.join('').replace(/\s/gu, ''), text.replace(/\s/gu, ''));
    assert.ok(result.messages!.every(message => !/[\uD800-\uDBFF]$/u.test(message)));
    validateAssistantReply({ kind: 'explanation', ...result, options: [], cards: [], needs: emptyShoppingNeeds() });
  }
  const longFact = { id: 'd1', title: '完整结果', text: '已核实的条件。'.repeat(40) };
  const result = renderConsultation({ text: '{{d1}}', evidenceIds: ['d1'] }, [longFact]);
  assert.equal(result.messages!.join(''), longFact.text);
  const amount = renderConsultation({ text: '{{d1}}', evidenceIds: ['d1'] },
    [{ id: 'd1', title: '金额', text: '甲'.repeat(198) + '120.80元。' }]);
  assert.match(amount.text, /120\.80元/u, 'splitting must not insert a paragraph inside a quoted amount');
});

test('overflow remains available in details with a visible notice and critical failures', () => {
  const text = '请核对使用条件。'.repeat(100);
  const critical = { id: 'd1', title: '查询失败', text: '价格历史暂不可用。', critical: true };
  const result = renderConsultation({ text, evidenceIds: [] }, [critical], ['d1']);
  assert.ok(result.messages!.length <= 3);
  assert.match(result.text, /详情/u);
  assert.match(result.text, /价格历史暂不可用/u);
  assert.ok(result.details!.some(detail => detail.text === text));
  validateAssistantReply({ kind: 'explanation', ...result, options: [], cards: [], needs: emptyShoppingNeeds() });
  const referenced = renderConsultation({ text: text + '{{d1}}', evidenceIds: ['d1'] }, [critical], ['d1']);
  assert.match(referenced.text, /价格历史暂不可用/u, 'a critical placeholder moved to details must remain visible');
});

test('brief server summaries replace references and failed queries cannot be hidden in details', () => {
  const result = renderConsultation({ text: '{{d1}}', evidenceIds: ['d1'] },
    [{ ...facts[0]!, summary: '当前公开报价共987条（CNY）。', text: '完整口径。'.repeat(60) },
      { id: 'd2', title: '不可用', text: '历史查询失败。', summary: '价格历史暂时不可用，请稍后重试。', critical: true }],
    ['d1', 'd2']);
  assert.deepEqual(result.messages, ['当前公开报价共987条（CNY）。', '价格历史暂时不可用，请稍后重试。']);
  assert.ok(result.details?.some(detail => detail.text.length > 200));
});

test('a critical notice stays visible at the three-message boundary without losing the last explanation', () => {
  const messages = ['甲'.repeat(190), '乙'.repeat(190), '丙'.repeat(190)];
  const failure = { id: 'd3', title: '查询失败', text: '查询服务暂不可用，请稍后重试。', critical: true };
  const result = renderConsultation({ text: messages.join('\n\n'), evidenceIds: [] }, [...facts, failure], ['d3']);
  assert.equal(result.messages?.length, 3);
  assert.match(result.messages?.[2] ?? '', /查询服务暂不可用/u);
  assert.equal(result.details?.filter(detail => detail.title === '完整回答').map(detail => detail.text).join('\n\n'),
    [...messages, failure.text].join('\n\n'));
});

test('combined bounded queries retain all evidence without increasing visible message count', () => {
  const combined = Array.from({ length: 56 }, (_, index) => ({
    id: `d${index}`, title: '分组依据', text: `分组 ${index} 的完整查询结果。`,
  }));
  const result = renderConsultation({ text: '查询结果可展开核对。', evidenceIds: combined.slice(0, 12).map(fact => fact.id) },
    combined, combined.slice(12).map(fact => fact.id));
  assert.equal(result.messages?.length, 1);
  const reply = validateAssistantReply({ kind: 'explanation', ...result, options: [], cards: [], needs: emptyShoppingNeeds() });
  assert.equal(reply.details?.length, 56);
});

test('bounded product discovery preserves every product source across four queries', () => {
  const products = Array.from({ length: 20 }, (_, index) => ({
    id: `d${index + 1}`, title: '公开商品', text: `套餐 ${index + 1}`, path: `/products/${index + 1}`,
  }));
  const rendered = renderConsultation({ text: '{{d1}}', evidenceIds: ['d1'] }, products, products.map(fact => fact.id));
  const reply = validateAssistantReply({ kind: 'explanation', ...rendered, options: [], cards: [], needs: emptyShoppingNeeds() });
  assert.equal(reply.sources?.length, 20);
  assert.equal(reply.details?.length, 20);
  assert.equal(reply.messages?.length, 1);
});

test('answers reject invented references, numbers, links, control characters and malformed payloads', () => {
  for (const answer of [
    null, [], { text: '你好', evidenceIds: [], extra: 'x' },
    { text: '{{d3}}', evidenceIds: ['d3'] },
    { text: '{{d1}}', evidenceIds: [] },
    { text: '共有９９９条', evidenceIds: ['d1'] },
    { text: '共有九千九百九十九条报价，均价八十元。', evidenceIds: [] },
    { text: '均价捌拾元，每月八十元。', evidenceIds: ['d1'] },
    { text: 'There are nine hundred offers, averaging eighty dollars.', evidenceIds: [] },
    { text: '所有成品号都保证永久独享，永不封号。', evidenceIds: ['d2'] },
    { text: '[详情](//evil.invalid)', evidenceIds: [] },
    { text: '<img src=x>', evidenceIds: [] },
    { text: '你好\u0000', evidenceIds: [] },
    { text: '你好', evidenceIds: ['d1', 'd1'] },
    { text: 'x'.repeat(4001), evidenceIds: [] },
  ]) assert.throws(() => renderConsultation(answer, facts), /MODEL_INVALID_RESPONSE/u);
});

test('quantity checks allow ordinary non-quantitative Chinese phrases', () => {
  for (const text of ['零基础也可以先了解分类。', '资料可能陆续更新。', '千万不要只看标价。', '两者的区别可以对照指南查看。',
    '万一遇到登录问题，请核对售后条款。', '中国大陆是否可用，需向商家确认。']) {
    assert.equal(renderConsultation({ text, evidenceIds: ['d2'] }, facts).text, text);
  }
});

test('warnings against guarantees are accepted while affirmative promises remain invalid', () => {
  for (const text of ['不能保证永不封号，请核对商家条款。', '不能说绝对安全，也不是全网最低价。', '不要相信永久独享的承诺。']) {
    assert.equal(renderConsultation({ text, evidenceIds: ['d2'] }, facts).text, text);
  }
  assert.throws(() => renderConsultation({ text: '不能保证价格最低，但保证永不封号。', evidenceIds: ['d2'] }, facts));
});

test('knowledge omits expired official capability claims and includes the site classification', () => {
  const knowledge = consultationKnowledge(new Date('2026-11-23T12:00:00Z'));
  assert.ok(knowledge.some(fact => fact.title === '短期' && fact.text.includes('25')));
  assert.ok(knowledge.some(fact => fact.title === '短期' && fact.text.includes('不因未写具体天数归入短期')));
  assert.ok(knowledge.some(fact => fact.title === '使用保障'));
  assert.ok(!knowledge.some(fact => fact.title === '已核验套餐能力'));
  const comparison = knowledge.find(fact => fact.title === '选购比较')!;
  assert.match(comparison.text, /虚构示例.*不是实时报价/u);
  assert.match(comparison.text, /示例报价 A/u);
});
