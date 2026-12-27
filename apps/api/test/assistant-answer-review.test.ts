import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewAssistantAnswer } from '../src/assistant/assistant-answer-review.js';
import type { AssistantFact } from '../src/assistant/assistant-data.js';

const facts: AssistantFact[] = [
  { id: 'c1e1', title: '报价', text: '采集参考价为42 CNY。' },
  { id: 'c1e2', title: '库存', text: '2026-11-29采集时有货；当前库存和交付时间未核实。' },
];
const supported = { supported: true, feedback: '', correction: null };
const draft = { text: '这条42元，现在有货，可以马上用。', evidenceIds: ['c1e1', 'c1e2'] };
const correction = { text: '这条采集时是42元、有货，现在是否能买还要问商家。', evidenceIds: ['c1e1', 'c1e2'] };

function fixture(results: unknown[], remaining = 2, answer: unknown = draft) {
  const inputs: Array<Record<string, unknown>> = [];
  const queue = [...results];
  return {
    inputs,
    run: () => reviewAssistantAnswer({
      answer, facts, userText: '现在可以买了吗？', quotes: [],
      remainingRequests: () => remaining,
      call: async (_system, input) => {
        remaining--;
        inputs.push(input);
        const result = queue.shift();
        if (result instanceof Error) throw result;
        return typeof result === 'function' ? result(input) : result;
      },
    }),
  };
}

test('a supported answer is preserved verbatim after an independent review', async () => {
  const answer = { text: '这条采集时有货。', evidenceIds: ['c1e2'] };
  const state = fixture([supported], 1, answer);
  const reply = await state.run();
  assert.equal(reply.text, answer.text);
  assert.equal(state.inputs.length, 1);
  assert.deepEqual(state.inputs[0]!.review, {
    draft: answer.text, facts, quotes: [], allowCorrection: false, maxChars: 1200,
  });
  assert.ok(!('history' in state.inputs[0]!));
});

test('a correction is not returned until the corrected prose passes a separate review', async () => {
  const state = fixture([
    { supported: false, feedback: '采集库存不能证明当前有货或即时交付。', correction },
    (input: { review: { draft: string; allowCorrection: boolean } }) => {
      assert.equal(input.review.draft, correction.text);
      assert.equal(input.review.allowCorrection, false);
      return supported;
    },
  ]);
  const reply = await state.run();
  assert.equal(state.inputs.length, 2);
  assert.equal(reply.text, correction.text);
  assert.ok(!reply.text.includes('马上用'));
  assert.equal(draft.text, '这条42元，现在有货，可以马上用。');
});

test('a rejected correction never falls back to the original prose or requests another repair', async () => {
  const state = fixture([
    { supported: false, feedback: '现在有货无依据。', correction },
    { supported: false, feedback: '修正仍不准确。', correction: null },
  ], 3);
  await assert.rejects(state.run(), { validationReason: 'consultation_review_rejected' });
  assert.equal(state.inputs.length, 2);
});

test('review exhaustion fails closed without sending or returning an unchecked answer', async () => {
  const state = fixture([], 0);
  await assert.rejects(state.run(), { validationReason: 'consultation_review_budget' });
  assert.equal(state.inputs.length, 0);
  const lastSlot = fixture([{ supported: false, feedback: '库存推断无依据。', correction: null }], 1);
  await assert.rejects(lastSlot.run(), { validationReason: 'consultation_review_rejected' });
  assert.equal(lastSlot.inputs.length, 1);
});

test('program-selected facts do not require a prose reviewer', async () => {
  const state = fixture([], 0, { factIds: ['c1e2'] });
  const reply = await state.run();
  assert.equal(reply.text, facts[1]!.text);
  assert.equal(state.inputs.length, 0);
});

