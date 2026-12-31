import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenAiModelCall } from '../src/ai/ai.worker.js';
import { parseStandardizationProtocolResponse, standardizationProposal } from '../src/ai/ai.schemas.js';
import type { ParsedStandardizationResponse } from '../src/ai/ai.schemas.js';
import { type StandardizationRequest } from '../src/ai/standardization-request.js';
import type { ClaimedJob } from '../src/jobs/jobs.repository.js';

const proposals = parseStandardizationProtocolResponse({
  items: [{ id: '11', standardProductId: '91', nullReason: null, evidence: [{ path: 'name', quote: 'ChatGPT Plus' }] }],
}, [{ id: '11', candidateStandardProductIds: ['91'] }]);
const request = {
  jobId: 3n, model: 'mock', stage: 'review' as const, proposals,
  candidates: [{ id: '91', family: 'openai', product: 'chatgpt', tier: 'plus', aliases: [] }],
  inputs: [{ productId: 11n, payload: { name: 'ChatGPT Plus' }, candidateStandardProductIds: ['91'] }],
};
const environment = { AI_BASE_URL: 'https://mock.invalid/v1', AI_API_KEY: 'mock', AI_MODEL: 'mock', AI_TIMEOUT_MS: '35' };
const vote = (approved: boolean) => ({
  id: '11', approved, code: approved ? null : 'source_conflict',
  evidence: approved ? [] : [{ path: 'name', quote: 'ChatGPT Plus' }],
});
const review = (approved: boolean, source = proposals) => {
  const { id: _id, ...feedback } = vote(approved);
  return { ...feedback, proposal: standardizationProposal(source.items[0]!) };
};
const claimed: ClaimedJob = {
  id: 7n, kind: 'ai_batch', attempts: 1n, claimed_by: 'worker', lease_until: new Date(Date.now() + 60000),
  row: { job_id: 3n, job_type: 'manual_full', step: 'request', claim_token: 'claim' },
};
function streamed(content: string, finish: string | null = 'stop', done = true) {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(0, 15) } }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ delta: { content: content.slice(15) }, finish_reason: finish }] })}\n\n`
    + (done ? 'data: [DONE]\n\n' : ''));
}
function model(fetchImpl: typeof fetch, frozen: StandardizationRequest & {
  jobId: bigint; stage: 'generate' | 'review' | 'repair'; proposals?: ParsedStandardizationResponse;
} = request) {
  return createOpenAiModelCall({ getBatchRequest: async () => frozen } as never, environment, fetchImpl);
}

test('review streaming returns an exact original identity or a fixed rejection without corrections', async () => {
  for (const approved of [true, false]) {
    const call = model(async (_url, init) => {
      const sent = JSON.parse(String(init?.body));
      assert.equal(sent.stream, true);
      assert.match(sent.messages[0].content, /binary judge/);
      assert.deepEqual(JSON.parse(sent.messages[1].content).proposals.items, [
        { id: '11', standardProductId: '91', nullReason: null, evidence: [{ path: 'name', quote: 'ChatGPT Plus' }] },
      ]);
      return streamed(JSON.stringify({ items: [vote(approved)] }));
    });
    const result = await call(claimed, new AbortController().signal);
    assert.equal(result.reviewStage, 'review');
    assert.deepEqual(result.items[0]?.review, review(approved));
    assert.deepEqual(result.items[0]?.identity, approved ? proposals.items[0]!.identity : undefined);
    assert.equal(result.items[0]?.reasonCode, approved ? null : 'review_rejected');
    assert.deepEqual(result.items[0]?.evidence, proposals.items[0]!.evidence);
    assert.equal(Object.hasOwn(result, 'identities'), false);
  }
});

test('review failures distinguish response shape, count and IDs without retaining model text', async () => {
  const cases = [
    { value: null, code: 'invalid_review_envelope', fieldPath: '$' },
    { value: { items: [vote(true)], 'private-model-field': 'private-model-text' },
      code: 'invalid_review_envelope', fieldPath: '$' },
    ...[true, null, vote(true)].map(items => ({
      value: { items }, code: 'items_type_invalid', fieldPath: 'items',
      constraint: { expectedType: 'array', actualType: items === null ? 'null' : typeof items },
    })),
    { value: { items: [] }, code: 'missing_item_id', fieldPath: 'items',
      constraint: { actualCount: 0, maxCount: 1 } },
    { value: { items: [vote(true), vote(true)] }, code: 'items_limit_exceeded', fieldPath: 'items',
      constraint: { actualCount: 2, maxCount: 1 } },
    { value: { items: [{ ...vote(true), extra: 'private-model-text' }] },
      code: 'invalid_review_item', fieldPath: 'items[0]' },
    { value: { items: [{ ...vote(true), id: 11 }] },
      code: 'invalid_review_item', fieldPath: 'items[0]' },
    { value: { items: [{ ...vote(true), id: 'private-model-id' }] },
      code: 'item_id_unknown', fieldPath: 'items[0].id' },
  ];
  for (const scenario of cases) {
    const call = model(async () => streamed(JSON.stringify(scenario.value)));
    await assert.rejects(call(claimed, new AbortController().signal), (error: any) => {
      assert.equal(error.retryClass, 'invalid_response');
      assert.equal(error.retryable, false);
      assert.equal(error.requestOutcome, 'confirmed');
      const diagnostic = error.responseMetadata.responseDiagnostic;
      assert.equal(diagnostic.phase, 'schema');
      assert.equal(diagnostic.code, scenario.code);
      assert.equal(diagnostic.fieldPath, scenario.fieldPath);
      assert.deepEqual(diagnostic.constraint, scenario.constraint ?? {});
      assert.equal(diagnostic.returnedItemCount,
        scenario.constraint && 'actualCount' in scenario.constraint ? scenario.constraint.actualCount : null);
      assert.doesNotMatch(JSON.stringify(error.responseMetadata), /private-model/);
      return true;
    });
  }
});

test('review judges unmatched proposals without creating identities and retains their evidence', async () => {
  const unmatched = parseStandardizationProtocolResponse({
    items: [{ id: '11', standardProductId: null, nullReason: 'insufficient_source', evidence: proposals.items[0]!.evidence }],
  }, [{ id: '11', candidateStandardProductIds: ['91'] }]);
  for (const approved of [true, false]) {
    const call = model(async (_url, init) => {
      const body = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
      assert.deepEqual(body.inputs.map((input: { id: string }) => input.id), ['11']);
      assert.deepEqual(body.proposals.items, [
        { id: '11', standardProductId: null, nullReason: 'insufficient_source', evidence: [{ path: 'name', quote: 'ChatGPT Plus' }] },
      ]);
      return streamed(JSON.stringify({ items: [vote(approved)] }));
    }, { ...request, proposals: unmatched });
    const result = await call(claimed, new AbortController().signal);
    assert.equal(result.items[0]?.status, 'unclassified');
    assert.equal(result.items[0]?.reasonCode, approved ? 'insufficient_source' : 'review_rejected');
    assert.equal(result.items[0]?.identity, undefined);
    assert.deepEqual(result.items[0]?.evidence, unmatched.items[0]!.evidence);
    assert.deepEqual(result.items[0]?.review, review(approved, unmatched));
  }
});
