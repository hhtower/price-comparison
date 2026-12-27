import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyShoppingNeeds, type AssistantReply } from '@price-comparison/catalog/assistant-contract';
import { ASSISTANT_STYLE_PROMPT } from '@price-comparison/catalog/assistant-style';
import { createStreamingCall, type StreamingUsage } from '../src/ai/llm-runtime.js';
import { AssistantService } from '../src/assistant/assistant.service.js';
import type { AssistantRepository } from '../src/assistant/assistant.repository.js';
import type { CatalogService } from '../src/catalog/catalog.service.js';
import type { ClaimedJob } from '../src/jobs/jobs.repository.js';
import type { AssistantReasoning } from '../src/assistant/assistant-reasoning.js';
import { StructuredLogger } from '../src/observability/request-context.js';

const environment = { AI_BASE_URL: 'http://model.invalid/v1', AI_API_KEY: 'local-mock', AI_TIMEOUT_MS: '200', AI_MAX_OUTPUT_BYTES: '16384' };
const output = JSON.stringify({ intent: 'clarify', patch: {}, evidence: [], question: '主要用来做什么？', options: ['工作', '学习'] });
const background = [{ speaker: 'internal-member', text: '群里正在讨论套餐区别' }];
const approvedReview = JSON.stringify({ supported: true, feedback: '', correction: null });

function fixture(fetcher: typeof fetch, env = environment, recommend = false, onClose?: () => void,
  reviewFetcher: typeof fetch = async () => stream([approvedReview.slice(0, 17), approvedReview.slice(17)])) {
  let committed = 0;
  let requests = 0;
  let finishes = 0;
  let generationRequests = 0;
  let reviewRequests = 0;
  const usages: Array<StreamingUsage | null> = [];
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
    finishModelRequest: async (_id: string, _worker: string, _claim: string, usage: StreamingUsage | null) => {
      finishes++;
      usages.push(usage);
    },
    setPhase: async () => {},
    recordIssue: async () => {},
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
  const service = new AssistantService(repository, catalog, createStreamingCall(env, async (url, init) => {
    const request = JSON.parse(String(init?.body));
    if (Object.hasOwn(JSON.parse(request.messages.at(-2).content), 'review')) {
      reviewRequests++;
      assert.equal(request.stream, true);
      assert.deepEqual(request.response_format, { type: 'json_object' });
      return reviewFetcher(url, init);
    }
    generationRequests++;
    return fetcher(url, init);
  }), 'mock', undefined, reasoning,
    new StructuredLogger(line => logs.push(line)));
  return { run: (signal = new AbortController().signal) => service.runTurn(job, signal), repository, thoughts, logs, history, catalog, usages,
    get generationRequests() { return generationRequests; }, get reviewRequests() { return reviewRequests; },
    get progressClosed() { return progressClosed; }, get saved() { return saved; }, get committed() { return committed; }, get requests() { return requests; }, get finishes() { return finishes; } };
}

function stream(parts: string[], finishReason = 'stop',
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) {
  return new Response('data: {"id":"r1","model":"mock","choices":[{"delta":{"reasoning_content":"先看需求"}}]}\n\n' + parts.map((content, index) => `data: ${JSON.stringify({
    id: 'r1', model: 'mock', choices: [{ index: 0, delta: { content }, ...(index === parts.length - 1 ? { finish_reason: finishReason } : {}) }],
  })}\n\n`).join('') + (usage ? `data: ${JSON.stringify({ id: 'r1', model: 'mock', choices: [], usage })}\n\n` : '')
    + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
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
  test(`${label} during a follow-up fails without persistence after at most one length recovery`, async () => {
    let count = 0;
    const state = fixture(async () => ++count === 1 ? stream([consultation]) : stream([...parts], reason));
    if (label === 'unsupported tool') { await state.run(); assert.equal(state.saved?.kind, 'question'); }
    else await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.requests, 2 + Number(reason === 'length'));
    assert.equal(state.finishes, 2 + Number(reason === 'length'));
    assert.equal(state.committed, Number(label === 'unsupported tool'));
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
      assert.deepEqual(Object.keys(JSON.parse(example[1]!)).sort(), ['detail', 'evidence', 'intent', 'options', 'patch', 'question']);
    }
    const context = JSON.parse(request.messages.at(-2).content);
    assert.equal(Object.hasOwn(context, 'userText'), false);
    assert.equal(Object.hasOwn(context, 'history'), false);
    assert.deepEqual(request.messages.at(-1), { role: 'user', content: '帮我选商品' });
    return stream([output.slice(0, 8), output.slice(8, 30), output.slice(30)]);
  });
  await state.run();
  assert.equal(state.committed, 1);
  assert.equal(state.requests, 2);
  assert.equal(state.finishes, 2);
  assert.equal(state.generationRequests, 1);
  assert.equal(state.reviewRequests, 1);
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

