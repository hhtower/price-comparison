import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyShoppingNeeds, type AssistantReply } from '@price-comparison/catalog/assistant-contract';
import { ASSISTANT_STYLE_PROMPT } from '@price-comparison/catalog/assistant-style';
import { createStreamingCall } from '../src/ai/llm-runtime.js';
import { AssistantService } from '../src/assistant/assistant.service.js';
import type { AssistantRepository } from '../src/assistant/assistant.repository.js';
import type { CatalogService } from '../src/catalog/catalog.service.js';
import type { ClaimedJob } from '../src/jobs/jobs.repository.js';
import type { AssistantReasoning } from '../src/assistant/assistant-reasoning.js';
import { StructuredLogger } from '../src/observability/request-context.js';

const environment = { AI_BASE_URL: 'http://model.invalid/v1', AI_API_KEY: 'local-mock', AI_TIMEOUT_MS: '200', AI_MAX_OUTPUT_BYTES: '16384' };
const output = JSON.stringify({ intent: 'clarify', patch: {}, evidence: [], question: '主要用来做什么？', options: ['工作', '学习'] });
const background = [{ speaker: 'internal-member', text: '群里正在讨论套餐区别' }];

function fixture(fetcher: typeof fetch, env = environment, recommend = false, onClose?: () => void) {
  let committed = 0;
  let requests = 0;
  let finishes = 0;
  let saved: AssistantReply | null = null;
  const history: Array<{ text: string; reply: AssistantReply }> = [];
  const thoughts: string[] = [];
  let progressClosed = 0;
  const logs: string[] = [];
  const repository = {
    readTurnContext: async () => ({
      snapshot: { id: '1', sessionId: '11111111-1111-4111-8111-111111111111', inputText: '帮我选商品', expectedRevision: 0 },
      needs: { ...emptyShoppingNeeds(), ...recommend ? { platform: 'fictional', product: 'Fictional subscription' } : {} }, history,
      deadlineAt: new Date(Date.now() + 10_000), background,
    }),
    reserveModelRequest: async () => { requests++; },
    finishModelRequest: async () => { finishes++; },
    setPhase: async () => {},
    completeTurn: async ({ reply }: { reply: AssistantReply }) => { saved = reply; committed++; },
  } as unknown as AssistantRepository;
  const job: ClaimedJob = { kind: 'assistant_turn', id: 1n, attempts: 1n, claimed_by: 'test', lease_until: new Date(Date.now() + 30_000), row: { claim_token: 'claim' } };
  const product = { id: '1', name: 'Fictional subscription', platform: 'fictional', kind: 'subscription' };
  const capturedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const offers = Array.from({ length: 5 }, (_, index) => ({ productId: String(index + 1), shopId: '1', shop: 'Fixture',
    name: 'Fixture quote', price: String(10 + index), currency: 'CNY', priceStatus: 'verified', inStock: true, stale: false,
    settlementQuantity: 1, capturedAt, priceExpiresAt: expiresAt, inventoryExpiresAt: expiresAt,
    tags: [{ name: 'duration', value: 30 }], spec: '', productUrl: 'https://example.invalid',
  }));
  const catalog = { getProducts: async () => ({ items: [product] }), getProduct: async () => product,
    getReferenceOffers: async () => offers,
  } as unknown as CatalogService;
  const reasoning = { start: async (key: string) => {
    assert.equal(key, '11111111-1111-4111-8111-111111111111:1');
    return { append: async (text: string) => { thoughts.push(text); }, close: async () => { progressClosed++; onClose?.(); } };
  } } as unknown as AssistantReasoning;
  const service = new AssistantService(repository, catalog, createStreamingCall(env, fetcher), 'mock', undefined, reasoning,
    new StructuredLogger(line => logs.push(line)));
  return { run: (signal = new AbortController().signal) => service.runTurn(job, signal), thoughts, logs, history, catalog,
    get progressClosed() { return progressClosed; }, get saved() { return saved; }, get committed() { return committed; }, get requests() { return requests; }, get finishes() { return finishes; } };
}

