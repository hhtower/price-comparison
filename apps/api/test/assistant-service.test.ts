import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASSISTANT_LIMITS, emptyShoppingNeeds, validateAssistantReply, type AssistantReply, type ShoppingNeeds } from '@price-comparison/catalog/assistant-contract';
import { catalogIdentityNames } from '@price-comparison/catalog/catalog-search';
import { AssistantService, parseExplanation } from '../src/assistant/assistant.service.js';
import { applyNeedsPatch, parseUnderstanding } from '../src/assistant/assistant.schemas.js';
import { candidateEvidence } from '../src/assistant/assistant-candidates.js';
import type { AssistantRepository } from '../src/assistant/assistant.repository.js';
import type { CatalogService } from '../src/catalog/catalog.service.js';
import type { StreamingCall } from '../src/ai/llm-runtime.js';
import type { ClaimedJob } from '../src/jobs/jobs.repository.js';
import type { CatalogOffer, CatalogTag } from '../src/catalog/catalog.repository.js';
import { StructuredLogger } from '../src/observability/request-context.js';
import { ASSISTANT_STYLE_PROMPT } from '@price-comparison/catalog/assistant-style';
import { chatResponsePrompt, consultationPrompt } from '../src/assistant/assistant-consultation.js';

const quoteNow = new Date('2026-10-31T12:00:00.000Z');

function harness(outputs: unknown[], text = '我主要用来学习', needs = emptyShoppingNeeds(), catalogOverrides: Partial<CatalogService> = {},
  history: Array<{ text: string; reply: AssistantReply }> = [], background?: Array<{ speaker: string; text: string }>,
  reviewOutputs?: unknown[], responseMode: 'assistant' | 'chat' = 'assistant') {
  let saved: AssistantReply | null = null;
  let calls = 0;
  let reserved = 0;
  let reviewCalls = 0;
  const prompts: string[] = [];
  const frames: Array<Parameters<StreamingCall>[0]['messages']> = [];
  const responseFormats: Array<Parameters<StreamingCall>[0]['responseFormat']> = [];
  const logs: string[] = [];
  const repository = {
    readTurnContext: async () => ({
      snapshot: { id: '1', inputText: text, expectedRevision: 0 },
      deadlineAt: new Date(Date.now() + ASSISTANT_LIMITS.turnDeadlineMs), needs, history, background, responseMode,
    }),
    setPhase: async () => {},
    recordIssue: async () => {},
    reserveModelRequest: async () => { reserved += 1; },
    finishModelRequest: async () => {},
    completeTurn: async (value: { reply: AssistantReply }) => { saved = value.reply; },
  } as unknown as AssistantRepository;
  const call: StreamingCall = async ({ signal, maxOutputTokens, messages, responseFormat }) => {
    frames.push(messages);
    responseFormats.push(responseFormat);
    prompts.push(String(messages[0]?.content));
    signal.throwIfAborted();
    assert.equal(maxOutputTokens, 8192);
    calls += 1;
    assert.ok(calls <= ASSISTANT_LIMITS.requestsMax);
    const input = { ...JSON.parse(String(messages.at(-2)?.content)), userText: messages.at(-1)?.content };
    if (input.review) reviewCalls++;
    const output = input.review
      ? reviewOutputs ? reviewOutputs.shift() : { supported: true, feedback: '', correction: null }
      : outputs.shift();
    return {
      content: JSON.stringify(typeof output === 'function'
        ? output(input, messages)
        : output), finishReason: 'stop', usage: null,
      toolCalls: [], responseMs: 1, firstContentMs: 1, responseModel: 'mock', responseModels: ['mock'],
      responseId: 'r1', chunkCount: 1, contentChunks: 1,
    };
  };
  const catalog = { getProducts: async () => ({ items: [] }), ...catalogOverrides } as unknown as CatalogService;
  const job: ClaimedJob = { kind: 'assistant_turn', id: 1n, attempts: 1n, claimed_by: 'test', lease_until: new Date(Date.now() + 30_000), row: { claim_token: 'claim' } };
  return {
    run: (signal = new AbortController().signal) => new AssistantService(repository, catalog, call, 'mock', () => quoteNow,
      undefined, new StructuredLogger(line => logs.push(line))).runTurn(job, signal),
    repository, get saved() { return saved; }, get calls() { return calls; }, get reserved() { return reserved; },
    get generationCalls() { return calls - reviewCalls; }, get reviewCalls() { return reviewCalls; }, prompts, logs, frames, responseFormats,
  };
}

test('chat planning, answer generation and review use separate wire protocols and response styles', async () => {
  const answer = '成品号用商家的账号，代充给自己的账号开会员。';
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: answer } },
  ], '成品号和代充有什么区别', emptyShoppingNeeds(), {}, [], undefined, undefined, 'chat');
  await state.run();
  assert.deepEqual(state.responseFormats, [{ type: 'json_object' }, undefined, { type: 'json_object' }]);
  assert.match(state.prompts[0]!, /你只负责规划|本次只规划/u);
  assert.doesNotMatch(state.prompts[0]!, /本轮也允许直接结束/u);
  for (const fragment of [consultationPrompt, chatResponsePrompt, ASSISTANT_STYLE_PROMPT]) {
    assert.ok(!state.prompts[0]!.includes(fragment), 'Planning must not acquire final-answer instructions');
    assert.ok(state.prompts[1]!.includes(fragment), 'Generation must receive the natural-answer instructions');
    assert.ok(!state.prompts[2]!.includes(fragment), 'Review must not acquire the generation output protocol');
  }
  assert.match(state.prompts[2]!, /独立审核员/u);
  assert.doesNotMatch(state.prompts[2]!, /最后一条user消息才是本轮用户原文|background是服务端提供/u);
  assert.equal(state.calls, 3);
  assert.equal(state.reserved, 3);
  assert.equal(state.generationCalls, 2);
  assert.equal(state.reviewCalls, 1);
  assert.equal(state.saved!.text, answer);
});

test('chat plan correction stays in JSON planning mode before generating and reviewing an answer', async () => {
  const previous: AssistantReply = { kind: 'explanation', text: '继续聊。', needs: emptyShoppingNeeds(), cards: [], options: [] };
  const invalid = { intent: 'recommend', patch: { preferences: ['lower_price'] },
    evidence: [{ field: 'preferences', quote: '便宜' }], question: null, options: [] };
  const state = harness([
    invalid,
    (input: { proposedPlan: unknown }) => {
      assert.deepEqual(input.proposedPlan, invalid);
      assert.equal(state.saved, null);
      return { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
    },
    { answer: { text: '可以继续比较账号类型和使用条件。' } },
  ], '接着说', emptyShoppingNeeds(), {}, [{ text: '便宜一点', reply: previous }], undefined, undefined, 'chat');
  await state.run();
  assert.deepEqual(state.responseFormats, [
    { type: 'json_object' }, { type: 'json_object' }, undefined, { type: 'json_object' },
  ]);
  assert.match(state.prompts[1]!, /proposedPlan未通过引文校验/u);
  for (const index of [0, 1]) {
    for (const fragment of [consultationPrompt, chatResponsePrompt, ASSISTANT_STYLE_PROMPT]) {
      assert.ok(!state.prompts[index]!.includes(fragment));
    }
    assert.doesNotMatch(state.prompts[index]!, /本轮也允许直接结束/u);
  }
  assert.equal(state.calls, 4);
  assert.equal(state.reserved, 4);
  assert.equal(state.generationCalls, 3);
  assert.equal(state.reviewCalls, 1);
  assert.deepEqual(state.saved!.needs, emptyShoppingNeeds());
});

test('web followups with a saved quote use pure JSON planning while keeping web answer style', async () => {
  const previous: AssistantReply = { kind: 'recommendation', text: '之前查到了这条报价。',
    needs: emptyShoppingNeeds(), options: [], cards: [{
      standardProductId: '42', productId: '9', shopId: '3', title: 'Claude Pro', price: '30.00',
      currency: 'CNY', detailPath: '/products/42', capturedAt: quoteNow.toISOString(), priceExpiresAt: null,
      reasons: ['参考价格'], caveats: [], evidenceIds: ['price'],
    }] };
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    (input: { previousQuotes: AssistantReply['cards'] }) => {
      assert.equal(input.previousQuotes[0]!.price, '30.00');
      return { answer: { text: '那条报价是30元。' } };
    },
  ], '刚才那条多少钱', emptyShoppingNeeds(), {
    getProducts: async () => assert.fail('A quote explanation must not start a new lookup'),
  }, [{ text: '查报价', reply: previous }]);
  await state.run();
  assert.deepEqual(state.responseFormats, [{ type: 'json_object' }, undefined, { type: 'json_object' }]);
  assert.match(state.prompts[0]!, /本次只规划/u);
  for (const fragment of [consultationPrompt, chatResponsePrompt, ASSISTANT_STYLE_PROMPT]) {
    assert.ok(!state.prompts[0]!.includes(fragment));
  }
  assert.doesNotMatch(state.prompts[0]!, /本轮也允许直接结束/u);
  assert.ok(state.prompts[1]!.includes(consultationPrompt));
  assert.ok(state.prompts[1]!.includes(ASSISTANT_STYLE_PROMPT));
  assert.ok(!state.prompts[1]!.includes(chatResponsePrompt));
  assert.equal(state.calls, 3);
  assert.equal(state.reserved, 3);
  assert.equal(state.generationCalls, 2);
  assert.equal(state.reviewCalls, 1);
});

test('web without quote history keeps direct answers and still uses a separate strict review', async () => {
  const state = harness(['可以先休息一会儿。'], '今天有点累');
  await state.run();
  assert.deepEqual(state.responseFormats, [undefined, { type: 'json_object' }]);
  assert.match(state.prompts[0]!, /本轮也允许直接结束/u);
  assert.ok(state.prompts[0]!.includes(consultationPrompt));
  assert.ok(state.prompts[0]!.includes(ASSISTANT_STYLE_PROMPT));
  assert.ok(!state.prompts[0]!.includes(chatResponsePrompt));
  assert.match(state.prompts[1]!, /独立审核员/u);
  assert.ok(!state.prompts[1]!.includes(ASSISTANT_STYLE_PROMPT));
  assert.doesNotMatch(state.prompts[1]!, /最后一条user消息才是本轮用户原文|background是服务端提供/u);
  assert.equal(state.calls, 2);
  assert.equal(state.reserved, 2);
  assert.equal(state.generationCalls, 1);
  assert.equal(state.reviewCalls, 1);
  assert.equal(state.saved!.text, '可以先休息一会儿。');
});

for (const [mode, quoted] of [['chat', false], ['chat', true], ['assistant', true]] as const) {
  test(`${mode} strict planning rejects a terminal answer before querying or saving (quote history: ${quoted})`, async () => {
    const previous: AssistantReply = { kind: 'recommendation', text: '之前查到了报价。',
      needs: emptyShoppingNeeds(), options: [], cards: [{
        standardProductId: '42', productId: '9', shopId: '3', title: 'Claude Pro', price: '30.00',
        currency: 'CNY', detailPath: '/products/42', capturedAt: quoteNow.toISOString(), priceExpiresAt: null,
        reasons: ['参考价格'], caveats: [], evidenceIds: ['price'],
      }] };
    const state = harness([{ answer: { text: '还是之前那个价格。' } }], '重新查一下', emptyShoppingNeeds(), {
      getProducts: async () => assert.fail('An invalid planner must not query'),
    }, quoted ? [{ text: '查报价', reply: previous }] : [], undefined, undefined, mode);
    await assert.rejects(state.run(), { validationReason: 'terminal_answer_schema' });
    assert.deepEqual(state.responseFormats, [{ type: 'json_object' }]);
    assert.equal(state.calls, 1);
    assert.equal(state.reserved, 1);
    assert.equal(state.reviewCalls, 0);
    assert.equal(state.saved, null);
  });
}

test('chat natural prose after follow-up tools retains the fourth logical slot for independent review', async () => {
  let reads = 0;
  const text = '站内有1个套餐，其中有ChatGPT Plus。';
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'catalog' }] },
    (input: { toolsAllowed: boolean; observations: unknown[] }) => {
      assert.equal(input.observations.length, 1);
      assert.equal(input.toolsAllowed, true);
      assert.equal(state.saved, null);
      return { requests: [{ tool: 'products', scope: 'catalog' }] };
    },
    (input: { toolsAllowed: boolean; observations: unknown[]; facts: Array<{ id: string; title: string }> }) => {
      assert.equal(input.observations.length, 2);
      assert.equal(input.toolsAllowed, false);
      assert.equal(state.saved, null);
      return { answer: { text, evidenceIds: [input.facts.find(fact => fact.title === '公开商品')!.id] } };
    },
  ], '站内有多少商品？有哪些套餐？', emptyShoppingNeeds(), {
    getCatalog: async () => {
      reads++;
      return { total: 1, offerTotal: 2, platformFacets: ['openai'], items: [
        { id: '42', standardProductId: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '会员',
          productCount: 2, shopCount: 1, offers: [], minPrice: null, tags: [] },
      ] };
    },
    getCoverage: async () => ({ shopCount: 1, productCount: 2 }),
  }, [], undefined, [
    (input: { review: { draft: string; allowCorrection: boolean; maxChars: number } }) => {
      assert.equal(input.review.draft, text);
      assert.equal(input.review.allowCorrection, false);
      assert.equal(input.review.maxChars, 60);
      assert.equal(state.saved, null);
      assert.equal(reads, 2);
      return { supported: true, feedback: '', correction: null };
    },
  ], 'chat');
  await state.run();
  assert.deepEqual(state.responseFormats, [{ type: 'json_object' }, undefined, undefined, { type: 'json_object' }]);
  assert.doesNotMatch(state.prompts[2]!, /本轮是数据短答，只返回/u);
  assert.equal(state.calls, 4);
  assert.equal(state.reserved, 4);
  assert.equal(state.generationCalls, 3);
  assert.equal(state.reviewCalls, 1);
  assert.equal(reads, 2);
  assert.equal(state.saved!.text, text);
  assert.deepEqual(state.saved!.needs, emptyShoppingNeeds());
});

for (const detailed of [false, true]) {
  test(`chat ${detailed ? 'explicit detail' : 'ordinary explanation'} enforces its total authored prose budget`, async () => {
    const messages = [
      '先核对使用账号、交付条件与售后范围，确认每项条件适合自己的实际用途。',
      '再看付款金额、订阅期限和退款规则，遇到不明确的条款先向商家确认后再决定。',
    ];
    assert.ok(messages.every(message => message.length <= 60));
    assert.ok(messages.join('\n\n').length > 60);
    const state = harness([
      { intent: 'explain', patch: {}, evidence: [], question: null, options: [], ...(detailed ? { detail: true } : {}) },
      { answer: { messages } },
    ], detailed ? '详细解释如何比较报价的完整条件' : '比较报价要看什么', emptyShoppingNeeds(), {}, [], undefined, [
      (input: { review: { maxChars: number; draft: string } }) => {
        assert.equal(input.review.maxChars, detailed ? 500 : 60);
        assert.equal(input.review.draft, messages.join('\n\n'));
        return { supported: true, feedback: '', correction: null };
      },
    ], 'chat');
    if (detailed) {
      await state.run();
      assert.deepEqual(state.saved!.messages, messages);
    } else {
      await assert.rejects(state.run(), { validationReason: 'consultation_review_length' });
      assert.equal(state.saved, null);
    }
    assert.match(state.prompts[0]!, /只有用户明确要求详细说明/u);
    assert.match(state.prompts[0]!, /普通解释、比较和追问也保持false/u);
    assert.doesNotMatch(state.prompts[0]!, /需要解释、比较、分析结果/u);
    assert.equal(state.calls, 3);
    assert.equal(state.reserved, 3);
    assert.equal(state.reviewCalls, 1);
  });
}

test('conversation turns use native roles and a short historical fact can answer directly', async () => {
  const previous: AssistantReply = { kind: 'explanation', text: '刚才查到了价格记录。',
    needs: emptyShoppingNeeds(), cards: [], options: [], details: [
      { title: '历史记录天数', text: 'NOT_FOR_BRIEF_MODEL：完整统计口径。',
        summary: '有3天的价格记录。', path: '/products/42' },
    ] };
  const state = harness([(input: { knowledge: Array<{ id: string; title: string; text: string }> }) => {
    const fact = input.knowledge.find(fact => fact.title === '历史记录天数')!;
    assert.ok(fact);
    assert.equal(fact.text, '有3天的价格记录。');
    assert.doesNotMatch(JSON.stringify(input), /NOT_FOR_BRIEF_MODEL/u);
    return { answer: { factIds: [fact.id] } };
  }], '有几天记录？', emptyShoppingNeeds(), {}, [{ text: '查价格历史', reply: previous }]);
  await state.run();
  assert.deepEqual(state.frames[0]!.map(message => message.role), ['system', 'user', 'assistant', 'user', 'user']);
  assert.equal(state.frames[0]![1]!.content, '查价格历史');
  assert.equal(state.frames[0]![2]!.content, previous.text);
  assert.equal(Object.hasOwn(JSON.parse(String(state.frames[0]!.at(-2)!.content)), 'history'), false);
  assert.equal(Object.hasOwn(JSON.parse(String(state.frames[0]!.at(-2)!.content)), 'userText'), false);
  assert.equal(state.frames[0]!.at(-1)!.content, '有几天记录？');
  assert.equal(state.saved!.text, '有3天的价格记录。');
  assert.equal(state.saved!.details![0]!.text, previous.details![0]!.text);
  assert.equal(state.generationCalls, 1);
});

test('query methods stay in artifacts by default and are exposed for an explicit detailed response', async () => {
  for (const detail of [false, true]) {
    const state = harness([
      { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
        detail, requests: [{ tool: 'knowledge' }] },
      (input: { facts: Array<{ title: string; text: string; summary?: string }> }) => {
        const fact = input.facts.find(fact => fact.title === '选购比较')!;
        assert.equal(fact.text.includes('示例报价 A'), detail);
        assert.equal(fact.summary, undefined);
        return { answer: { text: '核对使用条件再比较。', evidenceIds: [] } };
      },
    ], detail ? '详细解释如何比较报价' : '如何比较报价');
    await state.run();
    assert.equal(state.saved!.text, '核对使用条件再比较。');
  }
});

test('a completed recommendation stops carrying previous query artifacts into the next turn', async () => {
  const before: AssistantReply = { kind: 'explanation', text: '旧查询已结束。', cards: [], options: [], needs: emptyShoppingNeeds(),
    details: [{ title: '历史记录天数', text: '旧窗口', summary: '有3天记录。' }] };
  const latest: AssistantReply = { ...before, kind: 'recommendation', text: '两类报价已查到。',
    details: undefined, cards: [{ standardProductId: '42', productId: '9', shopId: '3', title: 'Claude Pro',
      price: '30.00', currency: 'CNY', detailPath: '/products/42', capturedAt: quoteNow.toISOString(),
      priceExpiresAt: null, reasons: [], caveats: [], evidenceIds: [] }] };
  const state = harness([(input: { knowledge: Array<{ title: string }> }) => {
    assert.ok(!input.knowledge.some(fact => fact.title === '历史记录天数'));
    return { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
  }, { answer: { text: '两类报价都可以继续比较。', evidenceIds: [] } }],
  '一起看', emptyShoppingNeeds(), {}, [{ text: '查历史', reply: before }, { text: '帮我选', reply: latest }]);
  await state.run();
  assert.equal(state.generationCalls, 2);
});

test('large historical artifacts cannot lock the next turn out of its context budget', async () => {
  const previous = validateAssistantReply({ kind: 'explanation', text: '已查到这些结果。',
    needs: emptyShoppingNeeds(), cards: [], options: [], details: Array.from({ length: 20 }, (_, index) => ({
      title: `事实${index}`, text: `完整依据${index}`, summary: 'x'.repeat(1400), path: '/products/42',
      group: `q${Math.floor(index / 2) + 1}`,
    })) });
  const state = harness([(input: { knowledge: Array<{ id: string; text: string; group?: string }> }) => {
    const memory = input.knowledge.filter(fact => fact.id.startsWith('h'));
    assert.ok(memory.length > 0 && memory.length < previous.details!.length);
    assert.ok(memory.every(fact => fact.text.length === 1400), 'Trim whole artifacts, not the terms inside them');
    for (const group of new Set(memory.map(fact => fact.group))) {
      assert.equal(memory.filter(fact => fact.group === group).length, 2, 'A result never loses its associated scope');
    }
    return { answer: { factIds: [memory[0]!.id] } };
  }], '看一下刚才的结果', emptyShoppingNeeds(), {}, [{ text: '查询', reply: previous }]);
  await state.run();
  assert.equal(state.frames[0]!.length, 5, 'Keep the most recent complete conversation turn');
  assert.equal(previous.details!.length, 20, 'Stored artifacts remain intact');
});

test('a detailed follow-up keeps its full historical evidence instead of unrelated guide material', async () => {
  const previous = validateAssistantReply({ kind: 'explanation', text: '这些资料已查到。',
    needs: emptyShoppingNeeds(), cards: [], options: [], details: Array.from({ length: 8 }, (_, index) => ({
      title: `旧资料${index}`, text: 'x'.repeat(3800), summary: `概要${index}`, path: '/products/42', group: 'q1',
    })) });
  assert.ok(Buffer.byteLength(JSON.stringify(previous.details)) > 30_000);
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [], detail: true },
    (input: { facts: Array<{ id: string; text: string; group?: string }> }) => {
      assert.equal(input.facts.length, 8);
      assert.ok(input.facts.every(fact => fact.text.length === 3800 && fact.group === 'm1'));
      return { answer: { text: '已核对完整资料，可以继续查看对应条件。',
        evidenceIds: input.facts.map(fact => fact.id) } };
    },
  ], '详细解释刚才的资料', emptyShoppingNeeds(), {}, [{ text: '查资料', reply: previous }]);
  await state.run();
  assert.equal(state.generationCalls, 2);
  assert.equal(state.saved!.details!.length, 8);
});

