import assert from 'node:assert/strict';
import { open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseEnv } from 'node:util';
import { test } from 'node:test';
import { fetch as modelFetch } from 'undici';
import { ASSISTANT_LIMITS, emptyShoppingNeeds, validateAssistantReply, type AssistantReply } from '@price-comparison/catalog/assistant-contract';
import { readAssistantConfig } from '../src/assistant/assistant.config.js';
import { AssistantService } from '../src/assistant/assistant.service.js';
import type { AssistantRepository } from '../src/assistant/assistant.repository.js';
import { createStreamingCall, type StreamingResult } from '../src/ai/llm-runtime.js';
import type { CatalogService } from '../src/catalog/catalog.service.js';
import type { ClaimedJob } from '../src/jobs/jobs.repository.js';

// Explicit opt-in only. Real model, synthetic catalog and in-memory sessions; no database or Redis.
const envFile = process.env.ASSISTANT_EVAL_ENV;
const fixtureDate = new Date('2026-11-29T12:00:00.000Z');
const cases = [
  { id: 'history', text: 'gpt plus 价格走势', expected: [/51\.50/u, /49\.50/u], max: 80 },
  { id: 'record-count', text: '有几天记录？', followup: true, expected: [/3\s*天/u], max: 30 },
  { id: 'query-window', text: '查询范围从哪天到哪天？', followup: true,
    expected: [/2026(?:-10-31|年10月31日)/u, /2026-11-29|(?:2026年)?11月29日/u], max: 80 },
  { id: 'low-price-reason', text: '怎么这么便宜呢', followup: true, expected: [], max: 80 },
  { id: 'shopping-choice', text: '我喜欢便宜的，你告诉我该买成品号呢？还是代充呢？', followup: true, expected: [], max: 160 },
  { id: 'lookup-followup', text: '你帮我查', followup: true, expected: [], max: 60 },
  { id: 'both-followup', text: '当然一起查', followup: true, expected: [], max: 60 },
  { id: 'no-history', text: 'Claude Pro最近的价格走势', expected: [/暂无|没有/u], max: 60 },
  { id: 'statistics', text: '站内一共多少商品和报价？', expected: [/12/u, /34/u], max: 100 },
  { id: 'comparison', text: '成品号和代充有什么区别？', expected: [/成品号/u, /代充/u], max: 200 },
  { id: 'casual', text: '今天累死了', expected: [], max: 50 },
  { id: 'clarification', text: '帮我看看这个价格', expected: [/商品|套餐|价格|链接/u], max: 80 },
  { id: 'detail', text: '详细说说代充前需要确认什么', expected: [/账号|账户/u], max: 600 },
];