function stream(parts: string[], finishReason = 'stop') {
  return new Response('data: {"id":"r1","model":"mock","choices":[{"delta":{"reasoning_content":"先看需求"}}]}\n\n' + parts.map((content, index) => `data: ${JSON.stringify({
    id: 'r1', model: 'mock', choices: [{ index: 0, delta: { content }, ...(index === parts.length - 1 ? { finish_reason: finishReason } : {}) }],
  })}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

const discover = JSON.stringify({ requests: [{ tool: 'products', scope: 'catalog' }] });

test('agent follow-up streams aggregate each tool decision and persist only the complete final answer', async () => {
  let count = 0;
  const state = fixture(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.stream, true);
    const input = JSON.parse(request.messages.at(-2).content);
    assert.deepEqual(input.background, background);
    assert.deepEqual(request.response_format, input.observations?.length ? { type: 'json_object' } : undefined);
    const response = [consultation, discover,
      JSON.stringify({ answer: { factIds: input.facts?.filter((fact: { critical?: boolean }) => fact.critical)
        .map((fact: { id: string }) => fact.id) } })][count++]!;
    return stream([response.slice(0, 17), response.slice(17)]);
  });
  await state.run();
  assert.equal(state.requests, 3);
  assert.equal(state.finishes, 3);
  assert.equal(state.committed, 1);
  assert.match(state.saved!.text, /目录数据暂时不可用/u);
  assert.deepEqual(state.logs, []);
});

for (const [label, parts, reason] of [
  ['truncated tool response', [discover], 'length'],
  ['malformed tool JSON', ['{"requests":'], 'stop'],
  ['unsupported tool', ['{"requests":[{"tool":"shell","command":"private-command"}]}'], 'stop'],
] as const) {
  test(`${label} during a follow-up never persists or retries`, async () => {
    let count = 0;
    const state = fixture(async () => ++count === 1 ? stream([consultation]) : stream([...parts], reason));
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 2);
    assert.equal(state.committed, 0);
    assert.doesNotMatch(state.logs.join(''), /private-command/u);
  });
}

for (const cancellation of [false, true]) {
  test(`follow-up ${cancellation ? 'cancellation' : 'timeout'} aborts the shared stream without saving intermediate observations`, async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let count = 0;
    const state = fixture(async (_url, init) => {
      if (++count === 1) return stream([consultation]);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        started();
      });
    }, { ...environment, AI_TIMEOUT_MS: cancellation ? '200' : '20' });
    const running = state.run(controller.signal);
    await ready;
    if (cancellation) controller.abort(new Error('cancelled'));
    await assert.rejects(running);
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 1);
    assert.equal(state.committed, 0);
  });
}

test('fragmented JSON is aggregated by shared transport and committed once only after validation', async () => {
  const state = fixture(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.stream, true);
    assert.equal(request.response_format, undefined);
    assert.equal(request.max_tokens, 8192);
    assert.deepEqual(request.messages.map((message: { role: string }) => message.role), ['system', 'user', 'user']);
    assert.ok(request.messages[0].content.endsWith(ASSISTANT_STYLE_PROMPT),
      'Visible style must remain explicit after the domain and protocol instructions');
    const examples = [...request.messages[0].content.matchAll(/<output>\s*([\s\S]*?)<\/output>/gu)];
    assert.equal(examples.length, 6);
    for (const example of examples) {
      assert.deepEqual(Object.keys(JSON.parse(example[1]!)).sort(), ['evidence', 'intent', 'options', 'patch', 'question']);
    }
    const context = JSON.parse(request.messages.at(-2).content);
    assert.equal(Object.hasOwn(context, 'userText'), false);
    assert.equal(Object.hasOwn(context, 'history'), false);
    assert.deepEqual(request.messages.at(-1), { role: 'user', content: '帮我选商品' });
    return stream([output.slice(0, 8), output.slice(8, 30), output.slice(30)]);
  });
  await state.run();
  assert.equal(state.committed, 1);
  assert.equal(state.requests, 1);
  assert.equal(state.finishes, 1);
  assert.deepEqual(state.thoughts, ['先看需求']);
  assert.equal(state.progressClosed, 1);
  assert.doesNotMatch(JSON.stringify(state.saved), /先看需求/u);
});

test('a conversational JSON reply cannot masquerade as a validated understanding', async () => {
  const state = fixture(async () => stream(['{"reply":"private-model-text","next_question":"private-model-text"}']));
  await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
  assert.equal(state.committed, 0);
  assert.equal(state.requests, 1);
  assert.equal(state.finishes, 1);
  assert.equal(JSON.parse(state.logs[0]!).validationReason, 'understanding_fields');
  assert.doesNotMatch(state.logs.join(''), /private-model-text/u);
});

test('ordinary conversation can finish directly from supplied knowledge without a planning JSON roundtrip', async () => {
  const text = '成品号已包含订阅保障，短期商品的保障较短或条件不明确。';
  const state = fixture(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.response_format, undefined);
    const input = JSON.parse(request.messages.at(-2).content);
    assert.ok(input.knowledge.some((fact: { title: string }) => fact.title === '短期'));
    return stream([text.slice(0, 9), text.slice(9)]);
  });
  await state.run();
  assert.equal(state.requests, 1);
  assert.equal(state.committed, 1);
  assert.equal(state.saved!.text, text);
  assert.deepEqual(state.saved!.needs, emptyShoppingNeeds());
  assert.deepEqual(state.saved!.cards, []);
});

test('cancellation while closing reasoning prevents direct-answer persistence', async () => {
  const controller = new AbortController();
  const state = fixture(async () => stream(['普通回答已完整返回。']), environment, false,
    () => controller.abort(new Error('cancelled during progress close')));
  await assert.rejects(state.run(controller.signal), /cancelled during progress close/u);
  assert.equal(state.requests, 1);
  assert.equal(state.progressClosed, 1);
  assert.equal(state.committed, 0);
});

test('fragmented final factIds are resolved only against supplied facts', async () => {
  const state = fixture(async (_url, init) => {
    const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content);
    if (!input.facts) return stream([consultation]);
    const short = input.facts.find((fact: { title: string }) => fact.title === '短期');
    const response = JSON.stringify({ answer: { factIds: [short.id] } });
    return stream([response.slice(0, 14), response.slice(14, 25), response.slice(25)]);
  });
  await state.run();
  assert.equal(state.requests, 2);
  assert.equal(state.committed, 1);
  assert.match(state.saved!.text, /25/u);
  assert.doesNotMatch(state.saved!.text, /\{\{/u);
});

for (const [label, opening, closing] of [
  ['JSON fence', '```json\n', '\n```'],
  ['plain fence', '```\n', '\n```'],
  ['CRLF and whitespace', ' \r\n```JSON \r\n', '\r\n```\r\n '],
] as const) {
  test(`complete ${label} preserves JSON strings and commits only the validated reply`, async () => {
    const response = opening + output.replace('主要用来做什么？', '主要用来做什么？包含标记```json') + closing;
    const state = fixture(async () => stream([response.slice(0, 2), response.slice(2, 14), response.slice(14)]));
    await state.run();
    assert.equal(state.saved?.text, '主要用来做什么？包含标记```json');
    assert.equal(state.committed, 1);
    assert.equal(state.requests, 1);
    assert.equal(state.finishes, 1);
    assert.deepEqual(state.logs, []);
  });
}