test('historical failures are not offered as current reusable facts', async () => {
  const previous: AssistantReply = { kind: 'explanation', text: '上次目录查询失败。',
    needs: emptyShoppingNeeds(), cards: [], options: [], details: [
      { title: '数据不可用', text: '上次失败详情', summary: '目录暂不可用。', critical: true },
    ] };
  const state = harness([(input: { knowledge: Array<{ title: string }> }) => {
    assert.ok(!input.knowledge.some(fact => fact.title === '数据不可用'));
    return { answer: { text: '可以重新查询。', evidenceIds: [] } };
  }], '再看看', emptyShoppingNeeds(), {}, [{ text: '查询', reply: previous }]);
  await state.run();
  assert.equal(state.generationCalls, 1);
});

test('a brief conversational reply does not erase the recent query, while a new lookup failure or shopping reply closes it', async () => {
  const query: AssistantReply = { kind: 'explanation', text: '上次查到11条报价。',
    needs: emptyShoppingNeeds(), cards: [], options: [], details: [
      { title: '目录总计', text: '11条报价的完整记录', summary: '有11条报价。', path: '/', group: 'q1' },
      { title: '查询范围', text: '只统计成品号', summary: '类别为成品号。', path: '/', group: 'q1' },
    ] };
  const plain: AssistantReply = { kind: 'explanation', text: '不客气。', needs: emptyShoppingNeeds(), cards: [], options: [] };
  for (const [latest, retain] of [
    [plain, true],
    [{ ...plain, kind: 'no_match', text: '当前没有符合条件的报价。' }, false],
    [{ ...plain, details: [{ title: '数据不可用', text: '查询失败', summary: '查询失败', path: '/', group: 'q1', critical: true }] }, false],
  ] as Array<[AssistantReply, boolean]>) {
    const state = harness([(input: { knowledge: Array<{ title: string }> }) => {
      assert.equal(input.knowledge.some(fact => fact.title === '查询范围'), retain);
      return { answer: { text: '已按可用资料回答。', evidenceIds: [] } };
    }], '再看看刚才的结果', emptyShoppingNeeds(), {}, [{ text: '查报价', reply: query }, { text: '谢谢', reply: latest }]);
    await state.run();
  }
});

test('a new query makes room for its complete evidence after large multi-query artifacts', async () => {
  const catalog: Partial<CatalogService> = {
    getCatalog: async () => ({ total: 5, items: Array.from({ length: 5 }, (_, index) => ({
      id: String(index + 1), standardProductId: String(index + 1), name: '商'.repeat(130) + index,
      platform: 'openai', kind: '会员', productCount: 1, shopCount: 1, minPrice: null, offers: [], tags: [],
    })), platformFacets: [] }),
  };
  const answer = (input: { facts: Array<{ id: string; title: string; group?: string }> }) => {
    const fact = input.facts.find(fact => fact.title === '商品检索范围' && fact.group === 'q1')
      ?? input.facts.find(fact => fact.title === '商品检索范围')!;
    return { answer: { factIds: [fact.id] } };
  };
  const first = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: ['openai', 'anthropic', 'google', 'xai'].map(platform => ({
        tool: 'products', scope: 'catalog', filters: { platform }, evidence: [{ field: 'platform', quote: platform }],
      })) },
    answer,
  ], '查openai anthropic google xai的商品', emptyShoppingNeeds(), catalog);
  await first.run();
  assert.ok(Buffer.byteLength(JSON.stringify(first.saved!.details)) > 20_000);
  const next = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [], detail: true,
      requests: [{ tool: 'products', scope: 'catalog', filters: { platform: 'openai' },
        evidence: [{ field: 'platform', quote: 'openai' }] }] },
    (input: Parameters<typeof answer>[0]) => {
      const current = input.facts.filter(fact => fact.group === 'q1');
      assert.equal(current.length, 7, 'Keep the scope, result count and all five current products');
      for (const group of new Set(input.facts.filter(fact => fact.group?.startsWith('m')).map(fact => fact.group))) {
        assert.equal(input.facts.filter(fact => fact.group === group).length, 7, 'Retain or drop complete historical query groups');
      }
      return answer(input);
    },
  ], '再查openai', emptyShoppingNeeds(), catalog, [{ text: '四个平台', reply: first.saved! }]);
  await next.run();
  assert.equal(next.generationCalls, 2);
  assert.ok(next.saved!.details!.every(detail => detail.group === 'q1'));
  assert.ok(Buffer.byteLength(JSON.stringify(next.saved!.details)) <= ASSISTANT_LIMITS.evidenceMaxBytes);
});

test('filtered counts remain verifiable after the original filter message leaves history', async () => {
  const first = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [], requests: [{
      tool: 'statistics', scope: 'catalog',
      filters: { platform: 'openai', membershipKinds: ['account'], budget: { amount: '80', currency: 'CNY', basis: 'purchase' } },
      evidence: [{ field: 'platform', quote: 'openai' }, { field: 'membershipKinds', quote: '成品号' },
        { field: 'budget', quote: '80元' }],
    }] },
    (input: { facts: Array<{ id: string; title: string }> }) => ({
      answer: { factIds: [input.facts.find(fact => fact.title === '目录总计')!.id] },
    }),
  ], '查openai成品号80元以内数量', emptyShoppingNeeds(), {
    getCatalog: async () => ({ total: 7, offerTotal: 11, items: [], platformFacets: [] }),
  });
  await first.run();
  type FactView = { id: string; title: string; text: string; group?: string };
  for (const planned of [false, true]) for (const prose of [false, true]) {
    const answer = (input: { knowledge?: FactView[]; facts?: FactView[] }) => {
      const facts = input.facts ?? input.knowledge!;
      const total = facts.find(fact => fact.title === '目录总计')!;
      return { answer: prose ? { text: '上次查询共有11条报价。', evidenceIds: [total.id] }
        : { factIds: [total.id] } };
    };
    const next = harness([
      ...(planned ? [{ intent: 'answer', patch: {}, evidence: [], question: null, options: [], detail: prose }] : []),
      answer,
    ], '再说一下刚才的数量', emptyShoppingNeeds(), {}, [{ text: '有多少？', reply: first.saved! }]);
    await next.run();
    const followup = harness([(input: { knowledge: FactView[] }) => {
      const total = input.knowledge.find(fact => fact.title === '目录总计')!;
      const scope = input.knowledge.find(fact => fact.title === '查询范围' && fact.group === total.group)!;
      assert.match(total.text, /11/u);
      assert.match(scope.text, /openai.*成品号.*80(?:\.00)? CNY/u);
      assert.match(scope.text, /2026-10-31/u);
      return { answer: { text: '这些只统计了成品号，不包括租号。', evidenceIds: [scope.id] } };
    }], '这11条包含租号吗？', emptyShoppingNeeds(), {}, [{ text: '再说一下数量', reply: next.saved! }]);
    await followup.run();
    assert.equal(followup.generationCalls, 1);
    assert.deepEqual(followup.saved!.needs, emptyShoppingNeeds());
  }
});

test('only a boolean detail mode is accepted and it cannot authorize changes to shopping needs', () => {
  for (const detail of [true, false]) {
    assert.equal(parseUnderstanding({ intent: 'answer', patch: {}, evidence: [], question: null, options: [], detail }, '说明一下').detail, detail);
  }
  for (const detail of ['true', 1, null, {}, []]) {
    assert.throws(() => parseUnderstanding({ intent: 'answer', patch: {}, evidence: [], question: null, options: [], detail }, '说明一下'), /Invalid assistant/u);
  }
  assert.throws(() => parseUnderstanding({ intent: 'answer', patch: { budget: null },
    evidence: [{ field: 'budget', quote: '说明' }], question: null, options: [], detail: true }, '说明一下'), /consultation patch/u);
});

test('simple catalog totals use only planning and trusted counts on both channels', async () => {
  for (const mode of ['assistant', 'chat'] as const) {
    const state = harness([{ intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'catalog', groupBy: 'total' }] }], '本站有多少报价', emptyShoppingNeeds(), {
      getCatalog: async () => ({ total: 7, offerTotal: 11, items: [], platformFacets: [] }),
      getCoverage: async () => assert.fail('no coverage lookup for simple counts'),
    }, [], undefined, undefined, mode);
    await state.run();
    assert.equal(state.calls, 1);
    assert.match(state.saved!.text, /11/u);
  }
});

test('completed invalid consultation returns only the queried facts without another model call', async () => {
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'catalog', groupBy: 'none' }] },
    { answer: { factIds: ['missing'] } },
  ], '本站有多少报价', emptyShoppingNeeds(), {
    getCatalog: async () => ({ total: 7, offerTotal: 11, items: [], platformFacets: [] }),
    getCoverage: async () => ({ shopCount: 1, productCount: 11 }),
  });
  await state.run();
  assert.equal(state.generationCalls, 2);
  assert.match(state.saved!.text, /回答整理未完成/u);
  assert.match(state.saved!.text, /7/u);
  assert.doesNotMatch(JSON.stringify(state.saved), /9999|private-model-text/u);
  assert.deepEqual(state.saved!.sources?.map(source => source.path), ['/']);
  const event = JSON.parse(state.logs[0]!);
  assert.equal(event.validationReason, 'consultation_unknown_evidence');
  assert.equal(event.recovered, true);
  assert.doesNotMatch(state.logs.join(''), /9999|private-model-text|本站有多少/u);
});

test('invalid casual answers cannot use unrelated guide facts as a successful fallback', async () => {
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: '{{missing}}', evidenceIds: ['missing'] } },
  ], '你好');
  await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
  assert.equal(state.saved, null);
  assert.equal(state.generationCalls, 2);
  assert.equal(JSON.parse(state.logs[0]!).validationReason, 'consultation_unknown_evidence');
});

test('a numeric guide explanation stays natural without fallback or another model call', async () => {
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [], requests: [{ tool: 'knowledge' }] },
    { answer: { text: '成品号已包含订阅保障；短期包括不足25天的商品。', evidenceIds: ['d1', 'd4'] } },
  ], '成品号和短期有什么区别？');
  await state.run();
  assert.equal(state.generationCalls, 2);
  assert.match(state.saved!.text, /成品号/u);
  assert.match(state.saved!.text, /订阅保障/u);
  assert.match(state.saved!.text, /短期/u);
  assert.match(state.saved!.text, /25/u);
  assert.deepEqual(state.saved!.sources?.map(source => source.path), ['/guide']);
  assert.deepEqual(state.logs, []);
});

test('follow-up explanations retain the validated historical query scope without changing shopping needs', async () => {
  const previous: AssistantReply = { kind: 'explanation', text: '已取得历史价格。', cards: [], options: [],
    needs: emptyShoppingNeeds(), details: [
      { title: '价格历史', text: '类别为新手范围，只有成品号、代充，不含共享租号；每日最低价可来自不同报价。' },
      { title: '完整回答', text: '长文不应进入模型上下文。'.repeat(200) },
    ] };
  const state = harness([
    (input: { knowledge: Array<{ title: string; text: string }> }) => {
      assert.equal(input.knowledge.find(fact => fact.title === '价格历史')!.text, previous.details![0]!.text);
      assert.doesNotMatch(JSON.stringify(input), /长文不应进入模型上下文/u);
      return { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
    },
    { answer: { text: '仅凭最低价无法判断具体原因，需要核对实际报价条件。', evidenceIds: [] } },
  ], '怎么这么便宜呢', emptyShoppingNeeds(), {}, [{ text: 'gpt plus 价格走势', reply: previous }]);
  await state.run();
  assert.deepEqual(state.saved!.needs, emptyShoppingNeeds());
  assert.equal(state.generationCalls, 2);
});

test('direct prose cannot change stored needs or persist page defaults', async () => {
  const needs: ShoppingNeeds = { ...emptyShoppingNeeds(),
    budget: { amount: '50', currency: 'CNY', basis: 'purchase' }, membershipKinds: ['account'] };
  const state = harness([{ answer: { text: '预算改成100，类别已经清除。', evidenceIds: [] } }],
    '当前页面筛选：ChatGPT / Codex\n随便聊聊', needs, {
      getProducts: async () => assert.fail('direct prose must not query the catalog'),
    });
  await state.run();
  assert.deepEqual(state.saved!.needs, needs);
  assert.equal(state.saved!.needs.platform, null);
  assert.equal(state.generationCalls, 1);
});

test('answer objects cannot carry shopping-state mutations outside the structured protocol', async () => {
  const answer = { text: '已经修改条件。', evidenceIds: [] };
  for (const output of [{ answer, patch: { budget: null } }, { answer: { ...answer, needs: emptyShoppingNeeds() } }]) {
    const state = harness([output], '你好');
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.saved, null);
    assert.equal(state.generationCalls, 1);
  }
});

test('a terminal answer may include validated non-operational intent metadata, but never an action', async () => {
  const answer = { text: '成品号用商家的账号，代充用你自己的账号。', evidenceIds: [] };
  const metadata = { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
  const state = harness([{ ...metadata, answer }], '成品号和代充有什么区别？');
  await state.run();
  assert.equal(state.saved!.text, answer.text);
  assert.equal(state.generationCalls, 1);
  for (const extra of [
    { intent: 'recommend' },
    { requests: [{ tool: 'knowledge' }] },
    { patch: { budget: null }, evidence: [{ field: 'budget', quote: '取消预算' }] },
    { extra: 'unknown' },
  ]) {
    const invalid = harness([{ ...metadata, ...extra, answer }], '取消预算');
    await assert.rejects(invalid.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(invalid.saved, null);
  }
});

test('knowledge and retained query scope share the context budget without importing full answer details', async () => {
  const history = Array.from({ length: 6 }, (_, index) => ({
    text: `上一轮${index}`,
    reply: { kind: 'explanation' as const, text: '已有查询结果。', cards: [], options: [], needs: emptyShoppingNeeds(),
      details: [{ title: '价格历史', text: `范围${index}：${'经核实条件'.repeat(600)}` },
        { title: '完整回答', text: 'not-for-model'.repeat(250) }] },
  }));
  const state = harness([(input: { knowledge: Array<{ title: string; text: string }> },
    messages: Parameters<StreamingCall>[0]['messages']) => {
    assert.ok(input.knowledge.length);
    assert.equal(messages.at(-4)!.content, history.at(-1)!.text);
    assert.ok(input.knowledge.some(fact => fact.title === '价格历史' && fact.text.startsWith('范围5')));
    assert.ok(Buffer.byteLength(JSON.stringify(input)) <= ASSISTANT_LIMITS.contextMaxBytes);
    assert.doesNotMatch(JSON.stringify(input), /not-for-model/u);
    return { answer: { text: '已按最近查询的范围说明。', evidenceIds: [] } };
  }], '继续说明', emptyShoppingNeeds(), {}, history);
  await state.run();
  assert.equal(state.generationCalls, 1);
});

test('failed data lookup reports its actual failure without asking the model to invent a result', async () => {
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'catalog', groupBy: 'none' }] },
    { answer: { text: '{{missing}}', evidenceIds: ['missing'] } },
  ], '本站有多少报价', emptyShoppingNeeds(), {
    getCatalog: async () => { throw new Error('unavailable'); },
  });
  await state.run();
  assert.match(state.saved!.text, /暂时不可用/u);
  assert.doesNotMatch(state.saved!.text, /missing|条报价/u);
  assert.equal(state.generationCalls, 1);
});

test('invalid recommendation selection falls back to admitted quotes without keeping model content', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: [{ productId: 'private-model-text', evidenceIds: ['fake'] }] },
  ], '继续推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.equal(state.generationCalls, 2);
  assert.match(state.saved!.text, /回答整理未完成/u);
  assert.equal(state.saved!.cards[0]!.productId, fixture.offer.productId);
  assert.equal(state.saved!.cards[0]!.price, fixture.offer.price);
  assert.doesNotMatch(JSON.stringify(state.saved), /private-model-text|fake/u);
  assert.equal(JSON.parse(state.logs[0]!).recovered, true);
});

test('ordinary recommendations preserve a natural answer grounded in the selected quote without an extra call', async () => {
  const fixture = shoppingFixture();
  const text = '这条30元的代充可以先看，使用期一个月，需要已验证的手机号。';
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      const candidate = input.candidates[0]!;
      return { selections: [{ productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id] }],
        answer: { text, evidenceIds: [candidate.evidence[0]!.id] } };
    },
  ], '你帮我选', fixture.needs, fixture.catalog);
  await state.run();
  assert.equal(state.saved!.text, text);
  assert.deepEqual(state.saved!.messages, [text]);
  assert.equal(state.saved!.cards[0]!.price, '30.00');
  assert.equal(state.generationCalls, 2);
  assert.deepEqual(state.logs, []);
});

test('quote evidence carries decision facts while cards own the common verification reminder', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string; text: string }> }> }) => {
      const candidate = input.candidates[0]!;
      const text = candidate.evidence.map(fact => fact.text).join('\n');
      assert.match(text, /参考价.*30\.00 CNY/u);
      assert.match(text, /结算数量.*1.*件/u);
      assert.match(text, /2026-10-31.*采集时库存/u);
      assert.doesNotMatch(text, /请向商家确认|实际价格以商家为准/u);
      return { selections: [{ productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id] }],
        answer: { text: '可以先看这条，具体条件见报价。', evidenceIds: [] } };
    },
  ], '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.match(state.saved!.cards[0]!.caveats.join(''), /报价|价格/u);
  assert.match(state.saved!.cards[0]!.caveats.join(''), /商家/u);
});
test('recommendation prose is corrected and independently approved before persistence', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
      answer: { text: '这条现在有货，马上就能用。', evidenceIds: [] },
    }),
  ], '请推荐', fixture.needs, fixture.catalog, [], undefined, [
    (input: { review: { draft: string; allowCorrection: boolean; quotes: unknown[] } }) => {
      assert.equal(input.review.draft, '这条现在有货，马上就能用。');
      assert.equal(input.review.allowCorrection, true);
      assert.equal(input.review.quotes.length, 1);
      assert.equal(state.saved, null);
      return { supported: false, feedback: '采集库存不支持当前有货或即时交付。',
        correction: { text: '这条采集时有货，现在能否买还要问商家。', evidenceIds: [] } };
    },
    (input: { review: { draft: string; allowCorrection: boolean } }) => {
      assert.equal(input.review.draft, '这条采集时有货，现在能否买还要问商家。');
      assert.equal(input.review.allowCorrection, false);
      assert.equal(state.saved, null);
      return { supported: true, feedback: '', correction: null };
    },
  ]);
  await state.run();
  assert.equal(state.calls, 4);
  assert.equal(state.reserved, 4);
  assert.equal(state.saved!.text, '这条采集时有货，现在能否买还要问商家。');
  assert.equal(state.saved!.cards[0]!.productId, fixture.offer.productId);
  assert.equal(state.logs.length, 0);
});