test('ordinary conversation finishes from supplied knowledge after review without a planning JSON roundtrip', async () => {
  const text = '成品号已包含订阅保障，短期商品的保障较短或条件不明确。';
  const state = fixture(async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.equal(request.response_format, undefined);
    const input = JSON.parse(request.messages.at(-2).content);
    assert.ok(input.knowledge.some((fact: { title: string }) => fact.title === '短期'));
    return stream([text.slice(0, 9), text.slice(9)]);
  });
  await state.run();
  assert.equal(state.requests, 2);
  assert.equal(state.finishes, 2);
  assert.equal(state.generationRequests, 1);
  assert.equal(state.reviewRequests, 1);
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
  assert.equal(state.requests, 2);
  assert.equal(state.finishes, 2);
  assert.equal(state.generationRequests, 1);
  assert.equal(state.reviewRequests, 1);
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
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 2);
    assert.equal(state.generationRequests, 1);
    assert.equal(state.reviewRequests, 1);
    assert.deepEqual(state.logs, []);
  });
}

for (const field of ['question', 'options'] as const) {
  test(`unsupported clarification ${field} reaches review and rejection returns only a safe question`, async () => {
    const understanding = { intent: 'clarify', patch: {}, evidence: [],
      question: field === 'question' ? '现在8元有货，付款马上可用，要买吗？' : '你想了解哪个套餐？',
      options: field === 'options' ? ['8元现货，付款马上可用'] : ['继续了解'] };
    const state = fixture(async () => stream([JSON.stringify(understanding)]), environment, false, undefined,
      async (_url, init) => {
        const review = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content).review;
        assert.equal(review.draft, understanding.question);
        assert.deepEqual(review.draftOptions, understanding.options);
        assert.equal(state.committed, 0);
        assert.equal(state.saved, null);
        return stream([JSON.stringify({ supported: false, feedback: '价格、库存和交付没有依据。', correction: null })]);
      });
    await state.run();
    assert.equal(state.requests, 2);
    assert.equal(state.finishes, 2);
    assert.equal(state.generationRequests, 1);
    assert.equal(state.reviewRequests, 1);
    assert.equal(state.committed, 1);
    assert.equal(state.saved?.kind, 'question');
    assert.doesNotMatch(JSON.stringify(state.saved), /private-unreviewed-draft|private-review-feedback/u);
  });
}

test('clarification correction drops unapproved options and commits only after independent approval', async () => {
  const understanding = { intent: 'clarify', patch: {}, evidence: [],
    question: '你想了解哪个套餐？', options: ['8元现货，付款马上可用'] };
  const corrected = '目前还没有核实报价，你想了解哪个套餐？';
  const state = fixture(async () => stream([JSON.stringify(understanding)]), environment, false, undefined,
    async (_url, init) => {
      const review = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content).review;
      assert.equal(state.committed, 0);
      assert.equal(state.saved, null);
      assert.equal(review.draft, state.reviewRequests === 1 ? understanding.question : corrected);
      assert.equal(review.allowCorrection, state.reviewRequests === 1);
      if (state.reviewRequests === 1) assert.deepEqual(review.draftOptions, understanding.options);
      else assert.equal(Object.hasOwn(review, 'draftOptions'), false);
      const verdict = state.reviewRequests === 1
        ? JSON.stringify({ supported: false, feedback: '选项中的价格和库存未核实。', correction: { text: corrected } })
        : approvedReview;
      return stream([verdict.slice(0, 17), verdict.slice(17)]);
    });
  await state.run();
  assert.equal(state.requests, 3);
  assert.equal(state.finishes, 3);
  assert.equal(state.generationRequests, 1);
  assert.equal(state.reviewRequests, 2);
  assert.equal(state.committed, 1);
  assert.equal(state.saved!.kind, 'question');
  assert.equal(state.saved!.text, corrected);
  assert.deepEqual(state.saved!.messages, [corrected]);
  assert.deepEqual(state.saved!.options, []);
  assert.doesNotMatch(JSON.stringify(state.saved), /8元|现货|马上可用/u);
});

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
  test(`${label} understanding fails without committing after at most one length recovery`, async () => {
    const state = fixture(async () => stream([...parts], reason));
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.committed, 0);
    assert.equal(state.finishes, 1 + Number(reason === 'length'));
    assert.equal(state.saved, null);
    assert.equal(state.requests, 1 + Number(reason === 'length'));
    assert.deepEqual(state.thoughts, Array.from({ length: 1 + Number(reason === 'length') }, () => '先看需求'));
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
const reviewDraft = 'private-unreviewed-draft';
const quoteGeneration: typeof fetch = async (_url, init) => {
  const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content);
  if (!input.candidates) return stream([recommendation]);
  const response = JSON.stringify({ answer: { text: reviewDraft, evidenceIds: [] } });
  return stream([response.slice(0, 19), response.slice(19)]);
};