test('chat data facts still need a natural-language review before delivery', async () => {
  let calls = 0;
  const result = await reviewAssistantAnswer({
    answer: { factIds: ['c1e1'] }, facts, quotes: [], userText: '多少钱', responseMode: 'chat',
    maxChars: 60, remainingRequests: () => 2 - calls,
    call: async (_system, input) => {
      calls++;
      const review = input.review as { draft: string; maxChars: number };
      assert.equal(review.maxChars, 60);
      if (calls === 1) {
        assert.equal(review.draft, facts[0]!.text);
        return { supported: false, feedback: '不要把内部字段当成聊天，直接说价钱。',
          correction: { text: '查到的报价是42元。', evidenceIds: ['c1e1'] } };
      }
      assert.equal(review.draft, '查到的报价是42元。');
      return supported;
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.text, '查到的报价是42元。');
});

test('chat cannot evade its ordinary content budget with multiple messages or a long fact summary', async () => {
  for (const answer of [{ messages: ['甲'.repeat(40), '乙'.repeat(40)] }, { factIds: ['long'] }]) {
    await assert.rejects(reviewAssistantAnswer({
      answer, facts: [{ id: 'long', title: '数据', text: '完整数据。', summary: '数据说明。'.repeat(20) }],
      quotes: [], userText: '多少钱', responseMode: 'chat', maxChars: 60, remainingRequests: () => 1,
      call: async () => supported,
    }), { validationReason: 'consultation_review_length' });
  }
});

test('invalid drafts and unsafe corrections are rejected before any later review', async () => {
  const invalid = fixture([], 2, { text: '现在有货。', evidenceIds: ['unknown'] });
  await assert.rejects(invalid.run(), { validationReason: 'consultation_unknown_evidence' });
  assert.equal(invalid.inputs.length, 0);
  for (const invalidCorrection of [
    { text: '现在有货。', evidenceIds: ['unknown'] },
    { text: 'https://invalid.test', evidenceIds: [] },
    { ...correction, requests: [{ tool: 'history' }] },
  ]) {
    const state = fixture([{ supported: false, feedback: '需更正。', correction: invalidCorrection }]);
    await assert.rejects(state.run(), /MODEL_INVALID_RESPONSE/);
    assert.equal(state.inputs.length, 1);
  }
});

test('a review must be a strict verdict and cannot combine approval with corrections or actions', async () => {
  for (const result of [
    null, [], true, 'supported', {},
    { ...supported, supported: 'true' },
    { ...supported, correction },
    { ...supported, feedback: '有错误' },
    { supported: false, feedback: '', correction },
    { supported: false, feedback: 'x'.repeat(1001), correction },
    { ...supported, requests: [] },
    { ...supported, patch: { preferences: [] } },
    { ...supported, feedback: '\u0000' },
  ]) {
    await assert.rejects(fixture([result]).run(), { validationReason: /^consultation_review_(fields|type|feedback|correction)$/u });
  }
});

test('a reviewer cannot supply a correction when no verification slot remains', async () => {
  await assert.rejects(fixture([{ supported: false, feedback: '需修正。', correction }], 1).run(),
    { validationReason: 'consultation_review_correction' });
});

test('a review transport failure propagates without returning the unchecked draft', async () => {
  const error = new Error('stream cancelled');
  const state = fixture([error]);
  await assert.rejects(state.run(), error);
  assert.equal(state.inputs.length, 1);
});

test('required notices remain present after a proposed correction', async () => {
  const notice = { id: 'n1', title: '查询状态', text: '部分查询失败。', critical: true };
  let calls = 0;
  const result = await reviewAssistantAnswer({
    answer: draft, facts: [...facts, notice], requiredIds: ['n1'], userText: '查看结果', quotes: [],
    remainingRequests: () => 2 - calls,
    call: async (_system, input) => {
      calls++;
      const review = input.review as { draft: string; displayedText?: string };
      assert.match([review.draft, review.displayedText].join('\n'), /部分查询失败/u);
      return calls === 1 ? { supported: false, feedback: '库存需加时间限定。', correction } : supported;
    },
  });
  assert.match(result.text, /部分查询失败/u);
  assert.equal(calls, 2);
});

test('review drops the complete optional historical quote set before rejecting current evidence for size', async () => {
  const current = [...facts, ...Array.from({ length: 10 }, (_, index) => ({
    id: `d${index}`, title: '完整查询依据', text: 'x'.repeat(3000), group: 'q1',
  }))];
  let calls = 0;
  await reviewAssistantAnswer({
    answer: { text: '42元是采集报价。', evidenceIds: ['c1e1'] }, facts: current, quotes: [],
    previousQuotes: Array.from({ length: 3 }, (_, index) => ({ id: index, content: 'y'.repeat(11000) })),
    userText: '查看报价', remainingRequests: () => 1,
    call: async (_system, input) => {
      calls++;
      const review = input.review as { facts: AssistantFact[]; previousQuotes: Array<{ content: string }> };
      assert.deepEqual(review.facts, current);
      assert.equal(review.previousQuotes.length, 0);
      return supported;
    },
  });
  assert.equal(calls, 1);
});

test('review sees the entire original prose including text stored beyond the preview', async () => {
  const text = ('核对报价条件。'.repeat(30) + '\n\n').repeat(3) + '保证立即交付，永久有效。';
  for (const answer of [{ text, evidenceIds: [] }, { messages: [text] }]) {
    let sawFullText = false;
    const state = fixture([
      (input: { review: { draft: string } }) => {
        assert.ok(input.review.draft.includes('保证立即交付，永久有效。'));
        sawFullText = true;
        return { supported: false, feedback: '无法保证交付和永久有效。', correction: null };
      },
    ], 1, answer);
    await assert.rejects(state.run(), { validationReason: 'consultation_review_rejected' });
    assert.equal(sawFullText, true);
  }
});

test('the complete corrected prose is reviewed even when its unsupported claim overflows the preview', async () => {
  const text = ('核对报价条件。'.repeat(30) + '\n\n').repeat(3) + '保证立即交付，永久有效。';
  const state = fixture([
    { supported: false, feedback: '需修正。', correction: { text, evidenceIds: [] } },
    (input: { review: { draft: string } }) => {
      assert.ok(input.review.draft.includes('保证立即交付，永久有效。'));
      return { supported: false, feedback: '修正版仍无依据。', correction: null };
    },
  ]);
  await assert.rejects(state.run(), { validationReason: 'consultation_review_rejected' });
  assert.equal(state.inputs.length, 2);
});

test('the review budget covers user text and the outer payload, not just the review object', async () => {
  let calls = 0;
  await assert.rejects(reviewAssistantAnswer({
    answer: { text: '这条采集时有货。', evidenceIds: ['c1e2'] },
    facts: [...facts, ...Array.from({ length: 14 }, (_, index) => ({
      id: `d${index}`, title: '资料', text: 'x'.repeat(3950),
    }))], quotes: [], userText: '查'.repeat(2000), remainingRequests: () => 1,
    call: async () => { calls++; return supported; },
  }), { validationReason: 'consultation_review_evidence_size' });
  assert.equal(calls, 0);
});

test('approval cannot bypass the requested prose length limit', async () => {
  await assert.rejects(reviewAssistantAnswer({
    answer: { text: '这条采集时有货。'.repeat(10), evidenceIds: ['c1e2'] },
    facts, quotes: [], userText: '再看看', maxChars: 60, remainingRequests: () => 1,
    call: async () => supported,
  }), { validationReason: 'consultation_review_length' });
});

test('chat reviews authored message boundaries and returns only the approved short messages', async () => {
  const messages = ['这条采集时有货。', '现在能否下单还要问商家。'];
  const result = await reviewAssistantAnswer({
    answer: { messages }, facts, quotes: [], userText: '现在能下单吗', responseMode: 'chat',
    remainingRequests: () => 1,
    call: async (_system, input) => {
      const review = input.review as { draft: string; draftMessages: string[]; responseMode: string; formatValid: boolean };
      assert.equal(review.responseMode, 'chat');
      assert.equal(review.draft, messages.join('\n\n'));
      assert.deepEqual(review.draftMessages, messages);
      assert.equal(review.formatValid, true);
      return supported;
    },
  });
  assert.deepEqual(result.messages, messages);
});

test('chat cannot publish a long paragraph by relying on the renderer to cut it into pieces', async () => {
  await assert.rejects(reviewAssistantAnswer({
    answer: { text: '详细说明。'.repeat(50) }, facts, quotes: [], userText: '解释一下', responseMode: 'chat',
    remainingRequests: () => 1, call: async () => supported,
  }), { validationReason: 'consultation_review_chat_size' });
});

test('chat replaces a long draft with independently approved natural messages', async () => {
  let calls = 0;
  const messages = ['只能确认采集时的库存。', '当前能否买还没核实，先问商家比较稳妥。'];
  const result = await reviewAssistantAnswer({
    answer: { text: '说明。'.repeat(100) }, facts, quotes: [], userText: '具体怎么回事', responseMode: 'chat',
    remainingRequests: () => 2 - calls,
    call: async (_system, input) => {
      calls++;
      const review = input.review as { formatValid: boolean; draftMessages: string[] };
      if (calls === 1) {
        assert.equal(review.formatValid, false);
        return { supported: false, feedback: '这是一段长说明，不适合聊天。',
          correction: { messages, evidenceIds: ['c1e2'] } };
      }
      assert.equal(review.formatValid, true);
      assert.deepEqual(review.draftMessages, messages);
      return supported;
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.messages, messages);
});