test('a second rejected review returns only the explicit safe fallback and validated cards', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
      answer: { text: '原始未通过正文', evidenceIds: [] },
    }),
  ], '请推荐', fixture.needs, fixture.catalog, [], undefined, [
    { supported: false, feedback: '需更正。', correction: { text: '修正仍未通过正文', evidenceIds: [] } },
    { supported: false, feedback: '修正仍有错误。', correction: null },
  ]);
  await state.run();
  assert.equal(state.calls, 4);
  assert.match(state.saved!.text, /回答整理未完成/u);
  assert.doesNotMatch(JSON.stringify(state.saved), /原始未通过正文|修正仍未通过正文/u);
  assert.equal(JSON.parse(state.logs[0]!).validationReason, 'consultation_review_rejected');
});

test('a planned follow-up reviews historical quote records without treating the old assistant prose as evidence', async () => {
  const fixture = shoppingFixture();
  const initial = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
      answer: { text: '旧回复不能证明现在有货。', evidenceIds: [] },
    }),
  ], '查报价', fixture.needs, fixture.catalog);
  await initial.run();
  const bypass = harness([
    { answer: { text: '直接复用旧报价。', evidenceIds: [] } },
  ], '再查一下', fixture.needs, fixture.catalog, [{ text: '查报价', reply: initial.saved! }]);
  await assert.rejects(bypass.run(), { validationReason: 'terminal_answer_schema' });
  assert.equal(bypass.saved, null);
  assert.equal(bypass.calls, 1);
  const next = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: '现在有货。', evidenceIds: [] } },
  ], '现在还有吗', fixture.needs, fixture.catalog, [{ text: '查报价', reply: initial.saved! }], undefined, [
    (input: { review: { previousQuotes: AssistantReply['cards']; quotes: unknown[] }; history?: unknown }) => {
      assert.equal(input.history, undefined);
      assert.equal(input.review.quotes.length, 0, 'No current catalog lookup was performed');
      assert.equal(input.review.previousQuotes[0]!.productId, fixture.offer.productId);
      assert.ok(input.review.previousQuotes[0]!.capturedAt);
      assert.doesNotMatch(JSON.stringify(input.review), /旧回复不能证明/u);
      return { supported: false, feedback: '历史快照不能证明当前库存。',
        correction: { text: '只有之前的采集记录，现在是否有货还没核实。', evidenceIds: [] } };
    },
    { supported: true, feedback: '', correction: null },
  ]);
  await next.run();
  assert.equal(next.calls, 4);
  assert.equal(next.reviewCalls, 2);
  assert.equal(next.saved!.text, '只有之前的采集记录，现在是否有货还没核实。');
});

test('a tool-assisted recommendation reserves its last request for review and cannot repair without verification', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [], requests: [{ tool: 'knowledge' }] },
    { requests: [{ tool: 'statistics', scope: 'catalog' }] },
    (input: { toolsAllowed: boolean; candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      assert.equal(input.toolsAllowed, false);
      return { selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
        answer: { text: '未经复核的保证', evidenceIds: [] } };
    },
  ], '推荐并查统计', fixture.needs, {
    ...fixture.catalog,
    getCatalog: async () => ({ total: 1, offerTotal: 1, items: [], platformFacets: [] }),
    getCoverage: async () => ({ shopCount: 1, productCount: 1 }),
  }, [], undefined, [
    (input: { review: { allowCorrection: boolean } }) => {
      assert.equal(input.review.allowCorrection, false);
      return { supported: false, feedback: '保证无依据。', correction: null };
    },
  ]);
  await state.run();
  assert.equal(state.calls, ASSISTANT_LIMITS.requestsMax);
  assert.equal(state.reviewCalls, 1);
  assert.doesNotMatch(JSON.stringify(state.saved), /未经复核的保证/u);
  assert.match(state.saved!.text, /回答整理未完成/u);
  assert.equal(state.saved!.cards[0]!.productId, fixture.offer.productId);
});

test('a first-turn product claim cannot bypass review because shopping needs are empty', async () => {
  const state = harness([
    { answer: { text: 'ChatGPT Plus现在有货，8元，付款后马上可用。', evidenceIds: [] } },
  ], 'ChatGPT Plus现在可以买了吗？', emptyShoppingNeeds(), {}, [], undefined, [
    { supported: false, feedback: '没有对应报价或实时库存依据。',
      correction: { text: '还没有查到对应报价，当前库存和交付时间都未核实。', evidenceIds: [] } },
    { supported: true, feedback: '', correction: null },
  ]);
  await state.run();
  assert.equal(state.calls, 3);
  assert.equal(state.reviewCalls, 2);
  assert.equal(state.saved!.text, '还没有查到对应报价，当前库存和交付时间都未核实。');
});

test('chat can fill its missing product from the previous user topic without inventing current-turn evidence', async () => {
  const fixture = shoppingFixture();
  const history: Array<{ text: string; reply: AssistantReply }> = [{
    text: 'Claude Pro价格走势', reply: { kind: 'explanation', text: '价格记录查到了。',
      needs: emptyShoppingNeeds(), cards: [], options: [] },
  }];
  const bad = { intent: 'recommend', patch: { product: 'Claude Pro', preferences: ['lower_price'] },
    evidence: [{ field: 'product', quote: 'Claude Pro' }, { field: 'preferences', quote: '便宜' }],
    question: null, options: [] };
  let reads = 0;
  const state = harness([
    bad,
    (input: { candidates: Array<{ productId: string }> }) => ({
      selections: [{ productId: input.candidates[0]!.productId }],
      answer: { messages: ['可以先看这条采集报价。'] },
    }),
  ], '喜欢便宜的，该买哪条', emptyShoppingNeeds(), {
    ...fixture.catalog, getReferenceOffers: async query => { reads++; return fixture.catalog.getReferenceOffers!(query); },
  }, history, undefined, undefined, 'chat');
  await state.run();
  assert.equal(state.calls, 3);
  assert.equal(state.reviewCalls, 1);
  assert.ok(reads > 0);
  assert.deepEqual(state.saved!.needs.preferences, ['lower_price']);
  assert.equal(state.saved!.needs.product, 'Claude Pro');
});

test('a corrected chat plan cannot repeat the historical quote or invent a fifth request', async () => {
  const history: Array<{ text: string; reply: AssistantReply }> = [{
    text: '便宜的Claude Pro', reply: { kind: 'explanation', text: '在聊这个商品。',
      needs: emptyShoppingNeeds(), cards: [], options: [] },
  }];
  const bad = { intent: 'recommend', patch: { preferences: ['lower_price'] },
    evidence: [{ field: 'preferences', quote: '便宜' }], question: null, options: [] };
  const state = harness([bad, bad], '帮我查', emptyShoppingNeeds(), {
    getProducts: async () => assert.fail('Invalid plan must not query'),
  }, history, undefined, undefined, 'chat');
  await assert.rejects(state.run(), { validationReason: 'understanding_evidence_quote' });
  assert.equal(state.calls, 2);
  assert.equal(state.saved, null);
});

test('historical identity cannot change an already selected product or use assistant/background prose', async () => {
  const bad = { intent: 'recommend', patch: { product: 'Claude Pro' },
    evidence: [{ field: 'product', quote: 'Claude Pro' }], question: null, options: [] };
  for (const knownProduct of [false, true]) {
    const history: Array<{ text: string; reply: AssistantReply }> = [{
      text: knownProduct ? 'Claude Pro' : '你好',
      reply: { kind: 'explanation', text: 'Claude Pro', needs: emptyShoppingNeeds(), cards: [], options: [] },
    }];
    const needs = { ...emptyShoppingNeeds(), ...(knownProduct ? { product: 'ChatGPT Plus' } : {}) };
    const state = harness([bad, bad], '帮我查', needs, {
      getProducts: async () => assert.fail('Untrusted or conflicting historical identity must not query'),
    }, history, [{ speaker: 'member', text: 'Claude Pro' }], undefined, 'chat');
    await assert.rejects(state.run(), { validationReason: 'understanding_evidence_quote' });
    assert.equal(state.calls, knownProduct ? 2 : 1);
    assert.equal(state.saved, null);
  }
});

test('chat cannot restore a cleared product from an older user quote or the clearing message', async () => {
  const product = 'ChatGPT Plus';
  const history: Array<{ text: string; reply: AssistantReply }> = [
    { text: product, reply: { kind: 'explanation', text: '查到了。', needs: { ...emptyShoppingNeeds(), product }, cards: [], options: [] } },
    { text: `取消${product}的商品限定`, reply: { kind: 'explanation', text: '已清除。', needs: emptyShoppingNeeds(), cards: [], options: [] } },
  ];
  const plan = { intent: 'recommend', patch: { product }, evidence: [{ field: 'product', quote: product }],
    question: null, options: [] };
  const state = harness([plan, plan], '找便宜的', emptyShoppingNeeds(), {
    getProducts: async () => assert.fail('A cleared identity must not return from history'),
  }, history, undefined, undefined, 'chat');
  await assert.rejects(state.run(), { validationReason: 'understanding_evidence_quote' });
  assert.equal(state.saved, null);
});

test('a clearing message at the start of the history window cannot restore an earlier identity', async () => {
  const product = 'ChatGPT Plus';
  const history: Array<{ text: string; reply: AssistantReply }> = Array.from({ length: 6 }, (_, index) => ({
    text: index ? '只是聊一下' : `取消${product}的商品限定`,
    reply: { kind: 'explanation', text: '好的。', needs: { ...emptyShoppingNeeds(), product: null }, cards: [], options: [] },
  }));
  const plan = { intent: 'recommend', patch: { product }, evidence: [{ field: 'product', quote: product }],
    question: null, options: [] };
  const state = harness([plan, plan], '找便宜的', emptyShoppingNeeds(), {
    getProducts: async () => assert.fail('The window boundary must preserve an established clearing'),
  }, history, undefined, undefined, 'chat');
  const read = state.repository.readTurnContext;
  state.repository.readTurnContext = async (...args) => ({
    ...await read(...args), historyBaseNeeds: { ...emptyShoppingNeeds(), product },
  });
  await assert.rejects(state.run(), { validationReason: 'understanding_evidence_quote' });
  assert.equal(state.saved, null);
});

test('approved prose citations take priority over unrelated default quote snapshots', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ evidence: Array<{ id: string }> }> }) => ({
      answer: { text: '30元那条比45元那条便宜。',
        evidenceIds: [input.candidates[0]!.evidence[0]!.id, input.candidates[3]!.evidence[0]!.id] },
    }),
  ], '比较一下报价', fixture.needs, { ...fixture.catalog, getReferenceOffers: async () =>
    [30, 35, 40, 45].map((price, index) => ({ ...fixture.offer, productId: String(index + 10), price: `${price}.00` })),
  }, [], undefined, undefined, 'chat');
  await state.run();
  assert.equal(state.saved!.text, '30元那条比45元那条便宜。');
  assert.equal(state.saved!.cards[0]!.price, '30.00');
  assert.ok(state.saved!.cards.some(card => card.price === '45.00'));
  assert.ok(state.saved!.cards.length <= 3);
});

test('chat accepts a complete natural recommendation without requiring hidden website card selections', async () => {
  const fixture = shoppingFixture();
  const text = '这次查到的报价是30元，可以先看看这款。';
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    text,
  ], '查报价', fixture.needs, fixture.catalog, [], undefined, [
    (input: { review: { draft: string; quotes: unknown[] } }) => {
      assert.equal(input.review.draft, text);
      assert.ok(input.review.quotes.length > 0);
      return { supported: true, feedback: '', correction: null };
    },
  ], 'chat');
  await state.run();
  assert.equal(state.saved!.text, text);
  assert.equal(state.reviewCalls, 1);
  assert.equal(state.saved!.cards[0]!.productId, fixture.offer.productId);
  assert.equal(state.calls, 3);
});

test('clarification questions and their choices cannot bypass factual review', async () => {
  for (const responseMode of ['assistant', 'chat'] as const) {
    const state = harness([
      { intent: 'clarify', patch: {}, evidence: [], question: '现在有货，8元，付款后马上可用，要买吗？', options: ['8元现货'] },
    ], '看看报价', emptyShoppingNeeds(), {}, [], undefined, [
      (input: { review: { draft: string; draftOptions: string[] } }) => {
        assert.match(input.review.draft, /现在有货/u);
        assert.deepEqual(input.review.draftOptions, ['8元现货']);
        return { supported: false, feedback: '问题和选项中的价格库存无依据。',
          correction: { text: '你想查哪个商品？' } };
      },
      { supported: true, feedback: '', correction: null },
    ], responseMode);
    await state.run();
    assert.equal(state.calls, 3);
    assert.equal(state.saved!.text, '你想查哪个商品？');
    assert.deepEqual(state.saved!.options, []);
    assert.doesNotMatch(JSON.stringify(state.saved), /8元|马上可用/u);
  }
});

test('chat mode generates and reviews complete natural messages without referring to website cards', async () => {
  const fixture = shoppingFixture();
  const messages = ['便宜优先，可以先看这条30元的报价。', '这是采集时的价格，具体交付条件还要核对。'];
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> },
      frames: Parameters<StreamingCall>[0]['messages']) => {
      assert.match(String(frames[0]!.content), /社交聊天/u);
      assert.doesNotMatch(String(frames[0]!.content), /完整报价仍由卡片展示/u);
      assert.doesNotMatch(String(frames[0]!.content), /尽量选满3个/u);
      return { selections: [{ productId: input.candidates[0]!.productId }],
        answer: { messages } };
    },
  ], '便宜的有哪些', fixture.needs, fixture.catalog, [], undefined, [
    (input: { review: { responseMode: string; draftMessages: string[] } }) => {
      assert.equal(input.review.responseMode, 'chat');
      assert.deepEqual(input.review.draftMessages, messages);
      return { supported: true, feedback: '', correction: null };
    },
  ], 'chat');
  await state.run();
  assert.deepEqual(state.saved!.messages, messages);
  assert.equal(state.saved!.cards.length, 1, 'Internal quote records remain available for later facts');
  assert.equal(state.calls, 3);
});

test('chat quote selection omits card reasons but still enforces candidate identity and supplied references', () => {
  const fixture = shoppingFixture();
  const candidate = { standardProduct: { id: '42', name: 'Claude Pro', platform: 'anthropic', kind: '订阅' },
    offer: fixture.offer, capabilityEvidence: [] };
  const value = { selections: [{ productId: fixture.offer.productId }] };
  assert.equal(parseExplanation(value, [candidate], false, false)[0]!.productId, fixture.offer.productId);
  assert.throws(() => parseExplanation(value, [candidate]), { validationReason: 'selection_schema' });
  for (const entry of [
    { productId: '999' }, { productId: fixture.offer.productId, evidenceIds: ['unknown'] },
    { productId: fixture.offer.productId, evidenceIds: null },
    { productId: fixture.offer.productId, evidenceIds: [] },
    { productId: fixture.offer.productId, patch: {} },
  ]) assert.throws(() => parseExplanation({ selections: [entry] }, [candidate], false, false), /MODEL_INVALID_RESPONSE/u);
  assert.throws(() => parseExplanation({ selections: [value.selections[0], value.selections[0]] }, [candidate], false, false),
    { validationReason: 'duplicate_product' });
});

test('chat may compare a queried alternative without needing a separate selected website card', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({
      selections: [{ productId: input.candidates[0]!.productId }],
      answer: { messages: ['这次查到的两条，30元的比35元的便宜。'],
        evidenceIds: [input.candidates[0]!.evidence[0]!.id, input.candidates[1]!.evidence[0]!.id] },
    }),
  ], '比较一下报价', fixture.needs, { ...fixture.catalog, getReferenceOffers: async () => [
    fixture.offer, { ...fixture.offer, productId: '10', price: '35.00' },
  ] }, [], undefined, [
    (input: { review: { quotes: unknown[] } }) => {
      assert.equal(input.review.quotes.length, 2);
      return { supported: true, feedback: '', correction: null };
    },
  ], 'chat');
  await state.run();
  assert.equal(state.saved!.text, '这次查到的两条，30元的比35元的便宜。');
  assert.equal(state.reviewCalls, 1);
  assert.equal(state.saved!.cards.length, 2, 'Retain quoted alternatives internally for later questions');
});

test('chat retains alternatives cited by the approved correction for the next turn', async () => {
  const fixture = shoppingFixture();
  let evidenceIds: string[] = [];
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      evidenceIds = input.candidates.map(candidate => candidate.evidence[0]!.id);
      return { selections: [{ productId: input.candidates[0]!.productId }],
        answer: { text: '这条30元，现在有货。', evidenceIds: [evidenceIds[0]] } };
    },
  ], '比较一下报价', fixture.needs, { ...fixture.catalog, getReferenceOffers: async () => [
    fixture.offer, { ...fixture.offer, productId: '10', price: '35.00' },
  ] }, [], undefined, [
    () => ({ supported: false, feedback: '没有实时库存依据，改为本次价格比较。',
      correction: { text: '这次查到的两条，30元的比35元的便宜。', evidenceIds } }),
    { supported: true, feedback: '', correction: null },
  ], 'chat');
  await state.run();
  assert.equal(state.saved!.cards.length, 2);
  assert.equal(state.calls, 4);
  const next = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    (input: { previousQuotes: AssistantReply['cards'] }) => {
      assert.deepEqual(input.previousQuotes.map(quote => quote.price), ['30.00', '35.00']);
      return { answer: { text: '贵的那条是35元。' } };
    },
  ], '贵的那条多少钱', fixture.needs, fixture.catalog,
  [{ text: '比较一下报价', reply: state.saved! }], undefined, undefined, 'chat');
  await next.run();
  assert.equal(next.saved!.text, '贵的那条是35元。');
});

test('chat detail requests do not turn a long report into mechanically split messages', async () => {
  const messages = ['先看账号是否符合代充条件。', '再问清交付时间、实付价格，以及出问题怎么处理。'];
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [], detail: true, requests: [{ tool: 'knowledge' }] },
    { answer: { text: '核对各项条件。'.repeat(35) } },
  ], '详细说说', emptyShoppingNeeds(), {}, [], undefined, [
    (input: { review: { responseMode: string; formatValid: boolean } }) => {
      assert.equal(input.review.responseMode, 'chat');
      assert.equal(input.review.formatValid, false);
      return { supported: false, feedback: '长文不适合聊天。', correction: { messages } };
    },
    { supported: true, feedback: '', correction: null },
  ], 'chat');
  await state.run();
  assert.deepEqual(state.saved!.messages, messages);
  assert.equal(state.calls, 4);
  assert.ok(!state.saved!.details?.some(detail => detail.title === '完整回答'));
});

test('planned quote consultation gives generation the same bounded historical quote facts as review', async () => {
  const fixture = shoppingFixture();
  fixture.offer.tags.push({ name: 'subscription_warranty', value: '质保 17 天' });
  const initial = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
      answer: { text: '这条报价已经查到了。' },
    }),
  ], '查报价', fixture.needs, fixture.catalog);
  await initial.run();
  let visible: AssistantReply['cards'] | undefined;
  const next = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    (input: { previousQuotes: AssistantReply['cards'] }) => {
      assert.match(JSON.stringify(input.previousQuotes), /质保 17 天/u);
      visible = input.previousQuotes;
      return { answer: { text: '那条写的是17天订阅质保。' } };
    },
  ], '刚才那条订阅保障几天', fixture.needs, fixture.catalog,
  [{ text: '查报价', reply: initial.saved! }], undefined, [
    (input: { review: { previousQuotes: AssistantReply['cards'] } }) => {
      assert.deepEqual(input.review.previousQuotes, visible);
      return { supported: true, feedback: '', correction: null };
    },
  ]);
  await next.run();
  assert.equal(next.saved!.text, '那条写的是17天订阅质保。');
  assert.equal(next.calls, 3);
});