for (const [label, parts, reason] of [
  ['truncated', [output.slice(0, 20)], 'length'],
  ['invalid JSON', ['{"intent":'], 'stop'],
  ['invalid schema', ['{"intent":"clarify"}'], 'stop'],
  ['unclosed fence', ['```json\n' + output], 'stop'],
  ['fenced invalid JSON', ['```json\n{"intent":\n```'], 'stop'],
  ['fenced invalid schema', ['```json\n{"intent":"clarify"}\n```'], 'stop'],
  ['commentary before fence', ['private-model-text\n```json\n' + output + '\n```'], 'stop'],
  ['commentary after fence', ['```json\n' + output + '\n```\nprivate-model-text'], 'stop'],
  ['multiple fenced objects', ['```json\n' + output + '\n```\n```json\n' + output + '\n```'], 'stop'],
  ['complete fence but truncated stream', ['```json\n' + output + '\n```'], 'length'],
] as const) {
  test(`${label} understanding fails without committing a misleading follow-up or retrying automatically`, async () => {
    const state = fixture(async () => stream([...parts], reason));
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.committed, 0);
    assert.equal(state.finishes, 1);
    assert.equal(state.saved, null);
    assert.equal(state.requests, 1);
    assert.deepEqual(state.thoughts, ['先看需求']);
    assert.equal(state.progressClosed, 1);
    assert.doesNotMatch(state.logs.join(''), /private-model-text|主要用来做什么/u);
  });
}

test('oversize stream with unknown request outcome cannot commit a fallback', async () => {
  const state = fixture(async () => stream(['x'.repeat(17000)]));
  await assert.rejects(state.run(), /MODEL_UNAVAILABLE/u);
  assert.equal(state.committed, 0);
  assert.equal(state.finishes, 0);
  assert.equal(state.requests, 1);
});

test('provider timeout aborts fetch and leaves no partial answer', async () => {
  let aborted = false;
  const state = fixture(async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal?.reason); }, { once: true });
  }), { ...environment, AI_TIMEOUT_MS: '20' });
  await assert.rejects(state.run());
  assert.equal(aborted, true);
  assert.equal(state.progressClosed, 1);
  assert.equal(state.committed, 0);
  assert.equal(state.requests, 1);
});

