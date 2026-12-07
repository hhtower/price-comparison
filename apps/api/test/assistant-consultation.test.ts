import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyShoppingNeeds, validateAssistantReply } from '@price-comparison/catalog/assistant-contract';
import { consultationKnowledge, renderConsultation } from '../src/assistant/assistant-consultation.js';

const facts = [
  { id: 'd1', title: '目录统计', text: '公开目录共有987条报价（全部类别，CNY）。', path: '/' },
  { id: 'd2', title: '分类说明', text: '短期包括保障或交付信息不明确的商品。', path: '/guide' },
];

test('prose may omit citation ids without inventing references or accepting extra actions', () => {
  const result = renderConsultation({ text: '还需要核对具体条件。' }, facts);
  assert.equal(result.text, '还需要核对具体条件。');
  assert.equal(result.sources, undefined);
  for (const answer of [
    { text: '回答', evidenceIds: null },
    { text: '回答', patch: {} },
    { text: '回答', requests: [] },
  ]) assert.throws(() => renderConsultation(answer, facts), /MODEL_INVALID_RESPONSE/u);
});

test('chat preserves authored short messages instead of building a card or cutting a report', () => {
  const messages = ['成品号用商家给的账号，代充是充到你自己的账号上。', '想省钱就比较实付价，也要看清保障条件。'];
  const result = renderConsultation({ messages }, facts, [], 'chat');
  assert.deepEqual(result.messages, messages);
  assert.equal(result.text, messages.join('\n\n'));
  assert.equal(result.details, undefined);
});

test('chat rejects a long paragraph or too many messages rather than silently splitting them', () => {
  assert.throws(() => renderConsultation({ text: '说明。'.repeat(90) }, facts, [], 'chat'),
    { validationReason: 'consultation_chat_size' });
  assert.throws(() => renderConsultation({ factIds: ['long'] },
    [{ id: 'long', title: '资料', text: '说明。'.repeat(90) }], [], 'chat'),
  { validationReason: 'consultation_chat_size' });
  for (const answer of [
    { messages: ['一', '二', '三', '四'] }, { messages: [] }, { messages: new Array(2) },
    { messages: [''] }, { messages: '一段' }, { messages: ['一'], text: '二' },
    { messages: ['一'], factIds: ['d1'] },
  ]) assert.throws(() => renderConsultation(answer, facts, [], 'chat'), /MODEL_INVALID_RESPONSE/u);
});

test('chat keeps required notices complete and counts them in the message budget', () => {
  const notice = { id: 'n1', title: '查询状态', text: '另一项查询没成功。', critical: true };
  assert.deepEqual(renderConsultation({ messages: ['先看已查到的结果。', '还有一项暂时无法核对。'] },
    [notice], ['n1'], 'chat').messages, ['先看已查到的结果。', '还有一项暂时无法核对。', notice.text]);
  assert.throws(() => renderConsultation({ messages: ['一。', '二。', '三。'] }, [notice], ['n1'], 'chat'),
    { validationReason: 'consultation_chat_size' });
});

test('chat spells out every required notice without referring to a hidden details panel', () => {
  const notices = [
    { id: 'n1', title: '查询', text: '历史价格暂时查不到。', critical: true },
    { id: 'n2', title: '条件', text: '要放宽预算的话，需要你确认。', critical: true },
  ];
  const result = renderConsultation({ text: '先看已经核实的结果。' }, notices, ['n1', 'n2'], 'chat');
  assert.deepEqual(result.messages, ['先看已经核实的结果。', notices[0]!.text, notices[1]!.text]);
  assert.doesNotMatch(result.text, /展开|详情/u);
});