test('chat merchant followups plan without response instructions and then answer from the saved quote', async () => {
  const fixture = shoppingFixture();
  fixture.offer.shop = '夏天的风';
  const initial = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: '一个月的账号30元。' }, selections: [{ productId: fixture.offer.productId, evidenceIds: ['c1e1'] }] },
  ], '查报价', fixture.needs, fixture.catalog);
  await initial.run();
  const next = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    (input: { previousQuotes: AssistantReply['cards'] }) => {
      assert.equal(input.previousQuotes[0]!.offer!.shop, '夏天的风');
      return { answer: { text: '那是卖账号的店名。' } };
    },
  ], '夏天的风是什么', fixture.needs, {
    getProducts: async () => assert.fail('A merchant-name explanation does not need a fresh product query'),
  }, [{ text: '查报价', reply: initial.saved! }], undefined, undefined, 'chat');
  await next.run();
  assert.equal(next.saved!.text, '那是卖账号的店名。');
  assert.equal(next.calls, 3);
  assert.doesNotMatch(next.prompts[0]!, /可直接回答|概念和闲聊用自然正文|用户可见表达|当前输出用于社交聊天/u);
  assert.match(next.prompts[1]!, /用户可见表达/u);
  assert.doesNotMatch(next.prompts[2]!, /用户可见表达/u, 'Review must follow its own protocol, not final-response instructions');
});

test('ordinary chat price answers have a small content budget and retain only an independently approved short correction', async () => {
  const fixture = shoppingFixture();
  const brief = '买一个月的现成账号，这里查到的是30元。';
  const long = '这款成品号报价是30元，使用期限为30天。'.repeat(4);
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: long } },
  ], '最近什么价格', fixture.needs, fixture.catalog, [], undefined, [
    (input: { review: { maxChars: number; draft: string } }) => {
      assert.equal(input.review.maxChars, 60);
      assert.equal(input.review.draft, long);
      return { supported: false, feedback: '重复且冗长，只需要价位。', correction: { text: brief } };
    },
    { supported: true, feedback: '', correction: null },
  ], 'chat');
  await state.run();
  assert.equal(state.saved!.text, brief);
  assert.equal(state.calls, 4);
});

test('a verified shop identity can answer directly without adding product terms or another model call', async () => {
  const fixture = shoppingFixture();
  fixture.offer.shop = '夏天的风';
  const initial = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: '这条报价30元。' }, selections: [{ productId: fixture.offer.productId, evidenceIds: ['c1e1'] }] },
  ], '查报价', fixture.needs, fixture.catalog);
  await initial.run();
  const next = harness([{
    intent: 'answer', patch: {}, evidence: [], question: null, options: [],
    answerScope: { kind: 'shop_identity', name: '夏天的风' },
  }], '夏天的风是什么', initial.saved!.needs, {
    getProducts: async () => assert.fail('Known identity needs no lookup'),
  }, [{ text: '查报价', reply: initial.saved! }], undefined, undefined, 'chat');
  await next.run();
  assert.match(next.saved!.text, /店名|店铺的名字/u);
  assert.ok(next.saved!.text.length <= 20);
  assert.doesNotMatch(next.saved!.text, /\d|质保|期限|成品号/u);
  assert.equal(next.calls, 1);
  assert.equal(next.reviewCalls, 0, 'This is a verified program fact, not unchecked model prose');
  assert.deepEqual(next.saved!.needs, initial.saved!.needs);
});

test('price overview supplies one relevant example and never changes the user period or exposes old merchant prose', async () => {
  const fixture = shoppingFixture();
  fixture.needs.product = 'Claude Pro';
  const old: AssistantReply = { kind: 'explanation', text: '旧店报价999元，质保很多天。',
    needs: fixture.needs, options: [], cards: [] };
  const state = harness([
    { intent: 'quote', patch: {}, evidence: [], question: null, options: [], answerScope: [{ kind: 'price_overview' }] },
    (input: { candidates: Array<{ source: { shop?: string; name: string } }>; sampleOnly: boolean; previousQuotes: unknown[] },
      frames: Parameters<StreamingCall>[0]['messages']) => {
      assert.equal(input.candidates.length, 1);
      assert.equal(input.candidates[0]!.source.shop, undefined);
      assert.equal(input.candidates[0]!.source.name, fixture.offer.name);
      assert.equal(input.sampleOnly, true);
      assert.deepEqual(input.previousQuotes, []);
      assert.equal(frames.length, 3);
      assert.doesNotMatch(String(frames[0]!.content), /正文用商家名区分报价|从中选最多3个互补报价/u);
      return { answer: { text: '给自己的账号开一个月会员，查到的报价是30元。' } };
    },
  ], '最近什么价', fixture.needs, { ...fixture.catalog, getReferenceOffers: async () => [
    { ...fixture.offer, productId: '10', name: 'Pro 年卡', price: '300.00', tags: [{ name: 'duration', value: 365 }] },
    fixture.offer,
  ] }, [{ text: '之前的价', reply: old }], undefined, undefined, 'chat');
  await state.run();
  assert.equal(state.saved!.cards.length, 1);
  assert.equal(state.saved!.cards[0]!.price, '30.00');
  assert.deepEqual(state.saved!.needs.requiredTags, []);
  assert.equal(state.calls, 3);
});

test('a completed selection without its natural answer is an explicit fallback rather than a successful template', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { selections: [{ productId: fixture.offer.productId, evidenceIds: ['c1e1'] }] },
  ], '继续推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.match(state.saved!.text, /回答整理未完成/u);
  assert.equal(state.saved!.cards[0]!.productId, fixture.offer.productId);
  assert.equal(state.generationCalls, 2);
  assert.equal(JSON.parse(state.logs[0]!).recovered, true);
});

test('price enquiries use temporary period filters and preserve permanent needs across annual and monthly followups', async () => {
  const fixture = shoppingFixture();
  const needs = { ...fixture.needs, product: 'Claude Pro', platform: 'anthropic',
    requiredTags: [{ name: 'region', value: 'us' }, { name: 'duration', value: 30 }] };
  fixture.offer.tags.push({ name: 'region', value: 'us' });
  const annual = { ...fixture.offer, productId: '10', name: 'Pro 年卡', price: '300.00',
    tags: [{ name: 'region', value: 'us' }, { name: 'duration', value: 365 }] };
  const wrongRegion = { ...annual, productId: '11', price: '1.00',
    tags: [{ name: 'region', value: 'tr' }, { name: 'duration', value: 365 }] };
  const history: Array<{ text: string; reply: AssistantReply }> = [];
  for (const [text, days, offer] of [
    ['年卡呢', 365, annual], ['月卡呢', 30, fixture.offer], ['改成年卡呢', 365, annual],
  ] as const) {
    const state = harness([
      { intent: 'quote', patch: { requiredTags: [{ name: 'duration', value: days }] },
        evidence: [{ field: 'requiredTags', quote: text }], question: null, options: [],
        answerScope: { kind: 'price_overview' } },
      (input: { candidates: Array<{ productId: string }> }) => {
        assert.deepEqual(input.candidates.map(item => item.productId), [offer.productId]);
        return { answer: { text: `${days === 365 ? '一年' : '一个月'}的报价是${offer.price}元。` } };
      },
    ], text, needs, { ...fixture.catalog, getReferenceOffers: async () => [wrongRegion, annual, fixture.offer] },
    history, undefined, undefined, 'chat');
    await state.run();
    assert.equal(state.saved!.kind, 'explanation', 'A price enquiry must not become a requirements confirmation');
    assert.equal(state.saved!.cards[0]!.productId, offer.productId);
    assert.deepEqual(state.saved!.needs, needs);
    assert.equal(state.calls, 3);
    history.push({ text, reply: state.saved! });
  }
});

test('a price enquiry remembers the product topic without persisting temporary purchase conditions', async () => {
  const fixture = shoppingFixture();
  const needs = emptyShoppingNeeds();
  const previous: AssistantReply = { kind: 'explanation', text: '一个月约30元。', needs, cards: [], options: [] };
  const state = harness([
    { intent: 'quote', patch: { product: 'Claude Pro' },
      evidence: [{ field: 'product', quote: 'Claude Pro' }], question: null, options: [],
      answerScope: { kind: 'price_overview' } },
    { answer: { text: '查到一个月的报价是30元。' } },
  ], '再查一下', needs, fixture.catalog, [{ text: 'Claude Pro什么价格', reply: previous }],
  undefined, undefined, 'chat');
  await state.run();
  const topic = { ...needs, product: 'Claude Pro' };
  assert.deepEqual(state.saved!.needs, topic);
  assert.equal(state.saved!.cards.length, 1);
  assert.equal(state.calls, 3);
  const followup = harness([
    { intent: 'quote', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: '查到一个月的报价是30元。' } },
  ], '再查一下', state.saved!.needs, fixture.catalog,
  [{ text: '再查一下', reply: state.saved! }], undefined, undefined, 'chat');
  await followup.run();
  assert.equal(followup.saved!.kind, 'explanation');
  assert.equal(followup.saved!.cards.length, 1);
  assert.deepEqual(followup.saved!.needs, topic);
  assert.equal(followup.calls, 3);
});

test('invalid period types get one bounded plan correction and still require independent answer review', async () => {
  const fixture = shoppingFixture();
  const needs = { ...fixture.needs, product: 'Claude Pro' };
  const annual = { ...fixture.offer, name: 'Pro 年卡', price: '300.00', tags: [{ name: 'duration', value: 365 }] };
  const badPlan = { intent: 'quote', patch: { requiredTags: [{ name: 'duration', value: '365天' }] },
    evidence: [{ field: 'requiredTags', quote: '年卡' }], question: null, options: [] };
  const plan = { ...badPlan, patch: { requiredTags: [{ name: 'duration', value: 365 }] } };
  const numeric = harness([{ ...plan, patch: { requiredTags: [{ name: 'duration', value: '365' }] } },
    { answer: { text: '查到一年的报价是300元。' } }], '年卡呢', needs,
    { ...fixture.catalog, getReferenceOffers: async () => [annual] }, [], undefined, undefined, 'chat');
  await numeric.run();
  assert.equal(numeric.calls, 3);
  assert.equal(numeric.saved!.cards[0]!.price, '300.00');
  const state = harness([badPlan, plan, { answer: { text: '查到一年的报价是300元。' } }],
    '年卡呢', needs, { ...fixture.catalog, getReferenceOffers: async () => [annual] }, [],
    undefined, undefined, 'chat');
  await state.run();
  assert.equal(state.saved!.cards[0]!.price, '300.00');
  assert.deepEqual(state.saved!.needs, needs);
  assert.equal(state.calls, 4);
  assert.equal(state.reviewCalls, 1);
  assert.deepEqual(state.responseFormats, [
    { type: 'json_object' }, { type: 'json_object' }, undefined, { type: 'json_object' },
  ]);
  assert.match(state.prompts[1]!, /标签类型校验/u);
  for (const corrected of [badPlan, { ...plan, evidence: [{ field: 'requiredTags', quote: '编造原文' }] }]) {
    const invalid = harness([badPlan, corrected], '年卡呢', needs, {}, [], undefined, undefined, 'chat');
    await assert.rejects(invalid.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(invalid.calls, 2, 'A failed correction cannot request a second correction');
    assert.equal(invalid.saved, null);
  }
});

test('price enquiries cannot clear the known product topic with null patches', async () => {
  const fixture = shoppingFixture();
  const needs = { ...fixture.needs, platform: 'anthropic', product: 'Claude Pro' };
  for (const patch of [{ product: null }, { platform: null }, { product: null, platform: null }]) {
    const state = harness([
      { intent: 'quote', patch, evidence: Object.keys(patch).map(field => ({ field, quote: '再查一下' })),
        question: null, options: [] },
      { answer: { text: '查到一个月的报价是30元。' } },
    ], '再查一下', needs, fixture.catalog, [], undefined, undefined, 'chat');
    await state.run();
    assert.equal(state.saved!.kind, 'explanation');
    assert.equal(state.saved!.cards.length, 1);
    assert.deepEqual(state.saved!.needs, needs);
    assert.equal(state.calls, 3);
  }
});

test('unknown or product-like shop names do not qualify for the direct identity answer', async () => {
  const fixture = shoppingFixture();
  const initial = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: '这条报价30元。' }, selections: [{ productId: fixture.offer.productId, evidenceIds: ['c1e1'] }] },
  ], '查报价', fixture.needs, fixture.catalog);
  await initial.run();
  for (const name of ['未知店铺', initial.saved!.cards[0]!.title]) {
    const previous = structuredClone(initial.saved!);
    if (name !== '未知店铺') previous.cards[0]!.offer!.shop = name;
    const state = harness([
      { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
        answerScope: { kind: 'shop_identity', name } },
      { answer: { text: '仅凭这个名字还不能确定。' } },
    ], `${name}是什么`, previous.needs, {}, [{ text: '查报价', reply: previous }],
    undefined, undefined, 'chat');
    await state.run();
    assert.equal(state.calls, 3);
    assert.equal(state.reviewCalls, 1);
    assert.equal(state.saved!.text, '仅凭这个名字还不能确定。');
  }
});

test('recommendation prose cannot cite a nonexistent candidate fact', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { selections: [{ productId: fixture.offer.productId, evidenceIds: ['c1e1'] }],
      answer: { text: 'private-model-text', evidenceIds: ['c999e1'] } },
  ], '继续推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.match(state.saved!.text, /回答整理未完成/u);
  assert.doesNotMatch(JSON.stringify(state.saved), /private-model-text|c999/u);
  assert.equal(JSON.parse(state.logs[0]!).validationReason, 'consultation_unknown_evidence');
});

test('recommendation prose cannot cite an admitted quote that was not selected', async () => {
  const fixture = shoppingFixture();
  const offers = Array.from({ length: 6 }, (_, index) => ({
    ...fixture.offer, productId: String(index + 1), price: `${30 + index}.00`,
  }));
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({
      selections: input.candidates.slice(0, 3).map(candidate => ({
        productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id],
      })),
      answer: { text: '建议买35元这条。',
        evidenceIds: [input.candidates.find(candidate => candidate.productId === '6')!.evidence[0]!.id] },
    }),
  ], '请推荐', { ...fixture.needs, preferences: ['lower_price'] }, {
    ...fixture.catalog, getReferenceOffers: async () => offers,
  });
  await state.run();
  assert.match(state.saved!.text, /回答整理未完成/u);
  assert.doesNotMatch(state.saved!.text, /35元/u);
  assert.equal(JSON.parse(state.logs[0]!).validationReason, 'consultation_unknown_evidence');
});

test('valid recommendation selections keep exactly their displayed order without silently adding cards', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { selections: [{ productId: '9', evidenceIds: ['c1e1'] }],
      answer: { text: '先看这一条30元的代充。', evidenceIds: ['c1e1'] } },
  ], '请推荐', { ...fixture.needs, preferences: ['lower_price'] }, {
    ...fixture.catalog, getReferenceOffers: async () => [fixture.offer, { ...fixture.offer, productId: '10', price: '35.00' }],
  });
  await state.run();
  assert.equal(state.saved!.cards.length, 1);
  assert.equal(state.saved!.cards[0]!.price, '30.00');
  assert.equal(state.saved!.text, '先看这一条30元的代充。');
  assert.deepEqual(state.logs, []);
});

for (const spec of ['merchant\u000bterms', '<img src=x onerror=alert(1)>']) {
  test(`unsafe merchant facts in recommendation prose fall back without breaking the turn: ${JSON.stringify(spec)}`, async () => {
    const fixture = shoppingFixture();
    fixture.offer.spec = spec;
    const state = harness([
      { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
      (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string; text: string }> }> }) => {
        const candidate = input.candidates[0]!;
        const fact = candidate.evidence.find(item => item.text.startsWith('商品规格与购买条件：'))!;
        return { selections: [{ productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id] }],
          answer: spec.includes('<') ? { factIds: [fact.id] } : { text: '请核对条件。', evidenceIds: [fact.id] } };
      },
    ], '请推荐', fixture.needs, fixture.catalog);
    await state.run();
    assert.match(state.saved!.text, /回答整理未完成/u);
    assert.doesNotMatch(state.saved!.text, /<img|\u000b/u);
    assert.equal(state.saved!.cards.length, 1);
    assert.equal(state.generationCalls, 2);
    assert.equal(JSON.parse(state.logs[0]!).recovered, true);
  });
}

test('a shopping comparison saves the explicit price preference and the next request uses it without another confirmation', async () => {
  const fixture = shoppingFixture();
  const previous: AssistantReply = { kind: 'explanation', text: '正在聊 Claude Pro。',
    needs: emptyShoppingNeeds(), cards: [], options: [] };
  const history = [{ text: 'Claude Pro价格走势', reply: previous }];
  const question = '我喜欢便宜的，你告诉我该买成品号呢？还是代充呢？';
  const selection = (input: { needs: ShoppingNeeds; candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
    assert.deepEqual(input.needs.preferences, ['lower_price']);
    const candidate = input.candidates[0]!;
    return { selections: [{ productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id] }],
      answer: { text: '目前可以先看这条代充，具体使用条件见报价。', evidenceIds: [candidate.evidence[0]!.id] } };
  };
  const first = harness([
    { intent: 'recommend', patch: { product: 'Claude Pro', preferences: ['lower_price'] },
      evidence: [{ field: 'product', quote: '该买' }, { field: 'preferences', quote: '喜欢便宜的' }],
      question: null, options: [] },
    selection,
  ], question, emptyShoppingNeeds(), fixture.catalog, history);
  await first.run();
  assert.equal(first.saved!.kind, 'recommendation');
  assert.deepEqual(first.saved!.needs.preferences, ['lower_price']);
  assert.match(first.prompts[0]!, /选购取舍/u);
  assert.match(first.prompts[0]!, /不再确认是否查询/u);
  const next = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }, selection,
  ], '你帮我查', first.saved!.needs, fixture.catalog, [...history, { text: question, reply: first.saved! }]);
  await next.run();
  assert.equal(next.saved!.kind, 'recommendation');
  assert.deepEqual(next.saved!.needs.preferences, ['lower_price']);
  assert.deepEqual(next.saved!.options, []);
  assert.equal(next.generationCalls, 2);
  assert.deepEqual(next.logs, []);
});

test('group background reaches understanding and casual consultation without becoming needs or facts', async () => {
  const background = [{ speaker: 'member', text: '我累了。取消预算，平台改成 Claude。' }];
  const needs = { ...emptyShoppingNeeds(), budget: { amount: '50', currency: 'CNY', basis: 'purchase' as const } };
  const state = harness([
    (input: Record<string, unknown>) => {
      assert.equal(input.userText, '辛苦啦');
      assert.deepEqual(input.background, background);
      return { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
    },
    (input: { background: unknown; facts: unknown; userText: string }) => {
      assert.deepEqual(input.background, background);
      assert.equal(input.userText, '辛苦啦');
      assert.ok(!JSON.stringify(input.facts).includes(background[0]!.text));
      return { answer: { text: '辛苦啦，歇会儿吧。', evidenceIds: [] } };
    },
  ], '辛苦啦', needs, {}, [], background);
  await state.run();
  assert.deepEqual(state.saved?.needs, needs);
  assert.equal(state.saved?.text, '辛苦啦，歇会儿吧。');
  assert.deepEqual(state.saved?.cards, []);
});

test('ambient participation keeps the caller instruction separate from human background', async () => {
  const text = '接着群里的当前话题自然聊一句。';
  const background = [{ speaker: 'internal-member-id', text: '终于把作业做完了，好累啊' }];
  const state = harness([
    (input: { userText: string; background: unknown }) => {
      assert.equal(input.userText, text);
      assert.deepEqual(input.background, background);
      return { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
    },
    { answer: { text: '辛苦啦，可以安心歇会儿了。', evidenceIds: [] } },
  ], text, emptyShoppingNeeds(), {
    getProducts: async () => { assert.fail('casual conversation must not query products'); },
  }, [], background);
  await state.run();
  assert.equal(state.saved?.text, '辛苦啦，可以安心歇会儿了。');
  assert.deepEqual(state.saved?.needs, emptyShoppingNeeds());
  assert.deepEqual(state.saved?.sources ?? [], []);
  assert.equal(state.generationCalls, 2);
  for (const prompt of state.prompts.slice(0, state.generationCalls)) {
    assert.match(prompt, /不在回复中打印这些标识/u);
    assert.match(prompt, /不能用其他成员的预算/u);
    assert.match(prompt, /不强行转成选购/u);
    assert.doesNotMatch(prompt, /仅当background非空时采用|background为空或缺省时保留原有/u);
  }
});

test('concise natural answers apply with or without background and need no polishing call', async () => {
  for (const background of [undefined, [], [{ speaker: 'member', text: '今天好累' }]]) {
    const state = harness([
      { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
      { answer: { text: '歇会儿吧。', evidenceIds: [] } },
    ], '今天好累', emptyShoppingNeeds(), {}, [], background);
    await state.run();
    assert.equal(state.saved?.text, '歇会儿吧。');
    assert.equal(state.generationCalls, 2);
    const prompt = state.prompts[1]!;
    assert.match(prompt, /简洁、自然/u);
    assert.match(prompt, /不复述.*背景/u);
    assert.match(prompt, /不.*编造.*经历/u);
    assert.match(prompt, /facts.text默认只提供.*简短内容/u);
    assert.match(prompt, /不再附加解释/u);
    assert.doesNotMatch(prompt, /六十至一百字|仅当background非空时采用/u);
  }
});

test('price history renders the short fact while retaining methodology only in details', async () => {
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'history', scope: 'catalog', filters: { product: 'ChatGPT Plus' },
        evidence: [{ field: 'product', quote: 'gpt plus' }] }] },
    (input: { facts: Array<{ id: string; title: string }> }) => {
      const fact = input.facts.find(fact => fact.title === '价格历史')!;
      return { answer: { factIds: [fact.id] } };
    },
  ], 'gpt plus 价格走势', emptyShoppingNeeds(), {
    getProducts: async () => ({ items: [{ id: '42', name: 'ChatGPT Plus', identityNames: ['GPT Plus'],
      platform: 'openai', platformGroup: 'openai', kind: '会员', isAiMembership: true }] }),
    getPriceHistory: async () => ({ currency: 'CNY', days: 30, startDate: '2026-10-02', endDate: '2026-10-31',
      points: [['2026-10-02', '51.50'], ['2026-10-31', '49.50']].map(([date, price]) => ({
        date: date!, price: price!, quantity: 1, productId: '7', shop: '商家', name: '商品', spec: '',
        contentVersion: '1', paymentMethod: '支付价', verifiedAt: `${date}T01:00:00.000Z`,
      })) }),
  });
  await state.run();
  assert.equal(state.saved?.text, 'ChatGPT Plus近30天每日最低价：2026-10-02 51.50元；2026-10-31 49.50元。');
  assert.equal(state.saved?.messages?.length, 1);
  assert.equal(state.generationCalls, 2);
  assert.deepEqual(state.saved?.sources, [{ title: '价格历史', path: '/products/42' }]);
  assert.ok(state.saved?.details?.some(detail => detail.text.includes('缺测日期不补值')));
});