test('review budget aborts the stream, closes accounting and saves only confirmed quote facts', async context => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  context.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms > 5000 ? 30 : ms));
  const state = fixture(quoteGeneration, environment, true, undefined, async (_url, init) => {
    const signal = init!.signal!;
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    throw new Error('unreachable');
  });
  const keepAlive = setTimeout(() => {}, 1000);
  context.after(() => clearTimeout(keepAlive));
  await state.run();
  assert.equal(state.requests, state.finishes);
  assert.equal(state.committed, 1);
  assert.match(state.saved!.text, /查到单份/u);
  assert.doesNotMatch(JSON.stringify(state.saved), /private-unreviewed-draft/u);
  assert.equal(JSON.parse(state.logs[0]!).validationReason, 'consultation_review_timeout');
});

test('a fragmented review approves selected quote prose only after its complete SSE verdict', async context => {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  context.after(() => release());
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const state = fixture(quoteGeneration, environment, true, undefined, async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    assert.deepEqual(request.messages.map((message: { role: string }) => message.role), ['system', 'user', 'user']);
    assert.deepEqual(request.messages.at(-1), { role: 'user', content: '帮我选商品' });
    const input = JSON.parse(request.messages.at(-2).content);
    assert.deepEqual(Object.keys(input), ['review']);
    assert.equal(input.review.draft, reviewDraft);
    assert.equal(input.review.allowCorrection, true);
    assert.equal(input.review.maxChars, 160);
    assert.equal(Object.hasOwn(input.review, 'displayedText'), false);
    assert.equal(input.review.quotes.length, 3);
    assert.equal(input.review.quotes[0].productId, '1');
    assert.ok(input.review.facts.some((fact: { id: string }) => fact.id === 'c1e1'));
    assert.doesNotMatch(JSON.stringify(request.messages), /private-history-assertion/u);
    const wire = await stream([approvedReview.slice(0, 18), approvedReview.slice(18)]).text();
    const boundary = wire.indexOf('\n\n', wire.indexOf('"content"')) + 2;
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(wire.slice(0, boundary)));
        started();
        await released;
        const bytes = new TextEncoder().encode(wire.slice(boundary));
        for (let index = 0; index < bytes.length; index += 7) controller.enqueue(bytes.slice(index, index + 7));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  state.history.push({ text: 'Earlier question', reply: { kind: 'explanation', text: 'private-history-assertion',
    needs: emptyShoppingNeeds(), options: [], cards: [] } });
  const running = state.run();
  await Promise.race([ready, running.then(() => { throw new Error('turn finished before review'); })]);
  assert.equal(state.committed, 0);
  assert.equal(state.saved, null);
  assert.equal(state.requests, 3);
  assert.equal(state.finishes, 2);
  assert.doesNotMatch(JSON.stringify([state.thoughts, state.logs]), /private-unreviewed-draft|private-history-assertion/u);
  release();
  await running;
  assert.equal(state.generationRequests, 2);
  assert.equal(state.reviewRequests, 1);
  assert.equal(state.finishes, 3);
  assert.equal(state.committed, 1);
  assert.equal(state.saved!.text, reviewDraft);
  assert.equal(state.saved!.cards.length, 3);
  assert.deepEqual(state.thoughts, ['先看需求', '先看需求'], 'review reasoning is not published');
});

test('a review correction is persisted only after a second independent approval within four requests', async () => {
  const corrected = 'A corrected answer supported by the quote.';
  const state = fixture(quoteGeneration, environment, true, undefined, async (_url, init) => {
    const review = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content).review;
    assert.equal(state.committed, 0);
    assert.equal(state.saved, null);
    assert.equal(review.draft, state.reviewRequests === 1 ? reviewDraft : corrected);
    assert.equal(review.allowCorrection, state.reviewRequests === 1);
    const response = state.reviewRequests === 1 ? JSON.stringify({ supported: false, feedback: 'private-review-feedback',
      correction: { text: corrected, evidenceIds: ['c1e1'] } }) : approvedReview;
    return stream([response.slice(0, 13), response.slice(13, 47), response.slice(47)]);
  });
  await state.run();
  assert.equal(state.requests, 4);
  assert.equal(state.finishes, 4);
  assert.equal(state.generationRequests, 2);
  assert.equal(state.reviewRequests, 2);
  assert.equal(state.committed, 1);
  assert.equal(state.saved!.text, corrected);
  assert.equal(state.saved!.cards.length, 3);
  assert.doesNotMatch(JSON.stringify([state.saved, state.logs, state.thoughts]),
    /private-unreviewed-draft|private-review-feedback/u);
});