test('live assistant replies using the explicitly selected env file', { skip: !envFile }, async t => {
  const outputPath = process.env.ASSISTANT_EVAL_OUTPUT;
  assert.ok(outputPath, 'ASSISTANT_EVAL_OUTPUT must name a new report file');
  const responseMode = process.env.ASSISTANT_EVAL_MODE ?? 'assistant';
  assert.ok(responseMode === 'assistant' || responseMode === 'chat', 'Choose assistant or chat response mode');
  const selectedIds = process.env.ASSISTANT_EVAL_ONLY?.split(',') ?? cases.map(scenario => scenario.id);
  assert.ok(selectedIds.length && selectedIds.every(id => cases.some(scenario => scenario.id === id)));
  assert.equal(new Set(selectedIds).size, selectedIds.length);
  const selectedCases = cases.filter(scenario => selectedIds.includes(scenario.id));
  const config = readAssistantConfig(parseEnv(await readFile(envFile!, 'utf8')));
  assert.ok(config.enabled && config.model, 'The selected env file must enable the assistant');
  const diagnostics: unknown[] = [];
  const wireRequests: unknown[] = [];
  const call = createStreamingCall(config.environment, (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, true);
    assert.equal(body.model, config.model);
    if (/^deepseek-v4[.-]/iu.test(body.model)) assert.equal(body.reasoning_effort, config.environment.AI_REASONING_EFFORT);
    wireRequests.push({ model: body.model, stream: body.stream, thinking: body.thinking,
      reasoningEffort: body.reasoning_effort, outputBudget: body.max_tokens ?? body.max_completion_tokens });
    return modelFetch(url as Parameters<typeof modelFetch>[0], init as Parameters<typeof modelFetch>[1]);
  }) as unknown as typeof fetch, { log: (event, data) => diagnostics.push({ event, data }) });
  const report = await open(outputPath, 'wx');
  const history: Array<{ text: string; reply: AssistantReply }> = [];
  const replayFile = process.env.ASSISTANT_EVAL_REPLAY;
  if (replayFile) {
    const previous = (await readFile(replayFile, 'utf8')).trim().split(/\r?\n/u).map(line => JSON.parse(line));
    assert.equal(previous[0].syntheticData, true);
    assert.equal(previous[0].fixtureDate, fixtureDate.toISOString());
    assert.equal(previous[0].responseMode, responseMode);
    for (const scenario of cases.slice(0, cases.indexOf(selectedCases[0]!))) {
      if (!scenario.followup) history.length = 0;
      const row = previous.find(row => row.id === scenario.id);
      assert.equal(row?.passed, true, 'Replay only previously successful prerequisite turns');
      history.push({ text: row.question, reply: validateAssistantReply(row.reply) });
    }
  }
  const seededTurns = history.length;
  const product = { id: '42', name: 'ChatGPT Plus', identityNames: ['GPT Plus'], platform: 'openai',
    platformGroup: 'openai', kind: '会员', isAiMembership: true };
  const offers = [
    { productId: '7', shopId: '1', shop: '样本甲店', name: 'Plus 成品号一个月',
      membershipKind: 'account', price: '60.00' },
    { productId: '8', shopId: '2', shop: '样本乙店', name: 'Plus 自有账号代充一个月',
      membershipKind: 'top_up', price: '90.00' },
  ].map(offer => ({ ...offer, currency: 'CNY', settlementQuantity: 1, priceStatus: 'verified',
    capturedAt: fixtureDate.toISOString(), priceExpiresAt: '2026-11-30T12:00:00.000Z',
    inventoryExpiresAt: '2026-11-30T12:00:00.000Z', stale: false, inStock: true,
    productUrl: `https://example.invalid/products/${offer.productId}`, spec: '',
    tags: [{ name: 'duration', value: 30 }] }));
  const catalog = {
    getProducts: async () => ({ items: [
      product,
      { id: '43', name: 'Claude Pro', platform: 'anthropic', platformGroup: 'anthropic',
        kind: '会员', isAiMembership: true },
    ] }),
    getCatalog: async () => ({ items: [], total: 12, offerTotal: 34, platformFacets: ['openai', 'anthropic'] }),
    getCoverage: async () => ({ shopCount: 2, productCount: 34 }),
    getPriceHistory: async (id: string, _days: unknown, currency: string) => ({
      currency, days: 30, startDate: '2026-10-31', endDate: '2026-11-29',
      points: id === '42' ? [['2026-10-31', '51.50'], ['2026-11-15', '50.50'], ['2026-11-29', '49.50']]
        .map(([date, price]) => ({ date, price, quantity: 1, productId: '7', shop: '样本商家',
          name: '样本商品', spec: '', contentVersion: '1', paymentMethod: '支付价', verifiedAt: `${date}T01:00:00Z` })) : [],
    }),
    resolvePublicProductIdentities: async () => [product],
    getProduct: async () => product,
    getReferenceOffers: async () => offers,
  } as unknown as CatalogService;
  let calls = 0;
  try {
    await report.writeFile(JSON.stringify({ model: config.model, fixtureDate: fixtureDate.toISOString(),
      evaluatedAt: new Date().toISOString(), syntheticData: true, cases: selectedCases.length,
      responseMode, selectedIds, seededTurns,
      sourceHashes: Object.fromEntries(await Promise.all([
        '../src/assistant/assistant.service.ts', '../src/assistant/assistant-answer-review.ts',
        '../src/assistant/assistant-consultation.ts', '../src/ai/llm-runtime.ts',
        '../src/ai/model-request-options.ts', '../src/workers/worker-runtime.ts',
      ].map(async path => [path, createHash('sha256').update(await readFile(new URL(path, import.meta.url))).digest('hex')]))),
      thinking: config.environment.AI_THINKING, reasoningEffort: config.environment.AI_REASONING_EFFORT }) + '\n');
    for (const scenario of selectedCases) {
      if (!scenario.followup) history.length = 0;
      if (scenario.followup && history.length === 0) {
        await t.test(scenario.id, { skip: 'Initial history answer failed' }, () => {});
        await report.writeFile(JSON.stringify({ id: scenario.id, skipped: 'Initial history answer failed' }) + '\n');
        continue;
      }
      await t.test(scenario.id, async () => {
        const previousCalls = calls;
        const saved: AssistantReply[] = [];
        const responses: Array<Pick<StreamingResult, 'content' | 'usage' | 'chunkCount' | 'responseMs'> & {
          roles: string[]; stage: 'generation' | 'review' | 'planning-correction';
          requestAttempt: number;
        }> = [];
        const repository = {
          readTurnContext: async () => ({ snapshot: { id: '1', inputText: scenario.text, expectedRevision: 0 },
            needs: history.at(-1)?.reply.needs ?? emptyShoppingNeeds(), history, background: [], responseMode,
            deadlineAt: new Date(Date.now() + ASSISTANT_LIMITS.turnDeadlineMs) }),
          setPhase: async () => {},
          recordIssue: async () => {},
          reserveModelRequest: async () => {},
          finishModelRequest: async () => {},
          completeTurn: async (value: { reply: AssistantReply }) => { saved.push(value.reply); },
        } as unknown as AssistantRepository;
        const job: ClaimedJob = { kind: 'assistant_turn', id: 1n, attempts: 1n, claimed_by: 'live-evaluation',
          lease_until: new Date(Date.now() + ASSISTANT_LIMITS.turnDeadlineMs), row: { claim_token: 'fixture' } };
        const service = new AssistantService(repository, catalog, async input => {
          assert.ok(++calls <= selectedCases.length * (ASSISTANT_LIMITS.requestsMax + ASSISTANT_LIMITS.recoveryRequestsMax),
            'Live request budget exceeded');
          const response = await call(input);
          const context = JSON.parse(String(input.messages.at(-2)?.content));
          responses.push({ content: response.content, usage: response.usage,
            chunkCount: response.chunkCount, responseMs: response.responseMs,
            roles: input.messages.map(message => message.role),
            requestAttempt: Number(input.context?.requestAttempt ?? 1),
            stage: context.review ? 'review' : context.proposedPlan ? 'planning-correction' : 'generation' });
          return response;
        }, config.model!, () => fixtureDate);
        let passed = false;
        try {
          await service.runTurn(job, new AbortController().signal);
          assert.equal(saved.length, 1, 'Only the validated complete answer may be persisted');
          const reply = saved[0]!;
          // Quality failures must not erase a completed turn or skip the following real-model cases.
          history.push({ text: scenario.text, reply });
          assert.ok(reply.text.length <= scenario.max, `Reply too long: ${reply.text.length}`);
          if (responseMode === 'chat') {
            assert.ok(reply.messages?.length && reply.messages.length <= ASSISTANT_LIMITS.messagesMax);
            assert.ok(reply.messages.every(message => message.length <= ASSISTANT_LIMITS.messageMaxChars));
            assert.equal(reply.text, reply.messages.join('\n\n'));
            assert.doesNotMatch(reply.text, /卡片|展开详情|完整回答见详情|回答整理未完成|先列出符合条件/u);
          }
          for (const expected of scenario.expected) assert.match(reply.text, expected);
          assert.doesNotMatch(reply.text, /按当前条件|希望.*帮助|如有.*问题|缺测日期不补值|不代表同一报价|作为.*AI/u);
          assert.doesNotMatch(reply.text, /。{2,}/u, 'Fact placeholders must not be appended as citation marks');
          const sentences = reply.text.split(/[。；\n]+/u).map(text => text.trim()).filter(text => text.length >= 10);
          assert.equal(new Set(sentences).size, sentences.length, 'Do not repeat the same explanation');
          if (scenario.id === 'history') {
            assert.deepEqual(reply.sources?.map(source => source.path), ['/products/42']);
          }
          if (scenario.id === 'casual' || scenario.id === 'clarification') {
            assert.deepEqual(reply.sources ?? [], []);
          }
          if (['record-count', 'query-window'].includes(scenario.id)) assert.doesNotMatch(reply.text, /51\.50|49\.50/u);
          if (['shopping-choice', 'lookup-followup', 'both-followup'].includes(scenario.id)) {
            assert.equal(reply.kind, 'recommendation', 'An explicit lookup must not ask for permission again');
            assert.deepEqual(reply.needs.preferences, ['lower_price']);
            assert.equal(reply.cards[0]?.productId, '7', 'Keep the cheapest comparable quote first');
            assert.ok(reply.cards.some(card => card.offer?.membershipKind === 'top_up'));
            assert.deepEqual(reply.options, []);
            assert.doesNotMatch(reply.text, /找到以下报价|回答整理未完成|行吗|是否.*查/u);
            assert.doesNotMatch(reply.text, /马上用|立即可用|即刻可用/u,
              'The fixture only proves captured stock, not immediate delivery');
            assert.ok(responses.filter(response => response.stage === 'generation' && response.requestAttempt === 1).length <= 2,
              'Do not add a separate generation or polishing request');
            assert.ok(calls - previousCalls <= ASSISTANT_LIMITS.requestsMax + ASSISTANT_LIMITS.recoveryRequestsMax);
            assert.ok(responses.filter(response => response.stage === 'planning-correction' && response.requestAttempt === 1).length <= 1);
            const lastReview = responses.filter(response => response.stage === 'review').at(-1);
            assert.ok(lastReview && JSON.parse(lastReview.content).supported === true,
              'The delivered recommendation must have passed the independent review');
          }
          passed = true;
        } finally {
          await report.writeFile(JSON.stringify({ id: scenario.id, question: scenario.text, passed,
            reply: saved[0] ?? null, calls: calls - previousCalls, responses,
            wireRequests: wireRequests.splice(0), diagnostics: diagnostics.splice(0) }) + '\n');
        }
      });
    }
  } finally {
    await report.close();
  }
});