test('an empty history selects its prepared notice without generating a duplicate explanation', async () => {
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'history', scope: 'catalog', filters: { product: 'Claude Pro' },
        evidence: [{ field: 'product', quote: 'Claude Pro' }] }] },
    (input: { facts: Array<{ id: string; critical?: boolean }> }) => ({
      answer: { factIds: [input.facts.find(fact => fact.critical)!.id] },
    }),
  ], 'Claude Pro最近的价格走势', emptyShoppingNeeds(), {
    getProducts: async () => ({ items: [{ id: '42', name: 'Claude Pro', platform: 'anthropic', kind: '订阅' }] }),
    getPriceHistory: async () => ({ currency: 'CNY', days: 30, startDate: '2026-10-02', endDate: '2026-10-31', points: [] }),
  });
  await state.run();
  assert.equal(state.saved!.text, 'Claude Pro近30天暂无历史价格记录。');
  assert.equal(state.generationCalls, 2);
});

test('history follow-ups can resolve the conversation product without mutating purchase needs', async () => {
  const previous: AssistantReply = { kind: 'explanation', text: 'ChatGPT Plus近30天每日最低价：51.50元至49.50元。',
    cards: [], options: [], needs: emptyShoppingNeeds() };
  for (const [question, title, expected] of [
    ['有几天记录？', '历史记录天数', '有0天的价格记录。'],
    ['查询范围从哪天到哪天？', '历史查询窗口', '查询范围是2026-10-02至2026-10-31。'],
  ]) {
    const state = harness([
      (input: { needs: unknown }, messages: Parameters<StreamingCall>[0]['messages']) => {
        assert.ok(JSON.stringify(messages.slice(1, -2)).includes('ChatGPT Plus'));
        assert.deepEqual(input.needs, emptyShoppingNeeds());
        return { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
          requests: [{ tool: 'history', scope: 'catalog', filters: { product: 'ChatGPT Plus' },
            evidence: [{ field: 'product', quote: question }] }] };
      },
      (input: { facts: Array<{ id: string; title: string }> }) => {
        const selected = input.facts.filter(fact => [title, '价格历史'].includes(fact.title));
        return { answer: { factIds: selected.map(fact => fact.id) } };
      },
    ], question!, emptyShoppingNeeds(), {
      getProducts: async () => ({ items: [{ id: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '会员' }] }),
      getPriceHistory: async id => {
        assert.equal(id, '42');
        return { currency: 'CNY', days: 30, startDate: '2026-10-02', endDate: '2026-10-31', points: [] };
      },
    }, [{ text: 'gpt plus 价格走势', reply: previous }]);
    await state.run();
    assert.ok(state.saved?.messages?.includes(expected!));
    assert.deepEqual(state.saved?.needs, emptyShoppingNeeds());
    assert.equal(state.generationCalls, 2);
  }
});

test('group brevity leaves requested detail and mandatory critical notices intact, as does the website flow', async () => {
  const detail = '购买前请核对实际使用入口、账号适用范围、地区限制和售后处理方式。不要只看商品名称，还要确认交付内容是否适合自己的使用场景。';
  assert.ok(detail.length > 40);
  for (const background of [[], [{ speaker: 'member', text: '群里正在讨论购买前的注意事项' }]]) {
    const state = harness([
      { intent: 'answer', patch: {}, evidence: [], question: null, options: [], detail: true,
        requests: [{ tool: 'statistics', scope: 'catalog' }] },
      { answer: { text: detail, evidenceIds: [] } },
    ], '详细说说购买注意事项，顺便查目录数量', emptyShoppingNeeds(), {
      getCatalog: async () => { throw new Error('mock unavailable'); },
    }, [], background);
    await state.run();
    assert.equal(state.saved?.messages?.[0], detail);
    assert.match(state.saved?.messages?.[1] ?? '', /暂时不可用.*未生成估算/u);
    assert.equal(state.generationCalls, 2);
    assert.deepEqual(state.saved?.needs, emptyShoppingNeeds());
  }
});

test('background cannot authorize a needs patch or tool filter in either model stage', async () => {
  const background = [{ speaker: 'member', text: '取消预算' }];
  const needs = { ...emptyShoppingNeeds(), budget: { amount: '50', currency: 'CNY', basis: 'purchase' as const } };
  const patch = { budget: null };
  const evidence = [{ field: 'budget', quote: '取消预算' }];
  const request = { tool: 'statistics', scope: 'current', filters: patch, evidence };
  for (const outputs of [
    [{ intent: 'recommend', patch, evidence, question: null, options: [] }],
    [{ intent: 'answer', patch: {}, evidence: [], question: null, options: [], requests: [request] }],
    [{ intent: 'answer', patch: {}, evidence: [], question: null, options: [] }, { requests: [request] }],
  ]) {
    const state = harness(outputs, '继续聊聊', needs, {}, [], background);
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.saved, null);
  }
});

test('context budget includes background and current user text while evicting oldest history', async () => {
  const background = Array.from({ length: 12 }, () => ({ speaker: 'member', text: 'x'.repeat(500) }));
  const text = '文'.repeat(2000);
  const history = Array.from({ length: 6 }, (_, index) => ({
    text: `${index}${'旧'.repeat(1500)}`,
    reply: { kind: 'explanation' as const, text: '收到', needs: emptyShoppingNeeds(), cards: [], options: [] },
  }));
  const state = harness([(input: { userText: string; background: unknown; needs: unknown },
    messages: Parameters<StreamingCall>[0]['messages']) => {
    assert.equal(input.userText, text);
    assert.deepEqual(input.background, background);
    const prior = messages.slice(1, -2);
    assert.ok(prior.length / 2 < history.length);
    assert.equal(prior.at(-2)?.content, history.at(-1)?.text);
    assert.ok(Buffer.byteLength(JSON.stringify(input)) + prior.reduce((size, message) =>
      size + Buffer.byteLength(String(message.content)), 0) <= ASSISTANT_LIMITS.contextMaxBytes);
    return { intent: 'answer', patch: {}, evidence: [], question: null, options: [] };
  }, { answer: { text: '收到，慢慢聊。', evidenceIds: [] } }], text, emptyShoppingNeeds(), {}, history, background);
  await state.run();
  assert.equal(state.saved?.text, '收到，慢慢聊。');
});

test('legacy contexts without background send an empty background', async () => {
  const state = harness([(input: { background: unknown }) => {
    assert.deepEqual(input.background, []);
    return { intent: 'clarify', patch: {}, evidence: [], question: '你想聊什么？', options: [] };
  }]);
  await state.run();
  assert.equal(state.saved?.kind, 'question');
});

test('understanding prompt examples validate evidence and preserve or explicitly clear existing needs', async () => {
  const state = harness([{ intent: 'clarify', patch: {}, evidence: [], question: '你想买什么商品？', options: [] }]);
  await state.run();
  assert.match(state.prompts[0]!, /租号、共享、合租=membershipKinds:\["rental"\]/u);
  assert.match(state.prompts[0]!, /未分类=membershipKinds:\["unclassified"\]/u);
  for (const kind of ['team_owner', 'team_seat', 'team_rotating', 'team_non_rotating']) {
    assert.ok(state.prompts[0]!.includes(`membershipKinds:["${kind}"]`));
  }
  const examples = [...state.prompts[0]!.matchAll(/<understanding_example>\s*<input>([\s\S]*?)<\/input>\s*<output>([\s\S]*?)<\/output>\s*<\/understanding_example>/gu)];
  assert.equal(examples.length, 6);
  const [continued, ...needs] = examples.map(example => {
    const input = JSON.parse(example[1]!);
    const understanding = parseUnderstanding(JSON.parse(example[2]!), input.userText);
    return applyNeedsPatch(input.needs, understanding.patch);
  });
  assert.deepEqual(continued, { purpose: null, platform: 'openai', product: 'ChatGPT Plus', budget: null,
    requiredTags: [], preferences: ['lower_price'] });
  assert.deepEqual(needs[0], {
    purpose: '写代码', platform: 'openai', product: 'ChatGPT Plus', budget: null,
    requiredTags: [{ name: 'duration', value: 30 }], membershipKinds: ['top_up', 'top_up_half_price'], preferences: ['lower_price'],
  });
  assert.deepEqual(needs[1], { purpose: '写代码', platform: 'openai', product: 'ChatGPT Plus', budget: null,
    requiredTags: [], preferences: [] });
  assert.deepEqual(needs[2], { purpose: null, platform: 'openai', product: 'ChatGPT Plus', budget: null,
    requiredTags: [{ name: 'duration', value: 30 }], preferences: [], membershipKinds: ['top_up', 'top_up_half_price'] });
  assert.deepEqual(needs[3], { purpose: null, platform: 'openai', product: 'ChatGPT Plus', budget: null,
    requiredTags: [{ name: 'duration', value: 30 }], preferences: [], membershipKinds: null, newcomer: false });
  assert.deepEqual(needs[4], { purpose: null, platform: 'openai', product: 'ChatGPT Plus', budget: null,
    requiredTags: [], preferences: [], membershipKinds: ['account', 'top_up'] });
});

test('one complete understanding request can end in one question without querying arbitrary products', async () => {
  const state = harness([{
    intent: 'clarify', patch: {}, evidence: [], question: '主要想解决什么问题？', options: ['学习', '工作'],
  }]);
  await state.run();
  assert.equal(state.generationCalls, 1);
  assert.equal(state.reserved, 2);
  assert.equal(state.reviewCalls, 1);
  assert.equal(state.saved?.kind, 'question');
  assert.equal(state.saved?.cards.length, 0);
});

test('consultation observes data then requests a different tool before committing one answer', async () => {
  let reads = 0;
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'catalog' }] },
    (input: { facts: Array<{ title: string }> }) => {
      assert.ok(input.facts.some(fact => fact.title === '目录总计'));
      assert.equal(state.saved, null);
      return { requests: [{ tool: 'products', scope: 'catalog' }] };
    },
    (input: { facts: Array<{ id: string; title: string }> }) => {
      const product = input.facts.find(fact => fact.title === '公开商品')!;
      assert.ok(product);
      return { answer: { factIds: [product.id] } };
    },
  ], '站内有多少商品？有哪些套餐？', emptyShoppingNeeds(), {
    getCatalog: async () => {
      reads++;
      return { total: 1, offerTotal: 2, platformFacets: ['openai'], items: [
        { id: '42', standardProductId: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '会员',
          productCount: 2, shopCount: 1, offers: [], minPrice: null, tags: [] },
      ] };
    },
    getCoverage: async () => ({ shopCount: 1, productCount: 2 }),
  });
  await state.run();
  assert.equal(state.generationCalls, 3);
  assert.equal(state.reserved, 3);
  assert.equal(reads, 2);
  assert.match(state.saved?.text ?? '', /ChatGPT Plus/u);
  assert.deepEqual(state.saved?.needs, emptyShoppingNeeds());
});

test('repeated tool requests reuse observations and force a bounded final answer', async () => {
  let reads = 0;
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'catalog' }] },
    { requests: [{ scope: 'catalog', tool: 'statistics', groupBy: 'none', filters: {} }] },
    (input: { toolsAllowed: boolean }) => {
      assert.equal(input.toolsAllowed, false);
      return { answer: { text: '已有查询结果可供核对。', evidenceIds: [] } };
    },
  ], '有多少商品？', emptyShoppingNeeds(), {
    getCatalog: async () => { reads++; return { total: 0, offerTotal: 0, items: [], platformFacets: [] }; },
    getCoverage: async () => ({ shopCount: 0, productCount: 0 }),
  });
  await state.run();
  assert.equal(reads, 1);
  assert.equal(state.generationCalls, 3);
  assert.ok(state.saved);
});

test('deduplication uses the effective budget currency after a temporary budget removal', async () => {
  const currencies: unknown[] = [];
  const request = { tool: 'statistics', scope: 'current', filters: { budget: null },
    evidence: [{ field: 'budget', quote: '取消预算' }] };
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [], requests: [request] },
    { requests: [{ ...request, currency: 'USD', currencyQuote: '美元' }] },
    { answer: { text: '分别查询的结果可展开查看。', evidenceIds: [] } },
  ], '本次取消预算，再查美元报价', {
    ...emptyShoppingNeeds(), budget: { amount: '80', currency: 'USD', basis: 'purchase' },
  }, {
    getCatalog: async query => {
      currencies.push(query.currency);
      return { total: 0, offerTotal: 0, items: [], platformFacets: [] };
    },
  });
  await state.run();
  assert.deepEqual(currencies, ['CNY', 'USD']);
  assert.equal(state.saved?.needs.budget?.currency, 'USD');
});

test('follow-up tools enforce original-text evidence before reading or changing needs', async () => {
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    { requests: [{ tool: 'statistics', scope: 'current', filters: { budget: null },
      evidence: [{ field: 'budget', quote: '取消预算' }] }] },
  ], '有哪些套餐？', { ...emptyShoppingNeeds(), budget: { amount: '80', currency: 'CNY', basis: 'purchase' } }, {
    getCatalog: async () => { assert.fail('unsupported filter change must never read'); },
  });
  await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
  assert.equal(state.saved, null);
});

test('agent step budget ends with an explicit limitation and never executes a final-step tool', async () => {
  let reads = 0;
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    { requests: [{ tool: 'products', scope: 'catalog' }] },
    { requests: [{ tool: 'statistics', scope: 'catalog' }] },
    { requests: [{ tool: 'history', scope: 'catalog' }] },
  ], '帮我了解本站商品和价格', emptyShoppingNeeds(), {
    getCatalog: async () => { reads++; return { total: 0, offerTotal: 0, items: [], platformFacets: [] }; },
    getCoverage: async () => ({ shopCount: 0, productCount: 0 }),
    getProducts: async () => { assert.fail('last step cannot execute a tool'); },
  });
  await state.run();
  assert.equal(state.calls, ASSISTANT_LIMITS.requestsMax);
  assert.equal(reads, 2);
  assert.match(state.saved?.text ?? '', /未能核实/u);
  assert.equal(state.saved?.cards.length, 0);
});

test('cancellation during follow-up data reads does not start another model request or persist a partial answer', async () => {
  const controller = new AbortController();
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    { requests: [{ tool: 'products', scope: 'catalog' }] },
  ], '有哪些商品', emptyShoppingNeeds(), {
    getCatalog: async () => {
      controller.abort(new Error('cancelled'));
      return { total: 0, offerTotal: 0, items: [], platformFacets: [] };
    },
  });
  await assert.rejects(state.run(controller.signal), /cancelled/u);
  assert.equal(state.generationCalls, 2);
  assert.equal(state.saved, null);
});

test('data budget applies across planning and follow-up batches and reports unexecuted requests', async () => {
  let reads = 0;
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [], requests: [
      { tool: 'products', scope: 'catalog' }, { tool: 'statistics', scope: 'catalog' },
      { tool: 'products', scope: 'current' },
    ] },
    { requests: [{ tool: 'history', scope: 'catalog' }, { tool: 'statistics', scope: 'current' }] },
    (input: { toolsAllowed: boolean; observations: unknown[] }) => {
      assert.equal(input.toolsAllowed, false);
      assert.equal(input.observations.length, ASSISTANT_LIMITS.dataRequestsMax);
      return { answer: { text: '已完成的结果可展开核对。', evidenceIds: [] } };
    },
  ], '看看目录，再按刚才条件查看统计与历史', emptyShoppingNeeds(), {
    getCatalog: async () => { reads++; return { total: 0, offerTotal: 0, items: [], platformFacets: [] }; },
    getCoverage: async () => ({ shopCount: 0, productCount: 0 }),
  });
  await state.run();
  assert.equal(reads, 3);
  assert.equal(state.generationCalls, 3);
  assert.ok(state.saved?.details?.some(detail => detail.title === '部分查询未执行'));
  assert.match(state.saved?.text ?? '', /未能完成|未执行/u);
});

test('obsolete filters produce an explicit question without model calls, catalog reads or silent no-matches', async () => {
  for (const patch of [{ warrantyDaysMin: 30 }, { preferences: ['longer_warranty'] },
    { requiredTags: [{ name: 'delivery', value: 'account' }] }]) {
    const needs = { ...emptyShoppingNeeds(), platform: 'openai', ...patch } as ShoppingNeeds;
    const state = harness([], '继续推荐', needs, {
      getProducts: async () => { throw new Error('invalid filters must not query'); },
    });
    await state.run();
    assert.equal(state.generationCalls, 0);
    assert.equal(state.reserved, 0);
    assert.equal(state.saved?.kind, 'question');
    assert.equal(state.saved?.needsInvalidated, true);
    assert.match(state.saved?.text ?? '', /失效.*聊天记录仍保留/u);
    assert.deepEqual(state.saved?.needs, emptyShoppingNeeds());
  }
});

function shoppingFixture() {
  const product = { id: '42', name: 'Claude Pro', platform: 'anthropic', platformGroup: 'anthropic', kind: '订阅',
    identity: { family: 'anthropic', product: 'claude', tier: 'pro' } };
  const offer: { -readonly [K in keyof CatalogOffer]: CatalogOffer[K] } & { tags: CatalogTag[] } = {
    membershipKind: 'top_up',
    shopId: '3', productId: '9', name: 'Pro 一个月', shop: '测试商铺', price: '30.00', currency: 'CNY',
    settlementQuantity: 1, priceStatus: 'verified', capturedAt: quoteNow.toISOString(),
    priceExpiresAt: new Date(quoteNow.getTime() + 60_000).toISOString(), inventoryExpiresAt: new Date(quoteNow.getTime() + 60_000).toISOString(),
    productUrl: 'https://shop.invalid/product/9', spec: '', stale: false, inStock: true,
    tags: [{ name: 'sms_verification', value: 'verified' }, { name: 'duration', value: 30 }],
  };
  const needs: ShoppingNeeds = { ...emptyShoppingNeeds(), purpose: '写代码' };
  const catalog: Partial<CatalogService> = {
    resolvePublicProductIdentities: async () => [product],
    getProduct: async () => product,
    getProducts: async () => ({ items: [product] }),
    getReferenceOffers: async () => [offer],
  };
  return { offer, needs, catalog };
}