test('a confirmed 524 recovers the current model call and still independently reviews the answer', async () => {
  const state = fixture(async () => state.generationRequests === 1
    ? new Response('private gateway error', { status: 524 }) : stream([output]));
  await state.run();
  assert.equal(state.generationRequests, 2);
  assert.equal(state.reviewRequests, 1);
  assert.equal(state.requests, 3);
  assert.equal(state.finishes, 3);
  assert.equal(state.committed, 1);
  assert.doesNotMatch(JSON.stringify(state.logs), /private gateway error/u);
});

test('the fourth logical call can recover length without repeating generation or persisting an unapproved correction', async () => {
  const budgets: number[] = [];
  const reviewed: string[] = [];
  const corrected = 'A corrected answer supported by the quote.';
  const state = fixture(quoteGeneration, environment, true, undefined, async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    budgets.push(request.max_tokens);
    reviewed.push(request.messages.at(-2).content);
    assert.equal(state.committed, 0);
    if (state.reviewRequests === 1) return stream([JSON.stringify({ supported: false, feedback: 'fix',
      correction: { text: corrected, evidenceIds: ['c1e1'] } })]);
    return state.reviewRequests === 2 ? stream([''], 'length') : stream([approvedReview]);
  });
  await state.run();
  assert.deepEqual(budgets, [8192, 8192, 16384]);
  assert.equal(reviewed[1], reviewed[2]);
  assert.equal(state.requests, 5);
  assert.equal(state.finishes, 5);
  assert.equal(state.generationRequests, 2);
  assert.equal(state.committed, 1);
  assert.equal(state.saved!.text, corrected);
});

test('two recoveries are shared across the turn and allow exactly six physical requests', async () => {
  const state = fixture(async (url, init) => state.generationRequests === 1
    ? new Response('temporary', { status: 503 }) : quoteGeneration(url, init), environment, true, undefined,
  async () => state.reviewRequests === 1 ? stream([JSON.stringify({ supported: false, feedback: 'fix',
    correction: { text: 'A supported correction.', evidenceIds: ['c1e1'] } })])
    : state.reviewRequests === 2 ? stream([''], 'length') : stream([approvedReview]));
  await state.run();
  assert.equal(state.requests, 6);
  assert.equal(state.finishes, 6);
  assert.equal(state.generationRequests, 3);
  assert.equal(state.reviewRequests, 3);
  assert.equal(state.committed, 1);
});

test('confirmed failure accounting must succeed before recovery can send again', async () => {
  const state = fixture(async () => new Response('temporary', { status: 524 }));
  state.repository.finishModelRequest = async () => { throw Object.assign(new Error('database unavailable'), { status: 503 }); };
  await assert.rejects(state.run(), /MODEL_UNAVAILABLE/u);
  assert.equal(state.requests, 1);
  assert.equal(state.generationRequests, 1);
  assert.equal(state.committed, 0);
});

test('a third logical request cannot recover after two earlier requests consumed the shared recovery budget', async () => {
  const budgets: number[] = [];
  const state = fixture(async (url, init) => {
    budgets.push(JSON.parse(String(init?.body)).max_tokens);
    return [1, 3].includes(state.generationRequests) ? stream([''], 'length') : quoteGeneration(url, init);
  }, environment, true, undefined, async (_url, init) => {
    budgets.push(JSON.parse(String(init?.body)).max_tokens);
    return stream([''], 'length');
  });
  await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
  assert.deepEqual(budgets, [8192, 16384, 8192, 16384, 8192]);
  assert.equal(state.requests, 5);
  assert.equal(state.finishes, 5);
  assert.equal(state.generationRequests, 4);
  assert.equal(state.reviewRequests, 1);
  assert.equal(state.committed, 0);
  assert.equal(state.saved, null);
});

for (const recovers of [true, false]) {
  test(`failed length usage is recorded separately when recovery ${recovers ? 'succeeds' : 'also fails'}`, async () => {
    const exhausted = { prompt_tokens: 10, completion_tokens: 8192, total_tokens: 8202 };
    const completed = { prompt_tokens: 11, completion_tokens: 20, total_tokens: 31 };
    const reviewed = { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 };
    const state = fixture(async () => state.generationRequests === 1 || !recovers
      ? stream([''], 'length', exhausted) : stream([output], 'stop', completed),
    environment, false, undefined, async () => stream([approvedReview], 'stop', reviewed));
    if (recovers) await state.run();
    else await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    const failedUsage = { promptTokens: 10, completionTokens: 8192, totalTokens: 8202 };
    assert.deepEqual(state.usages, recovers ? [
      failedUsage, { promptTokens: 11, completionTokens: 20, totalTokens: 31 },
      { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
    ] : [failedUsage, failedUsage]);
    assert.equal(state.requests, recovers ? 3 : 2);
    assert.equal(state.finishes, recovers ? 3 : 2);
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, recovers ? 1 : 0);
    assert.equal(state.committed, recovers ? 1 : 0);
    if (!recovers) assert.equal(state.saved, null);
  });
}