test('direct facts use prepared short answers while retaining complete artifacts and sources', () => {
  const result = renderConsultation({ factIds: ['d1'] }, [
    { id: 'd1', title: '历史记录天数', summary: '有3天的价格记录。', text: '完整统计口径与查询窗口。', path: '/products/42' },
  ]);
  assert.equal(result.text, '有3天的价格记录。');
  assert.deepEqual(result.details, [{ title: '历史记录天数', summary: '有3天的价格记录。',
    text: '完整统计口径与查询窗口。', path: '/products/42' }]);
  assert.deepEqual(result.sources, [{ title: '历史记录天数', path: '/products/42' }]);
});

test('direct facts and generated prose cannot be mixed into a repeated answer', () => {
  for (const answer of [
    { factIds: ['d1'], text: '又说一遍。' },
    { factIds: ['d1'], evidenceIds: ['d1'] },
    { text: '{{d1}}又说一遍。', evidenceIds: ['d1'] },
    { factIds: [] }, { factIds: ['d1', 'd1'] }, { factIds: ['missing'] }, { factIds: new Array(2) },
  ]) assert.throws(() => renderConsultation(answer, facts), /MODEL_INVALID_RESPONSE/u);
});

test('a direct no-data answer displays the required notice only once', () => {
  const notice = { id: 'd1', title: '价格历史', text: '查询窗口内暂无数据，不能推定未变价。',
    summary: '暂时没有价格记录。', critical: true };
  const result = renderConsultation({ factIds: ['d1'] }, [notice], ['d1']);
  assert.equal(result.text, notice.summary);
  assert.deepEqual(result.messages, [notice.summary]);
});

test('every answer form retains the selected query group without adding unrelated source links', () => {
  const grouped = [
    { id: 'd1', title: '商品', text: '商品A完整资料', summary: '商品A', path: '/products/1', group: 'q1' },
    { id: 'd2', title: '查询范围', text: '仅限80元内成品号', summary: '成品号，80元内', path: '/', group: 'q1' },
    { id: 'd3', title: '其它商品', text: '商品B完整资料', summary: '商品B', path: '/products/2', group: 'q2' },
  ];
  for (const answer of [{ factIds: ['d1'] }, { text: '可以看商品A。', evidenceIds: ['d1'] }]) {
    const result = renderConsultation(answer, grouped);
    assert.deepEqual(result.details?.map(detail => detail.title), ['商品', '查询范围']);
    assert.deepEqual(result.sources, [{ title: '商品', path: '/products/1' }]);
    assert.ok(result.details!.every(detail => detail.group === 'q1'));
  }
});
test('consultation knowledge explains both top-up features and the limits of general eligibility', () => {
  const knowledge = consultationKnowledge(new Date());
  const topUp = knowledge.find(fact => fact.title === '代充');
  assert.ok(topUp);
  assert.match(topUp.text, /ChatGPT Plus.*通用.*半价资格.*其他适用会员显示.*代充/u);
  assert.match(topUp.text, /通用不保证.*其他购买限制/u);
});

test('category comparisons quote concise definitions while preserving full eligibility details', () => {
  const facts = consultationKnowledge(new Date()).map((fact, index) => ({ ...fact, id: `d${index + 1}` }));
  const result = renderConsultation({ factIds: ['d1', 'd2'] }, facts);
  assert.equal(result.text, '成品号：用商家提供的账号。\n\n代充：用你自己的账号。');
  assert.ok(result.details?.some(detail => /半价资格.*通用不保证/u.test(detail.text)));
  const shortTerm = facts.find(fact => fact.title === '短期')!;
  assert.match(renderConsultation({ factIds: [shortTerm.id] }, facts).text, /25/u);
});

test('fact placeholders preserve numbers while complete scope stays in expandable details', () => {
  const result = renderConsultation({ factIds: ['d2'] }, facts, ['d1']);
  assert.equal(result.text, facts[1]!.text);
  assert.deepEqual(result.messages, [result.text]);
  assert.ok(result.details?.some(detail => detail.text === facts[0]!.text));
  assert.deepEqual(result.sources?.map(source => source.path), ['/guide', '/']);
  const inline = renderConsultation({ factIds: ['d1'] }, facts, ['d1']);
  assert.equal(inline.text, facts[0]!.text);
});