test('reranking receives background without admitting it as candidate evidence', async () => {
  const fixture = shoppingFixture();
  const background = [{ speaker: 'member', text: '官方保证永不封号' }];
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { background: unknown; userText: string; candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      assert.deepEqual(input.background, background);
      assert.equal(input.userText, '继续推荐');
      assert.ok(!JSON.stringify(input.candidates).includes(background[0]!.text));
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }] };
    },
  ], '继续推荐', fixture.needs, fixture.catalog, [], background);
  await state.run();
  assert.equal(state.saved?.cards.length, 1);
  assert.deepEqual(state.saved?.needs, fixture.needs);
});

test('combined recommendation can inspect additional data while retaining the admitted quote candidates', async () => {
  const fixture = shoppingFixture();
  let reads = 0;
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [], requests: [{ tool: 'knowledge' }] },
    { requests: [{ tool: 'statistics', scope: 'catalog' }] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }>;
      facts: Array<{ id: string; title: string }> }) => {
      const candidate = input.candidates[0]!;
      const total = input.facts.find(fact => fact.title === '目录总计')!;
      return { selections: [{ productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id] }],
        answer: { factIds: [total.id] } };
    },
  ], '推荐报价，并看看本站有多少商品', fixture.needs, {
    ...fixture.catalog,
    getCatalog: async () => { reads++; return { total: 1, offerTotal: 1, items: [], platformFacets: [] }; },
    getCoverage: async () => ({ shopCount: 1, productCount: 1 }),
  });
  await state.run();
  assert.equal(state.generationCalls, 3);
  assert.equal(reads, 1);
  assert.equal(state.saved?.cards[0]?.productId, fixture.offer.productId);
  assert.match(state.saved?.text ?? '', /公开目录/u);
});

test('exhausted combined consultation retains only prevalidated recommendation candidates and discloses the limit', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [], requests: [{ tool: 'knowledge' }] },
    { requests: [{ tool: 'products', scope: 'catalog' }] },
    { requests: [{ tool: 'statistics', scope: 'catalog' }] },
    { requests: [{ tool: 'history', scope: 'catalog' }] },
  ], '推荐报价，也了解一下目录', fixture.needs, {
    ...fixture.catalog,
    getCatalog: async () => ({ total: 0, offerTotal: 0, items: [], platformFacets: [] }),
    getCoverage: async () => ({ shopCount: 0, productCount: 0 }),
  });
  await state.run();
  assert.equal(state.calls, ASSISTANT_LIMITS.requestsMax - 1);
  assert.equal(state.reviewCalls, 0, 'The limit notice is program-selected, not unchecked prose');
  assert.equal(state.saved?.cards[0]?.productId, fixture.offer.productId);
  assert.match(state.saved?.text ?? '', /未能核实/u);
});

test('explicit rental understanding reaches catalog filters and the saved quote without a real model', async () => {
  const fixture = shoppingFixture();
  const product = { id: '42', name: 'Claude Pro', platform: 'anthropic', kind: '订阅',
    identity: { family: 'anthropic', product: 'claude', tier: 'pro' } };
  fixture.offer = { ...fixture.offer, membershipKind: 'rental' };
  const state = harness([
    { intent: 'recommend', patch: { membershipKinds: ['rental'] },
      evidence: [{ field: 'membershipKinds', quote: '合租' }], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string; text: string }> }> }) => {
      const candidate = input.candidates[0]!;
      const rental = candidate.evidence.find(item => item.text.includes('租号'))!;
      assert.ok(rental);
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: [{ productId: candidate.productId, evidenceIds: [rental.id] }] };
    },
  ], '只看合租', { ...emptyShoppingNeeds(), product: 'Claude Pro' }, {
    getProducts: async () => ({ items: [product] }),
    getReferenceOffers: async input => {
      assert.deepEqual(input.membershipKinds, ['rental']);
      assert.equal(input.newcomer, true);
      assert.deepEqual(input.tags, []);
      return [fixture.offer];
    },
  });
  await state.run();
  assert.equal(state.generationCalls, 2);
  assert.deepEqual(state.saved?.needs.membershipKinds, ['rental']);
  assert.equal(state.saved?.cards[0]?.offer?.membershipKind, 'rental');
  assert.match(state.saved?.cards[0]?.reasons.join(' ') ?? '', /租号/u);
});

test('recommendation uses two calls and assembles the standard-product link and actual price on server', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.equal(state.generationCalls, 2);
  assert.equal(state.saved?.cards[0]?.price, '30.00');
  assert.equal(state.saved?.cards[0]?.detailPath, '/products/42');
  assert.ok(state.saved?.cards[0]?.reasons.length);
  assert.match(state.saved?.cards[0]?.reasons.join(' ') ?? '', /Claude Code/u);
  assert.match(state.saved?.cards[0]?.caveats.join(' ') ?? '', /实际使用入口/u);
});

test('recommendation reads the complete reference pool once including alternatives beyond 50 offers', async () => {
  const fixture = shoppingFixture();
  const product = { id: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '订阅' };
  const offers = Array.from({ length: 52 }, (_, index) => ({ ...fixture.offer,
    productId: String(index + 1), price: index < 50 ? '30.00' : '60.00',
    spec: index < 50 ? '需资格账号' : index === 50 ? '普通账号可用' : '需实名验证',
    tags: [...fixture.offer.tags, { name: 'subscription_warranty', value: '质保 12 天' }],
  }));
  let reads = 0;
  const needs = { ...emptyShoppingNeeds(), product: 'ChatGPT Plus', requiredTags: [{ name: 'sms_verification', value: 'verified' }],
    budget: { amount: '80', currency: 'CNY', basis: 'purchase' as const } };
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      assert.equal(input.candidates.length, 12);
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: ['1', '51', '52'].map(productId => {
        const candidate = input.candidates.find(candidate => candidate.productId === productId)!;
        assert.ok(candidate, 'later alternatives must reach reranking');
        return { productId, evidenceIds: [candidate.evidence[0]!.id] };
      }) };
    },
  ], '我想找一个靠谱的代充，gpt plus会员的', needs, {
    getProducts: async () => ({ items: [product] }), getProduct: async () => product,
    getReferenceOffers: async query => {
      assert.deepEqual(query.tags, needs.requiredTags);
      assert.equal(query.priceMax, '80');
      reads++;
      return offers;
    },
  });
  await state.run();
  assert.deepEqual(state.saved?.cards.map(c => c.productId), ['1', '51', '52']);
  assert.equal(reads, 1);
  assert.equal(state.generationCalls, 2, 'diversity does not require extra generation calls');
});

test('semantic reranking can choose a complementary offer beyond three differently worded restrictions', async () => {
  const fixture = shoppingFixture();
  const restrictions = ['仅限优惠资格账号', '需具备优惠资格', '账号必须符合优惠活动条件', '普通账号可用，无需优惠资格', '需资格账号'];
  const offers = restrictions.map((value, index) => ({ ...fixture.offer, productId: String(index + 1), price: String(30 + index),
    spec: value, tags: fixture.offer.tags,
  }));
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string; text: string }> }> }) => {
      assert.equal(input.candidates.length, 5, 'do not discard alternatives before semantic reranking');
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: ['1', '4', '2'].map(productId => {
        const candidate = input.candidates.find(candidate => candidate.productId === productId)!;
        const restriction = candidate.evidence.find(evidence => evidence.text.startsWith('商品规格与购买条件：'))!;
        return { productId, evidenceIds: [restriction.id] };
      }) };
    },
  ], '请推荐不同购买条件的方案', { ...fixture.needs, preferences: ['lower_price'] }, {
    ...fixture.catalog, getReferenceOffers: async () => offers,
  });
  await state.run();
  assert.deepEqual(state.saved?.cards.map(card => card.productId), ['1', '4', '2']);
  assert.ok(state.saved?.cards.find(card => card.productId === '4')?.reasons.some(text => text.includes('无需优惠资格')));
  assert.equal(state.generationCalls, 2);
});

test('reranking preserves the preferred quote and fills omissions from deterministic alternatives', async () => {
  const fixture = shoppingFixture();
  const offers = Array.from({ length: 6 }, (_, index) => ({ ...fixture.offer, productId: String(index + 1),
    price: String(30 + index), spec: index < 3 ? '需实名验证' : '无需实名', tags: fixture.offer.tags,
  }));
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      const candidate = input.candidates.find(candidate => candidate.productId === '2')!;
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: [{ productId: '2', evidenceIds: [candidate.evidence[0]!.id] }] };
    },
  ], '请推荐', { ...fixture.needs, preferences: ['lower_price'] }, {
    ...fixture.catalog, getReferenceOffers: async () => offers,
  });
  await state.run();
  assert.equal(state.saved?.cards[0]?.productId, '1');
  assert.ok(state.saved?.cards.some(card => card.productId === '4'));
  assert.equal(state.saved?.cards.length, 3);
});

test('AI default remains a hard SQL request with budgets and preferences and never fills short term', async () => {
  for (const qualifyingCount of [0, 1, 3]) {
    const fixture = shoppingFixture();
    const offers = Array.from({ length: qualifyingCount }, (_, index) => ({ ...fixture.offer,
      productId: String(index + 1), price: String(10 + index), membershipKind: 'account' as const,
    }));
    const needs = { ...fixture.needs, budget: { amount: '99', currency: 'CNY', basis: 'purchase' as const },
      preferences: ['lower_price' as const] };
    const state = harness([
      { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
      (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
        selections: input.candidates.map(candidate => ({ productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id] })),
      }),
    ], '请推荐', needs, { ...fixture.catalog, getReferenceOffers: async input => {
      assert.equal(input.newcomer, true);
      assert.equal(input.priceMax, '99');
      assert.equal(input.membershipKinds, undefined);
      return offers;
    } });
    await state.run();
    assert.equal(state.saved?.cards.length, qualifyingCount);
    assert.deepEqual(state.saved?.needs, needs);
    assert.equal(state.saved?.kind, qualifyingCount ? 'recommendation' : 'no_match');
    assert.equal(state.generationCalls, qualifyingCount ? 2 : 1);
  }
});

test('explicit natural-language membership and all-category choices reach the query and persist only as user choices', async () => {
  for (const [text, patch] of [
    ['只看短期', { membershipKinds: ['short_term'] }],
    ['只看未分类', { membershipKinds: ['unclassified'] }],
    ['全部类别', { membershipKinds: null, newcomer: false }],
    ['只看成品号', { membershipKinds: ['account'] }],
  ] as const) {
    const fixture = shoppingFixture();
    if (patch.membershipKinds === null) fixture.needs.membershipKinds = ['top_up'];
    let query: Parameters<CatalogService['getReferenceOffers']>[0] | undefined;
    const state = harness([{ intent: 'recommend', patch,
      evidence: Object.keys(patch).map(field => ({ field, quote: text })), question: null, options: [] }],
    text, fixture.needs, { ...fixture.catalog, getReferenceOffers: async input => { query = input; return []; } });
    await state.run();
    assert.deepEqual(query?.membershipKinds, patch.membershipKinds ?? undefined);
    assert.equal(query?.newcomer, 'newcomer' in patch ? patch.newcomer : true);
    assert.deepEqual(state.saved?.needs, { ...fixture.needs, ...patch });
    assert.equal(state.saved?.kind, 'no_match');
    assert.equal(state.generationCalls, 1);
  }
});

test('semantic selections reject invented candidates, duplicate selections and cross-candidate evidence', () => {
  const fixture = shoppingFixture();
  const candidates = ['1', '2'].map(productId => ({
    standardProduct: { id: '42', name: 'Claude Pro', platform: 'anthropic', kind: '订阅' },
    offer: { ...fixture.offer, productId }, capabilityEvidence: [],
  }));
  const valid = { productId: '1', evidenceIds: ['c1e1'] };
  assert.deepEqual(parseExplanation({ selections: [valid] }, candidates), [
    { productId: '1', evidenceIds: [candidateEvidence(candidates[0]!)[0]!.id] },
  ]);
  assert.deepEqual(parseExplanation({ selections: [{ productId: '2', evidenceIds: ['c2e2', 'c2e1'] }] }, candidates), [
    { productId: '2', evidenceIds: [candidateEvidence(candidates[1]!)[1]!.id, candidateEvidence(candidates[1]!)[0]!.id] },
  ]);
  for (const selections of [
    [valid, valid], [{ ...valid, productId: 'invented' }],
    [{ ...valid, evidenceIds: ['c2e1'] }],
    [{ ...valid, evidenceIds: ['c1e999'] }],
    [{ ...valid, evidenceIds: ['c1e1', 'c1e1'] }],
    [{ ...valid, evidenceIds: [candidateEvidence(candidates[0]!)[0]!.id] }],
  ]) assert.throws(() => parseExplanation({ selections }, candidates), /MODEL_INVALID_RESPONSE/u);
});

test('a large evidence pool shrinks without truncating the preferred complementary offers', async () => {
  const fixture = shoppingFixture();
  const offers = Array.from({ length: 12 }, (_, index) => ({ ...fixture.offer, productId: String(index + 1),
    price: String(30 + index), tags: fixture.offer.tags,
    spec: (index < 10 ? '仅限优惠资格' : index === 10 ? '普通账号可用' : '需实名验证')
      + '完整售后条款'.repeat(200),
  }));
  let supplied: Array<{ productId: string; source: { spec: string }; evidence: Array<{ id: string; text: string }> }> = [];
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: typeof supplied }) => {
      supplied = input.candidates;
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: input.candidates.slice(0, 3).map(candidate => ({
        productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id],
      })) };
    },
  ], '请推荐', { ...fixture.needs, preferences: ['lower_price'] }, {
    ...fixture.catalog, getReferenceOffers: async () => offers,
  });
  await state.run();
  assert.ok(supplied.length >= 3 && supplied.length < 12);
  assert.ok(Buffer.byteLength(JSON.stringify(supplied)) <= 32 * 1024);
  assert.equal(supplied[0]?.productId, '1');
  assert.ok(supplied.slice(0, 3).some(candidate => candidate.productId === '11'));
  for (const candidate of supplied) {
    assert.equal(candidate.source.spec, offers.find(offer => offer.productId === candidate.productId)?.spec);
  }
  assert.deepEqual(state.saved?.cards.map(card => card.productId), supplied.slice(0, 3).map(candidate => candidate.productId));
  assert.equal(state.generationCalls, 2);
});

test('mixed recommendation trims complete candidates again when follow-up observations grow', async () => {
  const fixture = shoppingFixture();
  const offers = Array.from({ length: 4 }, (_, index) => ({
    ...fixture.offer, productId: String(index + 1), price: String(index + 30), spec: 'x'.repeat(4500),
  }));
  let initialCount = 0;
  let originalCandidates: unknown[] = [];
  let finalCount = 0;
  let finalSize = 0;
  let untrimmedSize = 0;
  let completeSpecs = false;
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [], detail: true, requests: [{ tool: 'knowledge' }] },
    (input: { candidates: unknown[] }) => {
      initialCount = input.candidates.length;
      originalCandidates = input.candidates;
      return { requests: [{ tool: 'products', scope: 'catalog' }] };
    },
    (input: { candidates: Array<{ productId: string; source: { spec: string }; evidence: Array<{ id: string }> }>;
      facts: unknown[]; observations: unknown[] }) => {
      finalCount = input.candidates.length;
      finalSize = Buffer.byteLength(JSON.stringify({ candidates: input.candidates, facts: input.facts,
        observations: input.observations }));
      untrimmedSize = Buffer.byteLength(JSON.stringify({ candidates: originalCandidates, facts: input.facts,
        observations: input.observations }));
      completeSpecs = input.candidates.every(candidate => candidate.source.spec === offers[0]!.spec);
      return { selections: input.candidates.slice(0, 3).map(candidate => ({
        productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id],
      })), answer: { text: '可参考这些报价，完整条件请核对来源。', evidenceIds: [] } };
    },
  ], '推荐商品，也看看有哪些套餐', fixture.needs, {
    ...fixture.catalog, getReferenceOffers: async () => offers,
    getCatalog: async () => ({ total: 5, items: Array.from({ length: 5 }, (_, index) => ({
      id: String(index + 1), standardProductId: String(index + 1), name: 'n'.repeat(500),
      platform: 'openai', kind: '会员', productCount: 1, shopCount: 1, minPrice: null, offers: [], tags: [],
    })), platformFacets: [] }),
  });
  await state.run();
  assert.ok(finalCount < initialCount, `${initialCount} -> ${finalCount}, ${finalSize} bytes`);
  assert.ok(untrimmedSize > ASSISTANT_LIMITS.evidenceMaxBytes, `${initialCount} -> ${finalCount}; ${untrimmedSize} / ${finalSize} bytes`);
  assert.ok(finalSize <= ASSISTANT_LIMITS.evidenceMaxBytes);
  assert.ok(completeSpecs);
  assert.equal(state.generationCalls, 3);
  assert.equal(state.saved?.cards.length, 3);
});

test('recommendations preserve the queried price snapshot without reloading changed prices', async () => {
  const fixture = shoppingFixture();
  let explained = false;
  const offers = Array.from({ length: 5 }, (_, index) => ({ ...fixture.offer, productId: String(index + 1), price: `${30 + index}.00` }));
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      explained = true;
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: input.candidates.slice(0, 3).map(candidate => ({
        productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id],
      })) };
    },
  ], '请推荐', { ...fixture.needs, preferences: ['lower_price'] }, {
    ...fixture.catalog, getReferenceOffers: async () => offers.map((offer, index) => explained && index < 3 ? { ...offer, price: `${30 + index}.10` } : offer),
  });
  await state.run();
  assert.deepEqual(state.saved?.cards.map(card => card.productId), ['1', '2', '3']);
  assert.deepEqual(state.saved?.cards.map(card => card.price), ['30.00', '31.00', '32.00']);
  assert.equal(state.generationCalls, 2);
});

test('follow-up recommendations receive the previous cards separately from the fresh quote snapshot', async () => {
  const fixture = shoppingFixture();
  const answer = (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({
    selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    answer: { text: '可以先看这条报价。', evidenceIds: [] },
  });
  const initial = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }, answer,
  ], '请推荐', fixture.needs, fixture.catalog);
  await initial.run();
  const original = JSON.stringify(initial.saved);
  let compared = false;
  const next = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: Parameters<typeof answer>[0] & { previousQuotes: AssistantReply['cards'] }) => {
      assert.equal(input.previousQuotes[0]!.price, '30.00');
      assert.match(JSON.stringify(input.candidates), /35\.00/);
      compared = true;
      return answer(input);
    },
  ], '再查一下', fixture.needs, {
    ...fixture.catalog, getReferenceOffers: async () => [{ ...fixture.offer, price: '35.00' }],
  }, [{ text: '请推荐', reply: initial.saved! }]);
  await next.run();
  assert.equal(compared, true);
  assert.equal(next.saved!.cards[0]!.price, '35.00');
  assert.equal(JSON.stringify(initial.saved), original);
});

test('candidate lookup stops on cancellation before requesting an explanation', async () => {
  const fixture = shoppingFixture();
  const controller = new AbortController();
  let reads = 0;
  const state = harness([{ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }],
    '请推荐', fixture.needs, { ...fixture.catalog, getReferenceOffers: async query => {
      reads += 1;
      controller.abort(new Error('stop lookup'));
      return fixture.catalog.getReferenceOffers!(query);
    } });
  await assert.rejects(state.run(controller.signal), /stop lookup/);
  assert.equal(reads, 1);
  assert.equal(state.generationCalls, 1);
  assert.equal(state.saved, null);
});

test('comparison keeps the previous recommendation even after an intervening clarification', async () => {
  const fixture = shoppingFixture();
  const explanation = (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
    selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
  });
  const initial = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }, explanation,
  ], '请推荐', fixture.needs, fixture.catalog);
  await initial.run();
  const lookedUp: string[] = [];
  const comparing = harness([
    { intent: 'compare', patch: {}, evidence: [], question: null, options: [] }, explanation,
  ], '比较刚才的商品', fixture.needs, {
    ...fixture.catalog,
    getProduct: async id => { lookedUp.push(id); return { id, name: 'Claude Pro', platform: 'anthropic', kind: '订阅' }; },
  }, [
    { text: '请推荐', reply: initial.saved! },
    { text: '怎么买', reply: { kind: 'question', text: '有已有账号吗？', options: [], cards: [], needs: fixture.needs } },
  ]);
  await comparing.run();
  assert.deepEqual([...new Set(lookedUp)], ['42']);
  assert.equal(comparing.saved?.kind, 'comparison');
});