test('a lease lost after confirmed failure accounting prevents the recovery from sending', async () => {
  const state = fixture(async () => stream([''], 'length'));
  const reserve = state.repository.reserveModelRequest.bind(state.repository);
  const finish = state.repository.finishModelRequest.bind(state.repository);
  let owned = true;
  state.repository.reserveModelRequest = async (...args) => {
    if (!owned) throw Object.assign(new Error('lease lost'), { status: 503 });
    return reserve(...args);
  };
  state.repository.finishModelRequest = async (...args) => {
    await finish(...args);
    owned = false;
  };
  await assert.rejects(state.run(), /MODEL_UNAVAILABLE/u);
  assert.equal(state.requests, 1);
  assert.equal(state.finishes, 1);
  assert.equal(state.generationRequests, 1);
  assert.equal(state.committed, 0);
  assert.equal(state.saved, null);
});

test('cancellation during confirmed HTTP failure backoff prevents another reservation or send', async () => {
  const controller = new AbortController();
  let accounted!: () => void;
  const settled = new Promise<void>(resolve => { accounted = resolve; });
  const state = fixture(async () => new Response('temporary', { status: 524 }));
  const finish = state.repository.finishModelRequest.bind(state.repository);
  state.repository.finishModelRequest = async (...args) => { await finish(...args); accounted(); };
  const running = state.run(controller.signal);
  await Promise.race([settled, running.then(() => assert.fail('request ended before failure accounting'))]);
  const timer = setTimeout(() => controller.abort(new Error('cancelled during recovery backoff')), 10);
  try { await assert.rejects(running, /cancelled during recovery backoff/u); }
  finally { clearTimeout(timer); }
  assert.equal(state.requests, 1);
  assert.equal(state.finishes, 1);
  assert.deepEqual(state.usages, [null]);
  assert.equal(state.generationRequests, 1);
  assert.equal(state.committed, 0);
  assert.equal(state.saved, null);
});

for (const [label, response, reason, fallback] of [
  ['truncated verdict', '{"supported":', 'length', false],
  ['complete verdict on truncated stream', approvedReview, 'length', false],
  ['invalid JSON', '{"supported":', 'stop', true],
  ['missing correction', '{"supported":true,"feedback":""}', 'stop', true],
  ['nonboolean support', '{"supported":"true","feedback":"","correction":null}', 'stop', true],
  ['rejection', '{"supported":false,"feedback":"private-review-feedback","correction":null}', 'stop', true],
  ['approval with feedback', '{"supported":true,"feedback":"private-review-feedback","correction":null}', 'stop', true],
  ['unknown correction evidence', '{"supported":false,"feedback":"private-review-feedback","correction":{"text":"private-correction","evidenceIds":["unknown"]}}', 'stop', true],
] as const) {
  test(`review ${label} never publishes unapproved prose or retries generation`, async () => {
    const state = fixture(quoteGeneration, environment, true, undefined,
      async () => stream([response.slice(0, 17), response.slice(17)], reason));
    if (fallback) {
      await state.run();
      assert.equal(state.committed, 1);
      assert.match(state.saved!.text, /查到单份/u);
      assert.ok(state.saved!.cards.length > 0);
      assert.ok(state.saved!.cards.every(card => ['1', '2', '3', '4', '5'].includes(card.productId)));
      assert.equal(JSON.parse(state.logs[0]!).recovered, true);
    } else {
      await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
      assert.equal(state.committed, 0);
      assert.equal(state.saved, null);
    }
    assert.equal(state.requests, 3 + Number(reason === 'length'));
    assert.equal(state.finishes, 3 + Number(reason === 'length'));
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, 1 + Number(reason === 'length'));
    assert.doesNotMatch(JSON.stringify([state.saved, state.logs, state.thoughts]),
      /private-unreviewed-draft|private-review-feedback|private-correction/u);
  });
}