test('a response contains one to three short messages, not three mandatory messages', () => {
  for (const messages of [['可以先了解分类。'], ['可以先了解分类。', '分类依据可展开核对。'], ['先看区别。', '分类依据可展开核对。', '需要时再继续选购。']]) {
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

test('price prose does not turn the first character of an ordinary word into a quantity', () => {
  for (const text of ['报价一直在变。', '价格一般需要核对规格。', '数量一旦变化，请重新核对。',
    '不是同一份报价一直这么低。']) {
    assert.equal(renderConsultation({ text, evidenceIds: [] }, []).text, text);
  }
});

test('natural prose is not rejected based on numeric wording or treated as a structured quote', () => {
  for (const text of ['短期包括不足25天的商品。', '资料中的例子是20 USD，不是实时报价。',
    '不要只看一个月的期限，还要核对保障。', 'There are two ways to compare the supplied options.']) {
    const result = renderConsultation({ text, evidenceIds: [] }, facts);
    assert.equal(result.text, text);
    const reply = validateAssistantReply({ kind: 'explanation', ...result, options: [], cards: [], needs: emptyShoppingNeeds() });
    assert.deepEqual(reply.cards, []);
  }
});

test('answer diagnostics distinguish schema, reference and unsafe output without model text', () => {
  for (const [answer, reason] of [
    [{ text: 'private-model-text', evidenceIds: [], extra: true }, 'consultation_schema'],
    [{ text: '', evidenceIds: [] }, 'consultation_empty_text'],
    [{ text: 'private-model-text', evidenceIds: ['missing'] }, 'consultation_unknown_evidence'],
    [{ text: '{{d1}}', evidenceIds: [] }, 'consultation_unsafe_text'],
    [{ text: 'https://private-model-text.invalid', evidenceIds: [] }, 'consultation_unsafe_text'],
  ] as const) {
    assert.throws(() => renderConsultation(answer, facts), error => {
      assert.ok(error instanceof Error);
      assert.equal(Reflect.get(error, 'validationReason'), reason);
      assert.doesNotMatch(JSON.stringify(error), /private-model-text|missing|999/u);
      return true;
    });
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
  const result = renderConsultation({ factIds: ['d1'] }, [longFact]);
  assert.equal(result.messages!.join(''), longFact.text);
  const amount = renderConsultation({ factIds: ['d1'] },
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
  const referenced = renderConsultation({ factIds: ['d0', 'd1'] }, [{ id: 'd0', title: '详细解释', text }, critical], ['d1']);
  assert.match(referenced.text, /价格历史暂不可用/u, 'a critical placeholder moved to details must remain visible');
});

test('brief server summaries replace references and failed queries cannot be hidden in details', () => {
  const result = renderConsultation({ factIds: ['d1'] },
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
  const rendered = renderConsultation({ factIds: ['d1'] }, products, products.map(fact => fact.id));
  const reply = validateAssistantReply({ kind: 'explanation', ...rendered, options: [], cards: [], needs: emptyShoppingNeeds() });
  assert.equal(reply.sources?.length, 20);
  assert.equal(reply.details?.length, 20);
  assert.equal(reply.messages?.length, 1);
});

test('answers reject invented references, links, control characters and malformed payloads', () => {
  for (const answer of [
    null, [], { text: '你好', evidenceIds: [], extra: 'x' },
    { text: '{{d3}}', evidenceIds: ['d3'] },
    { text: '{{d1}}', evidenceIds: [] },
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

test('natural warnings and quoted claims are not judged by semantic regular expressions', () => {
  for (const text of ['不能保证永不封号，请核对商家条款。', '不能说绝对安全，也不是全网最低价。',
    '不要相信永久独享的承诺。', '商家说“永不封号”不代表真的有保障。']) {
    assert.equal(renderConsultation({ text, evidenceIds: ['d2'] }, facts).text, text);
  }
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
