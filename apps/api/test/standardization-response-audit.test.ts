import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyProviderFailure, createOpenAiModelCall } from '../src/ai/ai.worker.js';
import { createHash } from 'node:crypto';
import { buildResponseAudit } from '../src/ai/response-audit.js';

const job = { id: 7n, attempts: 1n, claimed_by: 'audit-worker', lease_until: new Date(Date.now() + 60000),
  row: { job_id: 3n, step: 'request', claim_token: 'audit-claim' } };
const request = { jobId: 3n, model: 'mock', stage: 'generate' as const, candidates: [
  { id: '91', family: 'openai', product: 'chatgpt', tier: 'plus', aliases: [] },
], inputs: [
  { productId: 11n, fingerprint: 'f'.repeat(64), payload: { name: 'ChatGPT Plus' }, candidateStandardProductIds: ['91'] },
] };
const item = { id: '11', standardProductId: '91', nullReason: null, evidence: [{ path: 'name', quote: 'ChatGPT Plus' }] };

function setup(content: string, finishReason: string | null = 'stop') {
  const events: unknown[][] = [];
  let sends = 0;
  const repository = { getBatchRequest: async () => request };
  const modelCall = createOpenAiModelCall(repository as never, {
    AI_BASE_URL: 'https://mock.invalid/v1', AI_API_KEY: 'private-key', AI_MODEL: 'mock',
  }, async () => {
    sends++;
    return new Response([
      { id: 'resp-1', model: 'actual-model', choices: [{ delta: { content: content.slice(0, 3) } }] },
      { id: 'resp-1', model: 'actual-model', choices: [{ delta: { content: content.slice(3) }, finish_reason: finishReason }] },
      { id: 'resp-1', model: 'actual-model', choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n');
  }, { log: (...args: unknown[]) => { events.push(args); } });
  async function rejected() {
    const failure = await modelCall(job, new AbortController().signal).then(() => assert.fail('response accepted'), classifyProviderFailure);
    assert.equal(sends, 1);
    return failure;
  }
  return { events, modelCall, rejected };
}

test('completed protocol failures retain bounded response provenance and no decision', async () => {
  for (const [content, phase, code, fieldPath] of [
    ['{"private-response":', 'json', 'invalid_json', null],
    ['{"items":"private-response"}', 'schema', 'items_type_invalid', 'items'],
    [JSON.stringify({ items: [item, item] }), 'schema', 'items_limit_exceeded', 'items'],
    [JSON.stringify({ items: [{ ...item, id: 'private-response' }] }), 'schema', 'item_id_unknown', 'items[0].id'],
    ['{"items":[],"content policy blocked":"private-response"}', 'schema', 'unexpected_field', '$'],
  ]) {
    const state = setup(content!);
    const failure = await state.rejected();
    assert.equal(failure.requestOutcome, 'confirmed');
    const metadata = failure.responseMetadata;
    assert.ok(metadata?.responseDiagnostic);
    assert.equal(metadata.responseId, 'resp-1');
    assert.equal(metadata.responseModel, 'actual-model');
    assert.equal(metadata.usage?.totalTokens, 30);
    assert.equal(metadata.responseDiagnostic.phase, phase);
    assert.equal(metadata.responseDiagnostic.code, code);
    assert.equal(metadata.responseDiagnostic.fieldPath, fieldPath);
    assert.equal(metadata.responseDiagnostic.contentSha256, createHash('sha256').update(content!).digest('hex'));
    assert.equal(metadata.responseDiagnostic.outputBytes, Buffer.byteLength(content!));
    assert.equal(metadata.responseDiagnostic.inputCount, 1);
    assert.equal(metadata.responseDiagnostic.chunkCount, 3);
    assert.doesNotMatch(JSON.stringify(metadata), /private-response|private-key/);
    const rejected = state.events.filter(([event]) => event === 'ai.validation_failed');
    assert.equal(rejected.length, 1);
    assert.doesNotMatch(JSON.stringify(rejected), /private-response|private-key/);
  }
});

test('item-local schema and evidence errors fail technically with safe coordinates and no decision', async () => {
  for (const candidate of [
    { ...item, standardProductId: 91 },
    { ...item, evidence: [{ path: 'name', quote: 'private-fabricated-quote' }] },
  ]) {
    const state = setup(JSON.stringify({ items: [candidate] }));
    const diagnostic = (await state.rejected()).responseMetadata?.responseDiagnostic;
    assert.ok(diagnostic?.issues?.length);
    assert.equal(diagnostic.issues[0]!.itemId, '11');
    assert.ok(diagnostic.issues[0]!.fieldPath);
    assert.doesNotMatch(JSON.stringify(diagnostic), /private-fabricated-quote/);
  }
});

test('incomplete streams remain transport failures without a completed response audit or a resend', async () => {
  for (const finish of [null, 'length']) {
    const state = setup('{"items":', finish);
    const failure = await state.rejected();
    assert.equal(failure.requestOutcome, finish === null ? 'unknown' : 'confirmed');
    assert.equal(failure.responseMetadata, undefined);
    assert.equal(state.events.some(([event]) => event === 'ai.validation_failed'), false);
    assert.equal(state.events.filter(([event]) => event === 'ai.response_failed').length, 1);
  }
});

test('large rejection summaries cap details and exclude proposed identities and response text', () => {
  const audit = buildResponseAudit({
    content: 'private-response-body', finishReason: 'stop', firstContentMs: 1, responseMs: 2, toolCalls: [],
    usage: null, responseModel: 'mock', responseModels: ['mock'], responseId: 'resp', chunkCount: 2, contentChunks: 1,
  }, 1000, 'evidence', {
    missingIds: [],
    items: Array.from({ length: 1000 }, (_, i) => ({
      id: String(i + 1), status: 'unclassified', ruleIds: [], evidence: [], reasonCode: 'invalid_response',
      reason: 'private-response-value', diagnostic: { stage: 'schema', code: 'invalid_type',
        fieldPath: `items[${i}].identity.tier`, proposedIdentity: { family: 'private', product: 'private', tier: 'private' } },
    })),
  });
  assert.equal(audit.responseDiagnostic.rejectedItemCount, 1000);
  assert.equal(audit.responseDiagnostic.issues.length, 20);
  assert.ok(Buffer.byteLength(JSON.stringify(audit.responseDiagnostic)) < 16384);
  assert.doesNotMatch(JSON.stringify(audit), /private/);
});

test('evidence summaries use generated response coordinates instead of the model citation path', async () => {
  const state = setup(JSON.stringify({ items: [{ ...item, evidence: [{ path: 'customer-private-value-493827', quote: 'ChatGPT Plus' }] }] }));
    await assert.rejects(state.modelCall(job, new AbortController().signal), (error: any) => {
      const diagnostic = error.responseMetadata.responseDiagnostic;
    assert.equal(diagnostic.issues[0]!.fieldPath, 'items[0].evidence[0].path');
    assert.doesNotMatch(JSON.stringify(diagnostic), /customer-private-value/);
      return true;
    });
});

test('issue count and multibyte payloads obey the serialized diagnostic byte budget', () => {
  const audit = buildResponseAudit({
    content: '{}', finishReason: 'stop', firstContentMs: 1, responseMs: 2, toolCalls: [], usage: null,
    responseModel: 'mock', responseModels: ['mock'], responseId: 'resp', chunkCount: 1, contentChunks: 1,
  }, 21, 'evidence', {
    missingIds: [],
    items: Array.from({ length: 21 }, (_, i) => ({
      id: String(i + 1), status: 'unclassified', ruleIds: [], evidence: [], reasonCode: 'evidence_invalid', reason: 'unsupported',
      diagnostic: { stage: 'identity', code: 'identity_conflict', fieldPath: '字'.repeat(250) },
    })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(audit.responseDiagnostic, null, 2)) <= 12000);
  assert.ok(audit.responseDiagnostic.issues.length < 20);
  assert.equal(audit.responseDiagnostic.issuesTruncated, true);
  assert.equal(audit.responseDiagnostic.rejectedItemCount, 21);
});