for (const outcome of ['rejection', 'another correction', 'truncation'] as const) {
  test(`second review ${outcome} cannot save a correction after at most one length recovery`, async () => {
    const correction = JSON.stringify({ supported: false, feedback: 'private-review-feedback',
      correction: { text: 'private-correction', evidenceIds: [] } });
    const state = fixture(quoteGeneration, environment, true, undefined, async (_url, init) => {
      const review = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content).review;
      assert.equal(state.committed, 0);
      assert.equal(review.allowCorrection, state.reviewRequests === 1);
      if (state.reviewRequests === 1) return stream([correction.slice(0, 17), correction.slice(17)]);
      assert.equal(review.draft, 'private-correction');
      const response = outcome === 'another correction' ? correction : outcome === 'truncation'
        ? approvedReview : JSON.stringify({ supported: false, feedback: 'private-review-feedback', correction: null });
      return stream([response.slice(0, 17), response.slice(17)], outcome === 'truncation' ? 'length' : 'stop');
    });
    if (outcome === 'truncation') {
      await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
      assert.equal(state.committed, 0);
      assert.equal(state.saved, null);
    } else {
      await state.run();
      assert.equal(state.committed, 1);
      assert.match(state.saved!.text, /查到单份/u);
    }
    assert.equal(state.requests, 4 + Number(outcome === 'truncation'));
    assert.equal(state.finishes, 4 + Number(outcome === 'truncation'));
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, 2 + Number(outcome === 'truncation'));
    assert.doesNotMatch(JSON.stringify([state.saved, state.logs, state.thoughts]),
      /private-unreviewed-draft|private-review-feedback|private-correction/u);
  });
}

for (const cancel of [false, true]) {
  test(`review ${cancel ? 'cancellation' : 'timeout'} aborts the shared transport without saving the draft`, async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let aborted = false;
    const state = fixture(quoteGeneration, { ...environment, AI_TIMEOUT_MS: cancel ? '2000' : '20' }, true, undefined,
      async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal?.reason); }, { once: true });
        started();
      }));
    const running = state.run(controller.signal);
    await Promise.race([ready, running.then(() => { throw new Error('turn finished before review'); })]);
    if (cancel) controller.abort(new Error('cancelled review'));
    await assert.rejects(running);
    assert.equal(aborted, true);
    assert.equal(state.requests, 3);
    assert.equal(state.finishes, 2);
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, 1);
    assert.equal(state.committed, 0);
    assert.equal(state.saved, null);
    assert.equal(state.progressClosed, 1);
    assert.doesNotMatch(JSON.stringify([state.logs, state.thoughts]), /private-unreviewed-draft/u);
  });
}

for (const grounding of ['confirmed product', 'historical quote', 'historical data group'] as const) {
  const requiresPlan = grounding === 'historical quote';
  test(`${requiresPlan ? 'planned' : 'direct'} prose grounded in a ${grounding} gets an independent review without treating old assistant prose as evidence`, async () => {
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      if (requiresPlan && state.generationRequests === 1) {
        assert.deepEqual(request.response_format, { type: 'json_object' });
        return stream([JSON.stringify({ intent: 'answer', patch: {}, evidence: [], question: null, options: [] })]);
      }
      assert.equal(request.response_format, undefined);
      if (requiresPlan) assert.ok(Array.isArray(JSON.parse(request.messages.at(-2).content).facts));
      return stream([reviewDraft]);
    }, environment, grounding === 'confirmed product', undefined,
      async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        const review = JSON.parse(request.messages.at(-2).content).review;
        assert.equal(state.generationRequests, requiresPlan ? 2 : 1);
        assert.equal(review.draft, reviewDraft);
        assert.equal(review.maxChars, requiresPlan ? 60 : 1200);
        assert.deepEqual(review.quotes, []);
        assert.doesNotMatch(JSON.stringify(request.messages), /private-history-assertion/u);
        if (grounding === 'confirmed product') assert.equal(review.needs.product, 'Fictional subscription');
        if (grounding === 'historical quote') {
          assert.equal(review.previousQuotes.length, 1);
          assert.equal(review.previousQuotes[0].price, '10.00');
        }
        if (grounding === 'historical data group') {
          const fact = review.facts.find((item: { title: string }) => item.title === 'Verified history');
          assert.equal(fact.text, 'The verified record contains three observed dates.');
          assert.equal(fact.group, 'm1');
        }
        return stream([approvedReview.slice(0, 13), approvedReview.slice(13)]);
      });
    state.history.push({ text: 'Earlier question', reply: {
      kind: 'explanation', text: 'private-history-assertion', options: [], needs: emptyShoppingNeeds(),
      cards: grounding === 'historical quote' ? [{
        standardProductId: '1', productId: '1', shopId: '1', title: 'Historical quote',
        price: '10.00', currency: 'CNY', capturedAt: '2026-11-01T00:00:00Z', priceExpiresAt: null,
        detailPath: '/products/1', reasons: ['Recorded quote'], caveats: [], evidenceIds: ['prior-quote'],
      }] : [],
      ...(grounding === 'historical data group' ? { details: [{ title: 'Verified history',
        text: 'The verified record contains three observed dates.', summary: 'Three recorded dates.', path: '/products/1', group: 'q1' }] } : {}),
    } });
    await state.run();
    assert.equal(state.requests, requiresPlan ? 3 : 2);
    assert.equal(state.finishes, requiresPlan ? 3 : 2);
    assert.equal(state.generationRequests, requiresPlan ? 2 : 1);
    assert.equal(state.reviewRequests, 1);
    assert.equal(state.committed, 1);
    assert.equal(state.saved!.text, reviewDraft);
  });
}