test('user cancellation aborts the same shared transport signal', async () => {
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const state = fixture(async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    started();
  }));
  const pending = state.run(controller.signal);
  await ready;
  controller.abort(new Error('cancelled'));
  await assert.rejects(pending, /cancelled/u);
  assert.equal(state.progressClosed, 1);
  assert.equal(state.committed, 0);
  assert.equal(state.requests, 1);
});

const recommendation = JSON.stringify({ intent: 'recommend', patch: {}, evidence: [], question: null, options: [] });

for (const [changes, validationReason] of [
  [{ extra: 'private-model-text' }, 'understanding_fields'],
  [{ patch: { purpose: 'private-model-text' } }, 'understanding_missing_evidence'],
  [{ patch: { purpose: 'private-model-text' }, evidence: [{ field: 'purpose', quote: 'private-model-text' }] }, 'understanding_evidence_quote'],
  [{ patch: { budget: { amount: 80, currency: 'CNY', basis: 'purchase' } } }, 'understanding_amount'],
  [{ patch: { requiredTags: [{ name: 'delivery', value: 'private-model-text' }] } }, 'understanding_requiredTags'],
  [{ options: ['private-model-text'] }, 'understanding_question_options'],
  [{ intent: 'clarify', question: 'https://private-model-text.invalid' }, 'understanding_unsafe_clarification'],
] as const) {
  test(`understanding diagnostics identify ${validationReason} without exposing model output`, async () => {
    const response = JSON.stringify({ ...JSON.parse(recommendation), ...changes });
    const state = fixture(async () => stream([response]));
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    const records = state.logs.map(line => JSON.parse(line));
    assert.equal(records.length, 1);
    assert.equal(records[0].phase, 'understanding');
    assert.equal(records[0].validationReason, validationReason);
    assert.doesNotMatch(state.logs.join(''), /private-model-text|先看需求|帮我选商品/u);
    assert.equal(state.committed, 0);
    assert.equal(state.requests, 1);
    assert.equal(state.finishes, 1);
  });
}

for (const [label, response, validationReason] of [
  ['empty content', '', 'empty_content'],
  ['invalid JSON', '{"private-model-text":', 'invalid_json'],
  ['wrong schema', '{"selections":[]}', 'explanation_schema'],
  ['wrong selection schema', '{"selections":[{"productId":1,"evidenceIds":["unknown"]}]}', 'selection_schema'],
  ['empty evidence', '{"selections":[{"productId":"1","evidenceIds":[]}]}', 'evidence_count'],
  ['duplicate evidence', '{"selections":[{"productId":"1","evidenceIds":["private-model-text","private-model-text"]}]}', 'duplicate_evidence'],
  ['unknown product', '{"selections":[{"productId":"private-model-text","evidenceIds":["unknown"]}]}', 'unknown_product'],
  ['unknown evidence', '{"selections":[{"productId":"1","evidenceIds":["private-model-text"]}]}', 'unknown_evidence'],
] as const) {
  test(`reranking diagnostics identify ${label} and save only a complete factual fallback`, async () => {
    const state = fixture(async (_url, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content);
      return input.candidates ? stream([response]) : stream([recommendation]);
    }, environment, true);
    await state.run();
    const records = state.logs.map(line => JSON.parse(line));
    assert.equal(records.length, 1);
    assert.equal(records[0].message, 'assistant.validation_failed');
    assert.equal(records[0].turnId, '1');
    assert.equal(records[0].phase, 'explaining');
    assert.equal(records[0].validationReason, validationReason);
    assert.equal(records[0].recovered, true);
    assert.doesNotMatch(state.logs.join(''), /private-model-text|先看需求|帮我选商品/u);
    assert.equal(state.committed, 1);
    assert.match(state.saved!.text, /回答整理未完成/u);
    assert.ok(state.saved!.cards.length > 0);
    assert.ok(state.saved!.cards.every(card => ['1', '2', '3', '4', '5'].includes(card.productId)));
    assert.doesNotMatch(JSON.stringify(state.saved), /private-model-text|unknown/u);
    assert.equal(state.requests, 2);
    assert.equal(state.progressClosed, 1);
  });
}

