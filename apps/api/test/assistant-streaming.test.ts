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
  const thoughts: string[] = [];
  let progressClosed = 0;
  const logs: string[] = [];
  const repository = {
    readTurnContext: async () => ({
      snapshot: { id: '1', sessionId: '11111111-1111-4111-8111-111111111111', inputText: '帮我选商品', expectedRevision: 0 },
      needs: { ...emptyShoppingNeeds(), ...recommend ? { platform: 'fictional', product: 'Fictional subscription' } : {} }, history: [],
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
  return { run: (signal = new AbortController().signal) => service.runTurn(job, signal), thoughts, logs,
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
    assert.deepEqual(JSON.parse(request.messages.at(-1).content).background, background);
    const response = [consultation, discover,
      JSON.stringify({ answer: { text: '目前无法核实商品，请稍后再查。', evidenceIds: [] } })][count++]!;
    return stream([response.slice(0, 17), response.slice(17)]);
  });
  await state.run();
  assert.equal(state.requests, 3);
  assert.equal(state.finishes, 3);
  assert.equal(state.committed, 1);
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
    assert.deepEqual(request.messages.map((message: { role: string }) => message.role), ['system', 'user']);
    assert.ok(request.messages[0].content.endsWith(ASSISTANT_STYLE_PROMPT),
      'Visible style must remain explicit after the domain and protocol instructions');
    const examples = [...request.messages[0].content.matchAll(/<output>\s*([\s\S]*?)<\/output>/gu)];
    assert.equal(examples.length, 6);
    for (const example of examples) {
      assert.deepEqual(Object.keys(JSON.parse(example[1]!)).sort(), ['evidence', 'intent', 'options', 'patch', 'question']);
    }
    assert.equal(JSON.parse(request.messages[1].content).userText, '帮我选商品');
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
    const input = JSON.parse(request.messages.at(-1).content);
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

test('plain final fact placeholders are resolved only against supplied facts', async () => {
  const state = fixture(async (_url, init) => {
    const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-1).content);
    if (!input.facts) return stream([consultation]);
    const short = input.facts.find((fact: { title: string }) => fact.title === '短期');
    return stream([`{{${short.id}}}`]);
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
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-1).content);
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
      const input = JSON.parse(request.messages.at(-1).content);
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
      return JSON.parse(request.messages.at(-1).content).candidates ? stream([...parts], reason) : stream([recommendation]);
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
      if (!JSON.parse(request.messages.at(-1).content).candidates) return stream([recommendation]);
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

test('consultation uses two fragmented shared streams and commits sourced facts once', async () => {
  const state = fixture(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.stream, true);
    const input = JSON.parse(request.messages.at(-1).content);
    assert.deepEqual(input.background, background);
    if (!input.facts) return stream([consultation.slice(0, 17), consultation.slice(17)]);
    const fact = input.facts.find((item: { title: string }) => item.title === '短期');
    const result = JSON.stringify({ answer: { text: `{{${fact.id}}}`, evidenceIds: [fact.id] } });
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
  ['unknown source', '{"answer":{"text":"{{d999}}","evidenceIds":["d999"]}}', 'stop'],
] as const) {
  test(`consultation ${label} never saves a partial explanation`, async () => {
    const state = fixture(async (_url, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-1).content);
      return input.facts ? stream([response], reason) : stream([consultation]);
    });
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.requests, 2);
    assert.equal(state.committed, 0);
  });
}

for (const encoded of [false, true]) {
  test(`completed ordinary consultation accepts ${encoded ? 'a JSON string' : 'plain text'} without forcing a reply object`, async () => {
    const text = '成品号已包含订阅保障；短期包括不足25天的商品，报价一直要结合条件看。';
    const state = fixture(async (_url, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-1).content);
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
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-1).content);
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
      if (!JSON.parse(request.messages.at(-1).content).facts) return stream([consultation]);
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