test('rejected direct prose about a confirmed product never persists a draft or an unrelated fallback', async () => {
  const state = fixture(async () => stream([reviewDraft]), environment, true, undefined,
    async () => stream([JSON.stringify({ supported: false, feedback: 'private-review-feedback', correction: null })]));
  await state.run();
  assert.equal(state.requests, 2);
  assert.equal(state.finishes, 2);
  assert.equal(state.generationRequests, 1);
  assert.equal(state.reviewRequests, 1);
  assert.equal(state.committed, 1);
  assert.equal(state.saved?.kind, 'question');
    assert.doesNotMatch(JSON.stringify(state.saved), /private-unreviewed-draft|private-review-feedback/u);
  assert.doesNotMatch(JSON.stringify([state.logs, state.thoughts]), /private-unreviewed-draft|private-review-feedback/u);
});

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
    const clarifies = validationReason === 'understanding_evidence_quote' || validationReason === 'understanding_requiredTags';
    if (clarifies) { await state.run(); assert.equal(state.saved?.kind, 'question'); }
    else await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    const records = state.logs.map(line => JSON.parse(line));
    assert.equal(records.length, validationReason === 'understanding_requiredTags' ? 2 : 1);
    assert.equal(records[0].phase, 'understanding');
    assert.equal(records[0].validationReason, validationReason);
    assert.doesNotMatch(state.logs.join(''), /private-model-text|先看需求|帮我选商品/u);
    assert.doesNotMatch(JSON.stringify(state.saved ?? {}), /private-model-text/u);
    assert.equal(state.committed, Number(clarifies));
    const attempts = validationReason === 'understanding_requiredTags' ? 2 : 1;
    assert.equal(state.requests, attempts);
    assert.equal(state.finishes, attempts);
  });
}

for (const [label, response, validationReason] of [
  ['empty content', '', 'empty_content'],
  ['invalid JSON', '{"private-model-text":', 'invalid_json'],
  ['wrong schema', '{"selections":[]}', 'explanation_schema'],
  ['undeclared card changes', '{"answer":{"text":"private-model-text"},"selections":[]}', 'explanation_schema'],
  ['unknown evidence', '{"answer":{"text":"private-model-text","evidenceIds":["unknown"]}}', 'consultation_unknown_evidence'],
] as const) {
  test(`answer diagnostics identify ${label} and save only a complete factual fallback`, async () => {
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
    assert.match(state.saved!.text, /查到单份/u);
    assert.ok(state.saved!.cards.length > 0);
    assert.ok(state.saved!.cards.every(card => ['1', '2', '3', '4', '5'].includes(card.productId)));
    assert.doesNotMatch(JSON.stringify(state.saved), /private-model-text|unknown/u);
    assert.equal(state.requests, 2);
    assert.equal(state.progressClosed, 1);
  });
}

for (const fenced of [false, true]) {
  test(`program-selected recommendations uses fragmented ${fenced ? 'fenced' : 'plain'} JSON and persists one complete recommendation`, async () => {
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      const input = JSON.parse(request.messages.at(-2).content);
      assert.deepEqual(request.response_format, input.candidates ? { type: 'json_object' } : undefined);
      if (!input.candidates) return stream(fenced ? ['```json\n', recommendation, '\n```'] : [recommendation]);
      assert.equal(input.candidates.length, 3);
      assert.equal(input.candidates[0].evidence[0].id, 'c1e1');
      assert.equal(input.candidates[1].evidence[0].id, 'c2e1');
      assert.doesNotMatch(JSON.stringify(input.candidates), /candidate:[a-f0-9]{32}/u);
      const response = JSON.stringify({ answer: { text: '这条报价可以先看，具体条件见商品详情。', evidenceIds: [] } });
      return stream([...(fenced ? ['```json\n'] : []), response.slice(0, 20), response.slice(20, 70), response.slice(70), ...(fenced ? ['\n```'] : [])]);
    }, environment, true);
    await state.run();
    assert.equal(state.requests, 3);
    assert.equal(state.finishes, 3);
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, 1);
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
  test(`program-selected recommendations ${label} response never persists a partial recommendation`, async () => {
    const state = fixture(async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.stream, true);
      return JSON.parse(request.messages.at(-2).content).candidates ? stream([...parts], reason) : stream([recommendation]);
    }, environment, true);
    if (['invalid JSON', 'invalid schema', 'invented candidate'].includes(label)) {
      await state.run();
      assert.equal(state.committed, 1);
      assert.match(state.saved!.text, /查到单份/u);
      assert.ok(state.saved!.cards.every(card => ['1', '2', '3', '4', '5'].includes(card.productId)));
      assert.doesNotMatch(JSON.stringify(state.saved), /invented/u);
    } else {
      await assert.rejects(state.run());
      assert.equal(state.committed, 0);
    }
    assert.equal(state.requests, 2 + Number(reason === 'length'));
  });
}