for (const fenced of [false, true]) {
  test(`semantic reranking uses fragmented ${fenced ? 'fenced' : 'plain'} JSON and persists one complete recommendation`, async () => {
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      const input = JSON.parse(request.messages.at(-2).content);
      assert.deepEqual(request.response_format, input.candidates ? { type: 'json_object' } : undefined);
      if (!input.candidates) return stream(fenced ? ['```json\n', recommendation, '\n```'] : [recommendation]);
      assert.equal(input.candidates.length, 5);
      assert.equal(input.candidates[0].evidence[0].id, 'c1e1');
      assert.equal(input.candidates[1].evidence[0].id, 'c2e1');
      assert.doesNotMatch(JSON.stringify(input.candidates), /candidate:[a-f0-9]{32}/u);
      const response = JSON.stringify({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] }, selections: input.candidates.slice(0, 3).map((candidate: { productId: string; evidence: Array<{ id: string }> }) => ({
        productId: candidate.productId, evidenceIds: [candidate.evidence[0]!.id],
      })) });
      return stream([...(fenced ? ['```json\n'] : []), response.slice(0, 20), response.slice(20, 70), response.slice(70), ...(fenced ? ['\n```'] : [])]);
    }, environment, true);
    await state.run();
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 2);
    assert.equal(state.committed, 1);
    assert.ok(state.saved?.cards.length);
    assert.equal(state.saved.text, '这条报价可以先看，具体条件见商品详情。');
    assert.ok(state.saved.cards.every(card => card.evidenceIds.every(id => /^candidate:[a-f0-9]{32}$/u.test(id))));
    assert.deepEqual(state.logs, []);
  });
}

for (const [label, parts, reason] of [
  ['truncated', ['{"selections":['], 'length'],
  ['invalid JSON', ['{"selections":'], 'stop'],
  ['invalid schema', ['{"selections":[]}'], 'stop'],
  ['invented candidate', ['{"selections":[{"productId":"invented","evidenceIds":["invented"]}]}'], 'stop'],
  ['oversize', ['x'.repeat(17000)], 'stop'],
] as const) {
  test(`semantic reranking ${label} response never persists a partial recommendation`, async () => {
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      return JSON.parse(request.messages.at(-2).content).candidates ? stream([...parts], reason) : stream([recommendation]);
    }, environment, true);
    if (['invalid JSON', 'invalid schema', 'invented candidate'].includes(label)) {
      await state.run();
      assert.equal(state.committed, 1);
      assert.match(state.saved!.text, /回答整理未完成/u);
      assert.ok(state.saved!.cards.every(card => ['1', '2', '3', '4', '5'].includes(card.productId)));
      assert.doesNotMatch(JSON.stringify(state.saved), /invented/u);
    } else {
      await assert.rejects(state.run());
      assert.equal(state.committed, 0);
    }
    assert.equal(state.requests, 2);
  });
}

for (const cancel of [false, true]) {
  test(`semantic reranking ${cancel ? 'cancellation' : 'timeout'} aborts the shared stream without persistence`, async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let aborted = false;
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      if (!JSON.parse(request.messages.at(-2).content).candidates) return stream([recommendation]);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal?.reason); }, { once: true });
        started();
      });
    }, { ...environment, AI_TIMEOUT_MS: cancel ? '2000' : '20' }, true);
    const pending = state.run(controller.signal);
    await ready;
    if (cancel) controller.abort(new Error('cancelled'));
    await assert.rejects(pending);
    assert.equal(aborted, true);
    assert.equal(state.requests, 2);
    assert.equal(state.committed, 0);
  });
}

const consultation = JSON.stringify({ intent: 'answer', patch: {}, evidence: [], question: null, options: [],
  requests: [{ tool: 'knowledge' }] });

test('streamed calls keep native history before context JSON and the final current user text', async () => {
  const state = fixture(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.stream, true);
    assert.deepEqual(request.messages.map((message: { role: string }) => message.role),
      ['system', 'user', 'assistant', 'user', 'assistant', 'user', 'user']);
    assert.deepEqual(request.messages.slice(1, -2), [
      { role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'Follow-up question' }, { role: 'assistant', content: 'Follow-up answer' },
    ]);
    const input = JSON.parse(request.messages.at(-2).content);
    assert.equal(Object.hasOwn(input, 'userText'), false);
    assert.equal(Object.hasOwn(input, 'history'), false);
    assert.deepEqual(request.messages.at(-1), { role: 'user', content: '帮我选商品' });
    assert.doesNotMatch(JSON.stringify(request.messages), /private-history-artifact/u);
    return stream(input.facts ? ['A complete ', 'natural explanation.'] : [consultation]);
  });
  for (const [text, answer] of [['Earlier question', 'Earlier answer'], ['Follow-up question', 'Follow-up answer']]) {
    state.history.push({ text: text!, reply: { kind: 'explanation', text: answer!, options: [],
      needs: emptyShoppingNeeds(), cards: [], details: [{ title: 'Artifact', text: 'private-history-artifact' }] } });
  }
  await state.run();
  assert.equal(state.requests, 2);
  assert.equal(state.finishes, 2);
  assert.equal(state.committed, 1);
  assert.equal(state.saved!.text, 'A complete natural explanation.');
});