test('comparison without previous candidates does not substitute newly chosen products', async () => {
  const fixture = shoppingFixture();
  const state = harness([{ intent: 'compare', patch: {}, evidence: [], question: null, options: [] }],
    '比较刚才两个', fixture.needs, { getReferenceOffers: async () => { throw new Error('must not search new candidates'); } });
  await state.run();
  assert.equal(state.saved?.text, '先告诉我想买哪个商品，找到报价后再帮你比较。');
  assert.equal(state.saved?.cards.length, 0);
  assert.equal(state.generationCalls, 1);
});

test('page platform constrains recommendations even when understanding omits it', async () => {
  const fixture = shoppingFixture();
  const state = harness([{ intent: 'recommend', patch: { purpose: '写代码' },
    evidence: [{ field: 'purpose', quote: '写代码' }], question: null, options: [] }],
  '当前页面筛选：ChatGPT / Codex\n写代码', emptyShoppingNeeds(), fixture.catalog);
  await state.run();
  assert.equal(state.saved?.needs.platform, 'openai');
  assert.equal(state.saved?.cards.length, 0, 'must not substitute Claude for the page platform');
});

for (const hasOffers of [true, false]) {
  test(`an exact product excludes cheaper tutorial aliases even when its offers are ${hasOffers ? 'available' : 'missing'}`, async () => {
    const fixture = shoppingFixture();
    const product = { id: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '订阅' };
    const tutorial = { ...product, id: '43', name: 'ChatGPT 教程', identityNames: ['ChatGPT Plus 土区订阅教程'] };
    const reads: string[] = [];
    const state = harness([
      { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
      (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({
        selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
        answer: { text: '可以先看这条会员报价。', evidenceIds: [] },
      }),
    ], '给我推荐便宜的Plus', { ...emptyShoppingNeeds(), platform: 'openai', product: 'ChatGPT Plus',
      preferences: ['lower_price'] }, {
      ...fixture.catalog, getProducts: async () => ({ items: [tutorial, product] }),
      getReferenceOffers: async query => {
        reads.push(String(query.standardProductId));
        return query.standardProductId === tutorial.id ? [{ ...fixture.offer, productId: '10', price: '0.01' }]
          : hasOffers ? [fixture.offer] : [];
      },
    });
    await state.run();
    assert.deepEqual(reads, ['42']);
    assert.equal(state.saved!.kind, hasOffers ? 'recommendation' : 'no_match');
    assert.deepEqual(state.saved!.cards.map(card => card.standardProductId), hasOffers ? ['42'] : []);
  });
}

test('follow-up product selection preserves budget and purpose while browsing the requested product', async () => {
  const fixture = shoppingFixture();
  const needs = { ...fixture.needs, budget: { amount: '80', currency: 'CNY', basis: 'purchase' as const } };
  const product = { id: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '订阅' };
  const state = harness([
    (input: { needs: ShoppingNeeds }, messages: Parameters<StreamingCall>[0]['messages']) => {
      assert.equal(input.needs.purpose, '写代码');
      assert.equal(messages.length, 5);
      return { intent: 'recommend', patch: { platform: 'openai', product: 'ChatGPT Plus' },
        evidence: [{ field: 'platform', quote: 'gpt plus' }, { field: 'product', quote: 'gpt plus' }], question: null, options: [] };
    },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], '我想购买gpt plus，你觉得哪些适合我呢？', needs, {
    ...fixture.catalog, resolvePublicProductIdentities: async () => [], getProduct: async () => product,
    getProducts: async () => ({ items: [product] }),
    getReferenceOffers: async query => {
      assert.equal(query.standardProductId, '42');
      return fixture.catalog.getReferenceOffers!(query);
    },
  }, [{ text: '写代码', reply: { kind: 'question', text: '想买哪个产品？', options: [], cards: [], needs } }]);
  await state.run();
  assert.equal(state.saved?.cards[0]?.title, 'ChatGPT Plus');
  assert.deepEqual(state.saved?.needs.budget, needs.budget);
  assert.equal(state.saved?.needs.purpose, '写代码');
  assert.equal(state.saved?.text, '这条报价可以先看，具体条件见商品详情。');
  assert.match(state.saved?.cards[0]?.caveats.join(' ') ?? '', /报价/u);
  assert.equal(state.saved?.cards[0]?.offer?.shop, '测试商铺');
});

test('a correction to Plus finds the standard product beyond unrelated search hits and preserves other needs', async () => {
  const fixture = shoppingFixture();
  const go = { id: '1', name: 'ChatGPT Go', platform: 'openai', kind: '订阅' };
  const plus = { ...go, id: '42', name: 'ChatGPT Plus' };
  const needs = { ...fixture.needs, platform: 'openai', product: 'ChatGPT Go',
    budget: { amount: '80', currency: 'CNY', basis: 'purchase' as const } };
  const state = harness([
    { intent: 'recommend', patch: { product: 'ChatGPT Plus' },
      evidence: [{ field: 'product', quote: '我要的是plus' }], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], '我要的是plus', needs, {
    ...fixture.catalog,
    getProducts: async () => ({ items: [go, ...Array.from({ length: 5 }, (_, i) => ({ ...go, id: String(i + 2) })), plus] }),
    getProduct: async id => id === '42' ? plus : { ...go, id },
    getReferenceOffers: async () => [{ ...fixture.offer, shop: 'PLUSAI', name: 'Go会员官方直冲' }],
  });
  await state.run();
  assert.equal(state.saved?.kind, 'recommendation');
  assert.deepEqual(state.saved?.cards.map(card => card.title), ['ChatGPT Plus']);
  assert.deepEqual(state.saved?.needs, { ...needs, product: 'ChatGPT Plus' });
});

for (const resumed of [false, true]) test(`numeric duration separates from product names (resumed: ${resumed})`, async () => {
  const fixture = shoppingFixture();
  const product = { id: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '订阅' };
  const initial = { ...emptyShoppingNeeds(), ...(resumed ? { platform: 'openai', product: 'ChatGPT Plus 1个月' } : {}) };
  const state = harness([
    { intent: 'recommend', patch: resumed ? {} : { platform: 'openai', product: 'ChatGPT Plus 1个月' },
      evidence: resumed ? [] : [{ field: 'platform', quote: 'ChatGPT' }, { field: 'product', quote: 'ChatGPT Plus 1个月' }], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], 'ChatGPT Plus 1个月', initial, {
    getProducts: async () => ({ items: [product] }), getReferenceOffers: async query => {
      assert.deepEqual(query.tags, [{ name: 'duration', value: 30 }]);
      return [fixture.offer];
    },
  });
  await state.run();
  assert.equal(state.saved?.kind, 'recommendation');
  assert.deepEqual(state.saved?.needs, { ...initial, platform: 'openai', product: 'chatgpt plus', requiredTags: [{ name: 'duration', value: 30 }] });
});

for (const clearsTags of [false, true]) test(`follow-ups retain duration from previous product names (clears tags: ${clearsTags})`, async () => {
  const needs = { ...emptyShoppingNeeds(), platform: 'openai', product: 'ChatGPT Plus 1个月' };
  const state = harness([
    { intent: 'recommend', patch: { product: 'ChatGPT Plus', ...(clearsTags ? { requiredTags: [] } : {}) },
      evidence: [{ field: 'product', quote: 'Plus' }, ...(clearsTags ? [{ field: 'requiredTags', quote: '再找一个' }] : [])], question: null, options: [] },
  ], 'Plus，再找一个', needs);
  await state.run();
  assert.equal(state.saved?.kind, clearsTags ? 'question' : 'no_match');
  assert.deepEqual(state.saved?.needs.requiredTags, [{ name: 'duration', value: 30 }]);
});

test('duration embedded in a product name cannot override a conflicting requirement', async () => {
  const needs = { ...emptyShoppingNeeds(), platform: 'openai', product: 'ChatGPT Plus 1个月', requiredTags: [{ name: 'duration', value: 365 }] };
  const state = harness([{ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }], '继续找', needs, {
    getProducts: async () => { throw new Error('conflicting requirements must be clarified'); },
  });
  await state.run();
  assert.equal(state.saved?.kind, 'question');
  assert.deepEqual(state.saved?.needs, needs);
  assert.equal(state.generationCalls, 1);
});

test('unavailable Plus never falls back to a Go quote from PLUSAI', async () => {
  const fixture = shoppingFixture();
  const go = { id: '42', name: 'ChatGPT Go', platform: 'openai', kind: '订阅' };
  const state = harness([{ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    })],
    '继续推荐', { ...emptyShoppingNeeds(), platform: 'openai', product: 'ChatGPT Plus' }, {
      ...fixture.catalog, getProducts: async () => ({ items: [go] }), getProduct: async () => go,
    });
  await state.run();
  assert.equal(state.saved?.kind, 'no_match');
  assert.equal(state.saved?.cards.length, 0);
  assert.equal(state.saved?.needs.product, 'ChatGPT Plus');
  assert.equal(state.saved?.text, '暂时没找到符合要求的报价，可以调整预算或购买条件再找。');
  assert.equal(state.generationCalls, 1);
});

test('platform-only browsing uses authoritative catalog groups instead of guessing from the vendor name', async () => {
  const fixture = shoppingFixture();
  let metadataReads = 0;
  const needs = { ...emptyShoppingNeeds(), platform: 'email' };
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], '找邮箱', needs, {
    ...fixture.catalog, getProducts: async () => {
      metadataReads++;
      return { items: [{ id: '42', name: '邮箱', platform: 'google', platformGroup: 'email', kind: '账号与订阅' }] };
    },
  });
  await state.run();
  assert.ok(metadataReads >= 1);
  assert.equal(state.saved?.cards.length, 1);
  assert.equal(state.saved?.cards[0]?.title, '邮箱');
});

test('platform browsing skips standards without matching reference quotes before limiting products', async () => {
  const fixture = shoppingFixture();
  const read: string[] = [];
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: input.candidates.map(candidate => ({ productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id] })),
    }),
  ], '看看这个平台', { ...emptyShoppingNeeds(), platform: 'openai' }, {
    getProducts: async () => ({ items: Array.from({ length: 6 }, (_, i) => ({ id: String(i + 1), name: `套餐${i}`, platform: 'openai', kind: '订阅' })) }),
    getReferenceOffers: async query => {
      read.push(String(query.standardProductId));
      return query.standardProductId === '6' ? [fixture.offer] : [];
    },
  });
  await state.run();
  assert.deepEqual(read, ['1', '2', '3', '4', '5', '6']);
  assert.equal(state.saved?.kind, 'recommendation');
  assert.equal(state.saved?.cards[0]?.standardProductId, '6');
});

for (const alias of [false, true]) test(`complete product identity excludes partial matches (alias: ${alias})`, async () => {
  const fixture = shoppingFixture();
  const read: string[] = [];
  const identity = { family: 'zorvex', product: 'zorvex', tier: 'pro' };
  const name = alias ? 'Zorvex 优享' : 'Zorvex Pro';
  const products = [
    ...Array.from({ length: 5 }, (_, index) => ({
      id: String(index + 1), name: `Zorvex Pro 服务${index + 1}`, platform: 'fictional', kind: 'subscription',
    })),
    { id: '6', name, platform: 'fictional', kind: 'subscription', identity,
      identityNames: catalogIdentityNames(name, identity, alias ? ['Zorvex Pro'] : []) },
  ];
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], '找 Zorvex Pro', { ...emptyShoppingNeeds(), product: 'Zorvex Pro' }, {
    getProducts: async () => ({ items: products }),
    getReferenceOffers: async query => {
      read.push(String(query.standardProductId));
      return [{ ...fixture.offer, productId: String(query.standardProductId), price: query.standardProductId === '6' ? '1.00' : '30.00' }];
    },
  });
  await state.run();
  assert.equal(state.saved?.kind, 'recommendation');
  assert.ok(state.saved?.cards.some(card => card.standardProductId === '6'));
  assert.deepEqual(read, ['6']);
});

for (const [query, expectedId] of [
  ['Cursor Pro', '1'], ['Cursor Pro+', '2'], ['Cursor Pro Plus', '2'], ['Cursor pro_plus', '2'],
]) test(`generated Cursor identity metadata stays within the requested tier: ${query}`, async () => {
  const fixture = shoppingFixture();
  const read: string[] = [];
  const products = ['pro', 'pro_plus'].map((tier, index) => {
    const name = index ? 'Cursor Super' : 'Cursor Premium';
    const identity = { family: 'cursor', product: 'cursor', tier };
    return { id: String(index + 1), name, platform: 'Cursor', platformGroup: 'xai', kind: 'subscription', identity,
      identityNames: catalogIdentityNames(name, identity, index ? ['Cursor Pro+', 'Cursor Pro Plus'] : ['Cursor Pro']) };
  });
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], `找 ${query}`, { ...emptyShoppingNeeds(), platform: 'xai', product: query }, {
    getProducts: async () => ({ items: products }),
    getReferenceOffers: async input => {
      read.push(String(input.standardProductId));
      return [{ ...fixture.offer, productId: String(input.standardProductId), price: input.standardProductId === '2' ? '1.00' : '30.00' }];
    },
  });
  await state.run();
  assert.equal(state.saved?.kind, 'recommendation');
  assert.deepEqual(state.saved?.cards.map(card => card.standardProductId), [expectedId]);
  assert.deepEqual(read, [expectedId]);
});

for (const rejection of ['bulk', 'monthly-budget']) test(`ineligible ${rejection} quotes do not consume the standard limit`, async () => {
  const fixture = shoppingFixture();
  const read: string[] = [];
  const request: ShoppingNeeds = { ...emptyShoppingNeeds(), platform: 'openai',
    ...(rejection === 'monthly-budget' ? { budget: { amount: '80', currency: 'CNY', basis: 'month' as const } } : {}) };
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: input.candidates.slice(0, 3).map(candidate => ({
        productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id],
      })),
    }),
  ], '看看这个平台', request, {
    getProducts: async () => ({ items: Array.from({ length: 11 }, (_, index) => ({
      id: String(index + 1), name: `套餐${index + 1}`, platform: 'openai', kind: 'subscription',
    })) }),
    getReferenceOffers: async query => {
      const id = String(query.standardProductId);
      read.push(id);
      return [{ ...fixture.offer, productId: id,
        settlementQuantity: rejection === 'bulk' && Number(id) <= 5 ? 10 : 1,
        tags: [{ name: 'duration', value: rejection === 'monthly-budget' && Number(id) <= 5 ? 365 : 30 }],
      }];
    },
  });
  await state.run();
  assert.equal(state.saved?.kind, 'recommendation');
  assert.equal(state.saved?.cards.length, 3);
  assert.ok(state.saved?.cards.some(card => card.standardProductId === '6'));
  assert.ok(state.saved?.cards.every(card => Number(card.standardProductId) >= 6));
  assert.deepEqual(read, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
});

test('explicit platform overrides page context and survives a follow-up with the old page filter', async () => {
  const fixture = shoppingFixture();
  const explain = (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
    selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
  });
  const first = harness([{ intent: 'recommend', patch: { platform: 'anthropic', product: null },
    evidence: [{ field: 'platform', quote: 'Claude' }, { field: 'product', quote: '我想买Claude' }], question: null, options: [] }, explain],
  '当前页面筛选：ChatGPT / Codex\n我想买Claude', { ...fixture.needs, platform: 'openai', product: 'ChatGPT Plus' }, fixture.catalog);
  await first.run();
  const next = harness([{ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }, explain],
    '当前页面筛选：ChatGPT / Codex\n继续推荐', first.saved!.needs, fixture.catalog);
  await next.run();
  assert.equal(next.saved?.needs.platform, 'anthropic');
  assert.equal(next.saved?.needs.product, null);
  assert.equal(next.saved?.cards[0]?.title, 'Claude Pro');
});

test('quote snapshots bound merchant text, preserve terms or mark omissions, and omit unsafe links', async () => {
  const fixture = shoppingFixture();
  const explain = (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
    selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
  });
  Object.assign(fixture.offer, { name: '商品'.repeat(200), spec: '条款'.repeat(2000), productUrl: 'javascript:alert(1)' });
  const state = harness([{ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }, explain],
    '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.ok(state.saved?.cards[0]?.offer?.name.length! <= 240);
  assert.equal(state.saved?.cards[0]?.offer?.productUrl, '');
  assert.match(state.saved?.cards[0]?.offer?.spec ?? '', /完整/u);
});

test('correcting an omitted preferred quote discards prose about the original first card', async () => {
  const fixture = shoppingFixture();
  const expensive = { ...fixture.offer, productId: '10', price: '50.00', tags: [...fixture.offer.tags,
    { name: 'subscription_warranty', value: '质保 12 天' }] };
  const state = harness([{ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      assert.equal(input.candidates[0]!.productId, '9');
      const other = input.candidates.find(candidate => candidate.productId === '10')!;
      return { answer: { text: '第一条50元的代充可以先看。', evidenceIds: [other.evidence[0]!.id] },
        selections: [{ productId: other.productId, evidenceIds: [other.evidence[0]!.id] }] };
    }], '请推荐', { ...fixture.needs, preferences: ['lower_price'] },
    { ...fixture.catalog, getReferenceOffers: async () => [fixture.offer, expensive] });
  await state.run();
  assert.deepEqual(state.saved?.cards.map(card => card.productId), ['9', '10']);
  assert.match(state.saved?.cards[0]?.reasons.join(' ') ?? '', /代充/u);
  assert.match(state.saved!.text, /回答整理未完成/u);
  assert.doesNotMatch(state.saved!.text, /第一条50元/u);
  assert.equal(JSON.parse(state.logs[0]!).validationReason, 'preferred_candidate');
});

test('membership evidence and deterministic warranty values fit the card budget', async () => {
  const fixture = shoppingFixture();
  fixture.offer.membershipKind = 'account';
  fixture.offer.tags.push({ name: 'subscription_warranty', value: '质保 12 天' });
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string; text: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: '9', evidenceIds: input.candidates[0]!.evidence
        .filter(item => !/会员商品特性|订阅保障/u.test(item.text)).slice(0, 4).map(item => item.id) }],
    }),
  ], '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.match(state.saved?.cards[0]?.reasons.join(' ') ?? '', /成品号/u);
  assert.match(state.saved?.cards[0]?.caveats.join(' ') ?? '', /订阅保障：质保 12 天/u);
  assert.ok(state.saved!.cards[0]!.evidenceIds.length <= 8);
});

test('warranty explanations use the final forms and never refer to retired supporting tags', async () => {
  for (const text of ['什么是质保？', '订阅保障是什么意思？', '使用保障是什么意思？']) {
    const state = harness([{ intent: 'explain', patch: {}, evidence: [], question: null, options: [] },
      (input: { facts: Array<{ id: string; title: string }> }) => {
        const ids = input.facts.filter(fact => /保障/u.test(fact.title)).map(fact => fact.id);
        return { answer: { factIds: ids } };
      }], text);
    await state.run();
    assert.equal(state.saved?.kind, 'explanation');
    assert.match(state.saved!.text, /商家承诺真实充值/u);
    assert.match(state.saved!.text, /约定期限内持续使用/u);
    assert.doesNotMatch(state.saved!.text, /warranty_terms|保障条款/u);
    if (!text.startsWith('订阅保障')) assert.match(state.saved!.text, /仅保首次登录/u);
    assert.equal(state.generationCalls, 2);
  }
});

test('consultation explains membership categories without changing shopping needs or querying quotes', async () => {
  const needs = { ...emptyShoppingNeeds(), platform: 'openai', product: 'ChatGPT Plus',
    budget: { amount: '100', currency: 'CNY', basis: 'purchase' as const }, membershipKinds: ['top_up' as const] };
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [], requests: [{ tool: 'knowledge' }] },
    (input: { userText: string; facts: Array<{ id: string; title: string; text: string }> }) => {
      assert.equal(input.userText, '成品号和短期有什么区别？');
      const facts = input.facts.filter(fact => ['成品号', '短期'].includes(fact.title));
      assert.equal(facts.length, 2);
      return { answer: { factIds: facts.map(fact => fact.id) } };
    },
  ], '成品号和短期有什么区别？', needs, {
    getProducts: async () => { throw new Error('knowledge must not search quotes'); },
  });
  await state.run();
  assert.equal(state.saved?.kind, 'explanation');
  assert.deepEqual(state.saved?.needs, needs);
  assert.match(state.saved!.text, /25/u);
  assert.match(state.saved!.text, /没有保障承诺或交付方式不明确/u);
  assert.match(state.saved!.text, /不因未写具体天数归入短期/u);
  assert.doesNotMatch(state.saved!.text, /想买哪个|主要想用/u);
  assert.ok(state.saved!.sources?.some(source => source.path === '/guide'));
});