for (const cancel of [false, true]) {
  test(`program-selected recommendations ${cancel ? 'cancellation' : 'timeout'} aborts the shared stream without persistence`, async () => {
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
  assert.equal(state.requests, 3);
  assert.equal(state.finishes, 3);
  assert.equal(state.generationRequests, 2);
  assert.equal(state.reviewRequests, 1);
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
    assert.equal(state.requests, detail ? 3 : 2);
    assert.equal(state.finishes, detail ? 3 : 2);
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, detail ? 1 : 0);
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
  assert.match(scope.text, /查询时间 .*；范围：全目录（本次筛选）。商品 商品，按 1 件实测；币种 CNY（默认币种）；类别 全部类别；2026-11-01 至 2026-11-30/u);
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
    assert.equal(state.requests, detail ? 3 : 2);
    assert.equal(state.finishes, detail ? 3 : 2);
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, detail ? 1 : 0);
    assert.equal(state.committed, 1);
    if (format === 'factIds') {
      assert.equal(state.saved!.text, '公开目录：标准商品 7 个，报价 11 条（CNY）。');
      assert.deepEqual(state.logs, []);
    } else if (detail) {
      assert.equal(state.saved!.text, prose);
      assert.deepEqual(state.logs, []);
    } else {
      assert.match(state.saved!.text, /以下是查到的结果/u);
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
] as const) {
  test(`consultation ${label} never saves a partial explanation`, async () => {
    const state = fixture(async (_url, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content);
      return input.facts ? stream([response.slice(0, 16), response.slice(16)], reason) : stream([consultation]);
    });
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/u);
    assert.equal(state.requests, 2 + Number(reason === 'length'));
    assert.equal(state.finishes, 2 + Number(reason === 'length'));
    assert.equal(state.committed, 0);
    assert.equal(state.saved, null);
    assert.doesNotMatch(state.logs.join(''), /private-model-text/u);
  });
}

test('consultation with a fragmented legacy placeholder commits only one safe question', async () => {
  const state = fixture(async (_url, init) => {
    const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content);
    return input.facts ? stream(['{"answer":{"text":"{', '{d1}}","evidenceIds":["d1"]}}']) : stream([consultation]);
  });
  await state.run();
  assert.equal(state.requests, 2);
  assert.equal(state.finishes, 2);
  assert.equal(state.committed, 1);
  assert.equal(state.saved?.kind, 'question');
  assert.doesNotMatch(JSON.stringify(state.saved), /\{\{d1/u);
  assert.equal(JSON.parse(state.logs[0]!).validationReason, 'consultation_unsafe_text');
});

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
    assert.equal(state.requests, 3);
    assert.equal(state.finishes, 3);
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, 1);
    assert.equal(state.committed, 1);
    assert.equal(state.saved!.text, text);
    assert.deepEqual(state.saved!.cards, []);
    assert.deepEqual(state.logs, []);
  });
}

for (const text of ['甲\n\n乙\n\n丙\n\n丁', '字'.repeat(201)]) {
  test(`complete consultation is reformatted atomically (${text.length} chars)`, async () => {
    let displayedText: string | undefined;
    const state = fixture(async (_url, init) => {
      const input = JSON.parse(JSON.parse(String(init?.body)).messages.at(-2).content);
      const response = input.facts ? JSON.stringify({ answer: { text, evidenceIds: [] } }) : consultation;
      return stream([response.slice(0, 19), response.slice(19)]);
    }, environment, false, undefined, async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.deepEqual(request.messages.map((message: { role: string }) => message.role), ['system', 'user', 'user']);
      const input = JSON.parse(request.messages.at(-2).content);
      assert.deepEqual(Object.keys(input), ['review']);
      assert.equal(input.review.draft, text);
      assert.equal(input.review.maxChars, 1200);
      displayedText = input.review.displayedText;
      if (text.length > 200) {
        assert.equal(typeof displayedText, 'string');
        assert.notEqual(displayedText, text);
      }
      return stream([approvedReview]);
    });
    await state.run();
    assert.equal(state.requests, 3);
    assert.equal(state.finishes, 3);
    assert.equal(state.generationRequests, 2);
    assert.equal(state.reviewRequests, 1);
    assert.equal(state.committed, 1);
    if (displayedText !== undefined) assert.equal(state.saved!.text, displayedText);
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