for (const detail of [false, true]) {
  test(`streamed consultation exposes ${detail ? 'full requested detail' : 'only short facts'} and retains the complete artifact`, async () => {
    const summary = '下单前请核对是否适用、实付总价、使用期限，以及出问题后的处理方式。';
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      const input = JSON.parse(request.messages.at(-2).content);
      const facts = input.facts ?? input.knowledge;
      for (const fact of facts) assert.deepEqual(Object.keys(fact).sort(), ['id', 'text', 'title']);
      const fact = facts.find((item: { title: string }) => item.title === '下单核对');
      if (!input.facts || !detail) assert.equal(fact.text, summary);
      else assert.match(fact.text, /兑换截止时间不等于使用期限/u);
      const response = input.facts ? JSON.stringify({ answer: { factIds: [fact.id] } })
        : JSON.stringify({ ...JSON.parse(consultation), detail });
      return stream([response.slice(0, 16), response.slice(16, 27), response.slice(27)]);
    });
    await state.run();
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 2);
    assert.equal(state.committed, 1);
    assert.equal(state.saved!.text, summary);
    assert.equal(state.saved!.details?.[0]?.summary, summary);
    assert.equal(state.saved!.details?.[0]?.path, '/guide');
    assert.match(state.saved!.details![0]!.text, /兑换截止时间不等于使用期限/u);
  });
}

for (const cancel of [false, true]) {
  test(`one initial critical request ${cancel ? 'still respects cancellation before persistence' : 'streams its plan once and saves the notice without another model call'}`, async () => {
    const controller = new AbortController();
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      assert.equal(state.requests, 1, 'a critical notice must not trigger an answer model call');
      const response = JSON.stringify({ ...JSON.parse(consultation), requests: [{ tool: 'history', scope: 'current' }] });
      return stream([response.slice(0, 21), response.slice(21)]);
    }, environment, false, cancel ? () => controller.abort(new Error('cancelled during notice close')) : undefined);
    if (cancel) {
      await assert.rejects(state.run(controller.signal), /cancelled during notice close/u);
      assert.equal(state.committed, 0);
      assert.equal(state.saved, null);
    } else {
      await state.run();
      assert.equal(state.committed, 1);
      assert.match(state.saved!.text, /请指定可唯一确定的公开商品后查询历史/u);
      assert.doesNotMatch(state.saved!.text, /查询时间/u);
      assert.match(state.saved!.details![0]!.text, /查询时间/u);
      assert.equal(state.saved!.details![0]!.summary, state.saved!.text);
    }
    assert.equal(state.requests, 1);
    assert.equal(state.finishes, 1);
    assert.equal(state.progressClosed, 1);
  });
}

for (const detail of [false, true]) {
  test(`${detail ? 'explicit detail' : 'multiple initial requests'} prevents critical-notice short circuiting`, async () => {
    const explanation = 'Specify a product before asking for its history.';
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      const input = JSON.parse(request.messages.at(-2).content);
      if (!input.facts) return stream([JSON.stringify({ ...JSON.parse(consultation), detail,
        requests: [...detail ? [] : [{ tool: 'knowledge' }], { tool: 'history', scope: 'current' }] })]);
      assert.deepEqual(request.response_format, detail ? undefined : { type: 'json_object' });
      const notice = input.facts.find((fact: { critical?: boolean }) => fact.critical);
      const response = detail ? explanation : JSON.stringify({ answer: { factIds: [notice.id] } });
      return stream([response.slice(0, 18), response.slice(18)]);
    });
    await state.run();
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 2);
    assert.equal(state.committed, 1);
    assert.match(state.saved!.text, /请指定可唯一确定的公开商品后查询历史/u);
    if (detail) assert.ok(state.saved!.text.includes(explanation));
    assert.deepEqual(state.logs, []);
  });
}