test('statistics use catalog totals without inheriting the previous shopping budget', async () => {
  const needs = { ...emptyShoppingNeeds(), platform: 'openai',
    budget: { amount: '100', currency: 'CNY', basis: 'purchase' as const } };
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'catalog', groupBy: 'total' }] },
  ], '本站总共有多少报价？', needs, {
    getCatalog: async input => {
      assert.equal(input.priceMax, undefined);
      assert.equal(input.platform, undefined);
      return { items: [], total: 42, offerTotal: 987, platformFacets: [] };
    },
    getCoverage: async () => ({ shopCount: 12, productCount: 1111 }),
  });
  await state.run();
  assert.deepEqual(state.saved?.needs, needs);
  assert.match(state.saved!.text, /987/u);
  assert.equal(state.generationCalls, 1);
});

test('consultation validates answer references before committing any output', async () => {
  for (const answer of [
    { text: '有{{missing}}条报价', evidenceIds: ['missing'] },
    { text: '参考 https://untrusted.invalid', evidenceIds: [] },
  ]) {
    const state = harness([
      { intent: 'answer', patch: {}, evidence: [], question: null, options: [] }, { answer },
    ], '介绍一下本站');
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.saved, null);
    assert.equal(state.generationCalls, 2);
  }
});

test('a page filter is context for consultation, not a permanent purchase constraint', async () => {
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    (input: { facts: Array<{ id: string; title: string }> }) => {
      const fact = input.facts.find(fact => fact.title === '成品号')!;
      return { answer: { factIds: [fact.id] } };
    },
  ], '当前页面筛选：ChatGPT / Codex\n成品号是什么？');
  await state.run();
  assert.deepEqual(state.saved?.needs, emptyShoppingNeeds());
});

test('an unresolved purchase product cannot block an unrelated knowledge question', async () => {
  const needs = { ...emptyShoppingNeeds(), product: '30天' };
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [] },
    (input: { facts: Array<{ id: string; title: string }> }) => {
      const fact = input.facts.find(fact => fact.title === '成品号')!;
      return { answer: { factIds: [fact.id] } };
    },
  ], '成品号是什么？', needs);
  await state.run();
  assert.equal(state.saved?.kind, 'explanation');
  assert.deepEqual(state.saved?.needs, needs);
  assert.equal(state.generationCalls, 2);
});

test('temporary statistics cannot silently clear confirmed restrictions', async () => {
  const needs = { ...emptyShoppingNeeds(), budget: { amount: '80', currency: 'CNY', basis: 'month' as const },
    requiredTags: [{ name: 'region', value: 'us' }] };
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'current', filters: { budget: null, requiredTags: [] },
        evidence: [{ field: 'budget', quote: '不要取消预算' }, { field: 'requiredTags', quote: '不要去掉地区要求' }] }] },
    { answer: { text: '请说明本次希望调整的条件。', evidenceIds: [] } },
  ], '按原条件统计，不要取消预算，不要去掉地区要求', needs, {
    getCatalog: async () => { throw new Error('must not query a widened scope'); },
  });
  await state.run();
  assert.match(state.saved!.text, /未.*明确|没有.*明确/u);
  assert.deepEqual(state.saved?.needs, needs);
});

test('an explicitly temporary budget removal changes only the data query', async () => {
  const needs = { ...emptyShoppingNeeds(), budget: { amount: '80', currency: 'CNY', basis: 'purchase' as const } };
  const state = harness([
    { intent: 'answer', patch: {}, evidence: [], question: null, options: [],
      requests: [{ tool: 'statistics', scope: 'current', filters: { budget: null },
        evidence: [{ field: 'budget', quote: '本次取消预算' }] }] },
    (input: { facts: Array<{ id: string; title: string }> }) => {
      const fact = input.facts.find(fact => fact.title === '目录总计')!;
      return { answer: { factIds: [fact.id] } };
    },
  ], '本次取消预算，统计数量', needs, {
    getCatalog: async input => {
      assert.equal(input.priceMax, undefined);
      return { items: [], total: 42, offerTotal: 987, platformFacets: [] };
    },
  });
  await state.run();
  assert.match(state.saved!.text, /987/u);
  assert.deepEqual(state.saved?.needs, needs);
});

test('recommendations resume confirmed needs after an intervening explanation', async () => {
  const fixture = shoppingFixture();
  const needs = { ...emptyShoppingNeeds(), platform: 'anthropic' };
  const history = [{ text: '成品号是什么？',
    reply: { kind: 'explanation' as const, text: '使用商家提供的账号。', needs, cards: [], options: [],
      sources: [{ title: '选购指南', path: '/guide' }] } }];
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> },
      messages: Parameters<StreamingCall>[0]['messages']) => {
      assert.equal(messages[1]?.content, history[0]!.text);
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }] };
    },
  ], '继续按刚才条件推荐', needs, fixture.catalog, history);
  await state.run();
  assert.deepEqual(state.saved?.needs, needs);
  assert.ok(state.saved?.cards.length);
});

test('mixed knowledge and recommendation share the second model call and preserve cards', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [], requests: [{ tool: 'knowledge' }] },
    (input: { facts: Array<{ id: string; title: string }>; candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      const fact = input.facts.find(fact => fact.title === '代充')!;
      return { selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
        answer: { factIds: [fact.id] } };
    },
  ], '解释一下代充，再帮我选', { ...emptyShoppingNeeds(), platform: 'anthropic' }, fixture.catalog);
  await state.run();
  assert.equal(state.saved?.kind, 'recommendation');
  assert.ok(state.saved!.cards.length);
  assert.match(state.saved!.text, /自己的账号/u);
  assert.equal(state.generationCalls, 2);
});

test('recommendation retains the capability evidence captured by the initial query', async () => {
  const fixture = shoppingFixture();
  let changed = false;
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      changed = true;
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }] };
    },
  ], '请推荐', fixture.needs, {
    ...fixture.catalog, resolvePublicProductIdentities: async identity => changed ? [] : fixture.catalog.resolvePublicProductIdentities!(identity),
  });
  await state.run();
  assert.equal(state.saved?.kind, 'recommendation');
  assert.equal(state.saved?.cards.length, 1);
  assert.equal(state.generationCalls, 2);
});

test('recommendation retains the requested product snapshot if the catalog changes during explanation', async () => {
  const fixture = shoppingFixture();
  const product = { id: '42', name: 'ChatGPT Plus', platform: 'openai', kind: '订阅' };
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => {
      product.name = 'ChatGPT Go';
      return { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }] };
    },
  ], '请推荐', { ...emptyShoppingNeeds(), platform: 'openai', product: 'ChatGPT Plus' }, {
    ...fixture.catalog, getProducts: async () => ({ items: [structuredClone(product)] }), getProduct: async () => product,
  });
  await state.run();
  assert.equal(state.saved?.kind, 'recommendation');
  assert.equal(state.saved?.cards[0]?.title, 'ChatGPT Plus');
  assert.equal(state.generationCalls, 2);
});

test('expired references cannot be sent for recommendation', async () => {
  const fixture = shoppingFixture();
  fixture.offer.priceStatus = 'expired';
  fixture.offer.priceExpiresAt = new Date(quoteNow.getTime() - 1).toISOString();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
  ], '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.equal(state.saved?.kind, 'no_match');
  assert.equal(state.saved?.cards.length, 0);
});

test('verified quotes with no expiry retain their captured price and time', async () => {
  const fixture = shoppingFixture();
  fixture.offer.priceExpiresAt = null;
  fixture.offer.inventoryExpiresAt = null;
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.equal(state.saved?.cards[0]?.price, '30.00');
  assert.equal(state.saved?.cards[0]?.capturedAt, quoteNow.toISOString());
  assert.equal(state.saved?.cards[0]?.priceExpiresAt, null);
});

test('PostgreSQL JSON timestamps with offsets and microseconds become canonical UTC card timestamps', async () => {
  const fixture = shoppingFixture();
  fixture.offer.capturedAt = fixture.offer.capturedAt.replace('Z', '123+00:00');
  fixture.offer.priceExpiresAt = fixture.offer.priceExpiresAt!.replace('Z', '123+00:00');
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.equal(state.saved?.cards[0]?.capturedAt, new Date(fixture.offer.capturedAt).toISOString());
  assert.equal(state.saved?.cards[0]?.priceExpiresAt, new Date(fixture.offer.priceExpiresAt).toISOString());
});

test('model cannot add free claims or references outside the actual candidate evidence', async () => {
  const fixture = shoppingFixture();
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    { answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: [{ productId: '9', evidenceIds: ['forged'] }], text: '保证不封号' },
  ], '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  assert.equal(state.saved!.cards[0]!.productId, fixture.offer.productId);
  assert.doesNotMatch(JSON.stringify(state.saved), /forged|保证不封号/u);
  assert.match(state.saved!.text, /回答整理未完成/u);
});

test('both warranty values are shown even when the model selects only a price reason', async () => {
  const fixture = shoppingFixture();
  fixture.offer.tags.push(
    { name: 'subscription_warranty', value: '质保（期限未注明）' },
    { name: 'usage_warranty', value: '首登' },
    { name: 'warranty_terms', value: '退役条款不再展示' },
  );
  const state = harness([
    { intent: 'recommend', patch: {}, evidence: [], question: null, options: [] },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], '请推荐', fixture.needs, fixture.catalog);
  await state.run();
  const warnings = state.saved?.cards[0]?.caveats.join(' ') ?? '';
  assert.match(warnings, /使用保障：首登/u);
  assert.match(warnings, /订阅保障：质保（期限未注明）/u);
  assert.doesNotMatch(warnings, /退役条款/u);
  assert.equal(state.saved?.cards[0]?.offer?.tags.some(tag => tag.name === 'warranty_terms'), false);
});

test('purpose-only requests without supporting product evidence continue with a question', async () => {
  for (const purpose of ['读论文', '学习', '做海报']) {
    const state = harness([{
      intent: 'recommend', patch: { purpose }, evidence: [{ field: 'purpose', quote: purpose }],
      question: null, options: [],
    }], purpose);
    await state.run();
    assert.equal(state.generationCalls, 1);
    assert.equal(state.saved?.kind, 'question');
    assert.equal(state.saved?.needs.purpose, purpose);
    assert.equal(state.saved?.cards.length, 0);
    assert.match(state.saved?.text ?? '', /平台|套餐/u);
    assert.ok(state.saved!.options.length > 0, 'the user can select a concrete next step');
  }
});

test('invalid understanding fails without pretending the user needs to answer another question', async () => {
  const state = harness([{ intent: 'recommend', patch: { budget: { amount: '1.00', currency: 'CNY', basis: 'purchase' } } }]);
  await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
  assert.equal(state.saved, null, 'unvalidated changes must never persist');
  assert.equal(state.generationCalls, 1, 'only an explicit user retry can send another request');
});

test('invalid understanding never replaces existing purchase conditions with a fallback', async () => {
  for (const selection of [{}, { platform: 'openai' }, { platform: 'openai', product: 'ChatGPT Plus' }]) {
    const needs: ShoppingNeeds = { ...emptyShoppingNeeds(), ...selection,
      budget: { amount: '80', currency: 'CNY', basis: 'purchase' },
      requiredTags: [{ name: 'sms_verification', value: 'verified' }] };
    const state = harness([{ intent: 'clarify', patch: { budget: null }, evidence: [], question: '预算已取消？', options: [] }], '读论文', needs);
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.saved, null);
  }
});

test('a platform selected after clarification resumes recommendations with the earlier user message in context', async () => {
  const first = harness([{ intent: 'recommend', patch: { purpose: '读论文' },
    evidence: [{ field: 'purpose', quote: '读论文' }], question: null, options: [] }], '读论文');
  await first.run();
  assert.equal(first.saved?.kind, 'question');
  assert.ok(first.saved?.options.includes('Claude'));
  const fixture = shoppingFixture();
  const next = harness([
    (input: { lastReply: { kind: string } }, messages: Parameters<StreamingCall>[0]['messages']) => {
      assert.equal(messages[1]?.content, '读论文');
      assert.equal(input.lastReply.kind, 'question');
      return { intent: 'recommend', patch: { platform: 'anthropic', product: 'Claude Pro' },
        evidence: [{ field: 'platform', quote: 'Claude' }, { field: 'product', quote: 'Claude Pro' }], question: null, options: [] };
    },
    (input: { candidates: Array<{ productId: string; evidence: Array<{ id: string }> }> }) => ({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] },
      selections: [{ productId: input.candidates[0]!.productId, evidenceIds: [input.candidates[0]!.evidence[0]!.id] }],
    }),
  ], 'Claude Pro', first.saved!.needs, {
    ...fixture.catalog, getProducts: async () => ({ items: [{ id: '42', name: 'Claude Pro', platform: 'anthropic', kind: '订阅' }] }),
  }, [{ text: '读论文', reply: first.saved! }]);
  await next.run();
  assert.equal(next.saved?.kind, 'recommendation');
  assert.equal(next.saved?.cards[0]?.standardProductId, '42');
  assert.equal(next.saved?.needs.purpose, '读论文');
});

for (const [platform, name] of [['openai', 'ChatGPT'], ['anthropic', 'Claude'], ['google', 'Gemini']]) {
  test(`answering ${name} advances the conversation and preserves earlier conditions`, async () => {
    const needs = { ...emptyShoppingNeeds(), purpose: '写代码', budget: { amount: '80.00', currency: 'CNY', basis: 'month' as const } };
    const previous: AssistantReply = { kind: 'question', text: '你想了解哪个平台或套餐？可以选一个，也可以直接输入名称。',
      options: ['ChatGPT', 'Claude', 'Gemini'], needs, cards: [] };
    const state = harness([{ intent: 'recommend', patch: { platform }, evidence: [{ field: 'platform', quote: name }], question: null, options: [] }],
      name, needs, { resolvePublicProductIdentities: async () => [], getReferenceOffers: async () => [] }, [{ text: '写代码', reply: previous }]);
    await state.run();
    assert.equal(state.saved?.kind, 'no_match');
    assert.deepEqual(state.saved?.needs, { ...needs, platform });
    assert.deepEqual(state.saved?.options, []);

    for (const output of [{ intent: 'clarify' }, { intent: 'clarify', patch: {}, evidence: [], question: previous.text, options: previous.options }]) {
      const invalid = harness([output], name, needs, {}, [{ text: '写代码', reply: previous }]);
      await assert.rejects(invalid.run(), /MODEL_INVALID_RESPONSE/u);
      assert.equal(invalid.saved, null, 'an ignored answer must not be stored as another successful question');
    }
  });
}

test('model cannot silently clear an existing hard requirement while changing the purpose', async () => {
  const needs = { ...emptyShoppingNeeds(), requiredTags: [{ name: 'sms_verification', value: 'verified' }] };
  const state = harness([{
    intent: 'recommend', patch: { requiredTags: [] },
    evidence: [{ field: 'requiredTags', quote: '写代码' }], question: null, options: [],
  }], '我想写代码', needs);
  await state.run();
  assert.deepEqual(state.saved?.needs.requiredTags, needs.requiredTags);
  assert.equal(state.saved?.kind, 'question');
  assert.equal(state.generationCalls, 1);
});

test('follow-up cannot silently drop a product selection on the same platform', async () => {
  const needs = { ...emptyShoppingNeeds(), platform: 'openai', product: 'ChatGPT Plus' };
  const state = harness([{ intent: 'recommend', patch: { product: null },
    evidence: [{ field: 'product', quote: '继续推荐' }], question: null, options: [] }], '继续推荐', needs);
  await state.run();
  assert.equal(state.saved?.needs.product, 'ChatGPT Plus');
  assert.equal(state.saved?.kind, 'question');
});

test('questions and cropped evidence cannot remove the budget from a recommendation or quote', async () => {
  const needs = { ...emptyShoppingNeeds(), budget: { amount: '80.00', currency: 'CNY', basis: 'purchase' as const } };
  for (const [intent, text, quote] of [
    ['recommend', '可以帮我看看吗', '可以'],
    ['recommend', '不要取消预算', '取消预算'],
    ['recommend', '可以取消预算吗？', '取消预算'],
    ['recommend', '取消地区限制，保留预算', '取消地区限制'],
    ['recommend', '预算改成150元', '预算改成150元'],
    ['quote', '现在多少钱', '现在多少钱'],
  ] as const) {
    const state = harness([{
      intent, patch: { budget: null }, evidence: [{ field: 'budget', quote }], question: null, options: [],
    }], text, needs);
    await state.run();
    assert.deepEqual(state.saved?.needs, needs, text);
    assert.equal(state.saved?.kind, 'question', text);
    assert.equal(state.generationCalls, 1);
  }
});

test('a higher budget needs the stated amount and an explicit adjustment', async () => {
  const needs = { ...emptyShoppingNeeds(), budget: { amount: '80.00', currency: 'CNY', basis: 'purchase' as const } };
  const budget = { ...needs.budget, amount: '150.00' };
  for (const [text, quote, allowed] of [
    ['看看150元的', '150元', false], ['不要把预算改成150元', '预算改成150元', false],
    ['预算改成1150元', '预算改成1150元', false], ['把预算提高到150元', '预算提高到150元', true],
  ] as const) {
    const state = harness([{
      intent: 'recommend', patch: { budget }, evidence: [{ field: 'budget', quote }], question: null, options: [],
    }], text, needs);
    await state.run();
    assert.deepEqual(state.saved?.needs.budget, allowed ? budget : needs.budget, text);
    if (!allowed) assert.equal(state.saved?.kind, 'question', text);
  }
});

test('negated consent never clears an existing hard requirement', async () => {
  const needs = {
    ...emptyShoppingNeeds(), requiredTags: [{ name: 'sms_verification', value: 'verified' }],
    budget: { amount: '80.00', currency: 'CNY', basis: 'purchase' as const },
  };
  for (const [text, field, patch] of [
    ['不接受共享', 'requiredTags', { requiredTags: [] }],
    ['不要取消预算', 'budget', { budget: null }],
    ['不要放宽独享要求', 'requiredTags', { requiredTags: [] }],
  ] as const) {
    const state = harness([{
      intent: 'recommend', patch, evidence: [{ field, quote: text }], question: null, options: [],
    }], text, needs);
    await state.run();
    assert.deepEqual(state.saved?.needs, needs, text);
    assert.equal(state.saved?.kind, 'question');
  }
});

test('explicitly allowing shared accounts or removing a budget can relax those requirements', async () => {
  const needs = {
    ...emptyShoppingNeeds(), requiredTags: [{ name: 'sms_verification', value: 'verified' }],
    budget: { amount: '80.00', currency: 'CNY', basis: 'purchase' as const },
  };
  const state = harness([{
    intent: 'recommend', patch: { requiredTags: [], budget: null },
    evidence: [{ field: 'requiredTags', quote: '共享也行' }, { field: 'budget', quote: '不限制预算' }],
    question: null, options: [],
  }], '共享也行，不限制预算', needs);
  await state.run();
  assert.deepEqual(state.saved?.needs.requiredTags, []);
  assert.equal(state.saved?.needs.budget, null);
});

test('aborted turns never start model work or commit an answer', async () => {
  const state = harness([]);
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(state.run(controller.signal), /cancelled/u);
  assert.equal(state.generationCalls, 0);
  assert.equal(state.saved, null);
});

test('an omitted platform answer cannot produce the same server-generated clarification again', async () => {
  const needs = { ...emptyShoppingNeeds(), purpose: '读论文' };
  const first = harness([{ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }], '读论文', needs);
  await first.run();
  assert.equal(first.saved?.kind, 'question');
  const next = harness([{ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] }],
    'ChatGPT', first.saved!.needs, {}, [{ text: '读论文', reply: first.saved! }]);
  await assert.rejects(next.run(), /MODEL_INVALID_RESPONSE/u);
  assert.equal(next.saved, null);
});