test('empty history still selects requested date and day facts in a second JSON stream', async () => {
  let scopeSummary = '';
  const state = fixture(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.stream, true);
    const input = JSON.parse(request.messages.at(-2).content);
    if (!input.facts) return stream([JSON.stringify({ ...JSON.parse(consultation), requests: [
      { tool: 'history', scope: 'catalog', filters: { product: '商品' }, evidence: [{ field: 'product', quote: '商品' }] },
    ] })]);
    assert.deepEqual(request.response_format, { type: 'json_object' });
    assert.equal(input.observations.length, 1);
    const scope = input.facts.find((fact: { title: string }) => fact.title === '历史筛选范围');
    assert.ok(scope);
    assert.match(scope.text, /^商品近30天；CNY；全部类别；查询于\d{4}-\d{2}-\d{2}T[\d:.]+Z。$/u);
    scopeSummary = scope.text;
    const selected = ['历史查询窗口', '历史记录天数', '价格历史']
      .map(title => input.facts.find((fact: { title: string }) => fact.title === title));
    assert.deepEqual(selected.map(fact => fact.critical === true), [false, false, true]);
    const response = JSON.stringify({ answer: { factIds: selected.map(fact => fact.id) } });
    return stream([response.slice(0, 19), response.slice(19, 30), response.slice(30)]);
  });
  state.catalog.getProducts = async () => ({ items: [{ id: '1', name: '商品', platform: 'openai', kind: 'subscription' }] });
  state.catalog.getPriceHistory = async () => ({ currency: 'CNY', days: 30,
    startDate: '2026-11-01', endDate: '2026-11-30', points: [] });
  await state.run();
  assert.equal(state.requests, 2);
  assert.equal(state.finishes, 2);
  assert.equal(state.committed, 1);
  assert.match(state.saved!.text, /2026-11-01至2026-11-30/u);
  assert.match(state.saved!.text, /有0天的价格记录/u);
  assert.match(state.saved!.text, /暂无历史价格记录/u);
  assert.equal(state.saved!.details?.length, 4);
  const scope = state.saved!.details!.find(detail => detail.title === '历史筛选范围');
  assert.ok(scope);
  assert.equal(scope.summary, scopeSummary);
  assert.equal(scope.path, '/products/1');
  assert.match(scope.text, /查询时间 .*；范围：全目录（本次筛选）。商品 商品；币种 CNY（默认币种）；类别 全部类别；2026-11-01 至 2026-11-30/u);
  assert.deepEqual(state.logs, []);
});

for (const format of ['factIds', 'plain text', 'JSON string', 'prose object', 'explicit detail'] as const) {
  test(`statistics ${format} ${['factIds', 'explicit detail'].includes(format) ? 'saves a validated answer' : 'is rejected and saves only a factual fallback'}`, async () => {
    const detail = format === 'explicit detail';
    const prose = 'private-statistics-prose';
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      const input = JSON.parse(request.messages.at(-2).content);
      if (!input.facts) return stream([JSON.stringify({ ...JSON.parse(consultation), detail,
        requests: [{ tool: 'statistics', scope: 'catalog' }] })]);
      assert.deepEqual(request.response_format, detail ? undefined : { type: 'json_object' });
      const fact = input.facts.find((item: { title: string }) => item.title === '目录总计');
      const response = format === 'factIds' ? JSON.stringify({ answer: { factIds: [fact.id] } })
        : format === 'JSON string' ? JSON.stringify(prose)
          : format === 'prose object' ? JSON.stringify({ answer: { text: prose, evidenceIds: [fact.id] } }) : prose;
      return stream([response.slice(0, 15), response.slice(15, 25), response.slice(25)]);
    });
    state.catalog.getCatalog = async () => ({ total: 7, offerTotal: 11, items: [], platformFacets: [] });
    state.catalog.getCoverage = async () => ({ shopCount: 2, productCount: 11 });
    await state.run();
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 2);
    assert.equal(state.committed, 1);
    if (format === 'factIds') {
      assert.equal(state.saved!.text, '公开目录：标准商品 7 个，报价 11 条（CNY）。');
      assert.deepEqual(state.logs, []);
    } else if (detail) {
      assert.equal(state.saved!.text, prose);
      assert.deepEqual(state.logs, []);
    } else {
      assert.match(state.saved!.text, /回答整理未完成/u);
      assert.match(state.saved!.text, /标准商品 7 个，报价 11 条/u);
      assert.doesNotMatch(JSON.stringify(state.saved), /private-statistics-prose/u);
      assert.equal(state.logs.length, 1);
      assert.equal(JSON.parse(state.logs[0]!).recovered, true);
      assert.equal(JSON.parse(state.logs[0]!).validationReason,
        format === 'plain text' ? 'invalid_json' : 'consultation_schema');
      assert.doesNotMatch(state.logs.join(''), /private-statistics-prose/u);
    }
  });
}

test('consultation uses two fragmented shared streams and commits sourced facts once', async () => {
  const state = fixture(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.stream, true);
    const input = JSON.parse(request.messages.at(-2).content);
    assert.deepEqual(input.background, background);
    if (!input.facts) return stream([consultation.slice(0, 17), consultation.slice(17)]);
    const fact = input.facts.find((item: { title: string }) => item.title === '短期');
    const result = JSON.stringify({ answer: { factIds: [fact.id] } });
    return stream([result.slice(0, 15), result.slice(15, 33), result.slice(33)]);
  });
  await state.run();
  assert.equal(state.requests, 2);
  assert.equal(state.committed, 1);
  assert.equal(state.saved?.kind, 'explanation');
  assert.match(state.saved!.text, /没有保障承诺或交付方式不明确/u);
  assert.match(state.saved!.text, /不因未写具体天数归入短期/u);
  assert.equal(state.saved?.sources?.[0]?.path, '/guide');
});

for (const [label, response, reason] of [
  ['truncated', '{"answer":', 'length'],
  ['invalid JSON', '{"answer":', 'stop'],
  ['unknown source', '{"answer":{"factIds":["d999"]}}', 'stop'],
  ['truncated factIds', '{"answer":{"factIds":["d1', 'length'],
  ['complete factIds with truncated stream', '{"answer":{"factIds":["d1"]}}', 'length'],
  ['mixed factIds and text', '{"answer":{"factIds":["d1"],"text":"private-model-text"}}', 'stop'],
  ['mixed factIds and prose evidence', '{"answer":{"factIds":["d1"],"text":"private-model-text","evidenceIds":["d1"]}}', 'stop'],
  ['legacy inline placeholder', '{"answer":{"text":"{{d1}}","evidenceIds":["d1"]}}', 'stop'],
] as const) {
  test(`consultation ${label} never saves a partial explanation`, async () => {
    const state = fixture(async (_url, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content);
      return input.facts ? stream([response.slice(0, 16), response.slice(16)], reason) : stream([consultation]);
    });
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 2);
    assert.equal(state.committed, 0);
    assert.equal(state.saved, null);
    assert.doesNotMatch(state.logs.join(''), /private-model-text/u);
  });
}

for (const encoded of [false, true]) {
  test(`completed ordinary consultation accepts ${encoded ? 'a JSON string' : 'plain text'} without forcing a reply object`, async () => {
    const text = '成品号已包含订阅保障；短期包括不足25天的商品，报价一直要结合条件看。';
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.response_format, undefined);
      const input = JSON.parse(request.messages.at(-2).content);
      const response = input.facts ? encoded ? JSON.stringify(text) : text : consultation;
      return stream([response.slice(0, 13), response.slice(13)]);
    });
    await state.run();
    assert.equal(state.requests, 2);
    assert.equal(state.committed, 1);
    assert.equal(state.saved!.text, text);
    assert.deepEqual(state.saved!.cards, []);
    assert.deepEqual(state.logs, []);
  });
}

for (const text of ['甲\n\n乙\n\n丙\n\n丁', '字'.repeat(201)]) {
  test(`complete consultation is reformatted atomically (${text.length} chars)`, async () => {
    const state = fixture(async (_url, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content);
      const response = input.facts ? JSON.stringify({ answer: { text, evidenceIds: [] } }) : consultation;
      return stream([response.slice(0, 19), response.slice(19)]);
    });
    await state.run();
    assert.equal(state.requests, 2);
    assert.equal(state.committed, 1);
    assert.equal(state.saved!.messages!.join('').replace(/\s/gu, ''), text.replace(/\s/gu, ''));
    assert.ok(state.saved!.messages!.every(message => message.length <= 200));
  });
}

for (const cancel of [false, true]) {
  test(`consultation answer ${cancel ? 'cancellation' : 'timeout'} uses the shared abort without persistence`, async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let aborted = false;
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      if (!JSON.parse(request.messages.at(-2).content).facts) return stream([consultation]);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal?.reason); }, { once: true });
        started();
      });
    }, { ...environment, AI_TIMEOUT_MS: cancel ? '2000' : '20' });
    const pending = state.run(controller.signal);
    await ready;
    if (cancel) controller.abort(new Error('cancelled'));
    await assert.rejects(pending);
    assert.equal(aborted, true);
    assert.equal(state.requests, 2);
    assert.equal(state.committed, 0);
  });
}
