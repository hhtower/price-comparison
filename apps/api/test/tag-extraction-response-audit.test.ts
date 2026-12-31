import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { classifyProviderFailure, createOpenAiModelCall } from '../src/ai/ai.worker.js';
import type { AiBatchResultMetadata } from '../src/ai/response-audit.js';

const job = { id: 7n, attempts: 1n, claimed_by: 'tag-audit-worker', lease_until: new Date(Date.now() + 60000),
  row: { job_id: 3n, job_type: 'tag_extraction', step: 'request', claim_token: 'tag-audit-claim' } };
const inputs = [
  { productId: 11n, name: 'Private listing', spec: '1\u4e2a\u6708', sourceData: null },
  { productId: 12n, name: 'Other listing', spec: null, sourceData: null },
];

function setup(content: string, finishReason: string | null = 'stop', throwingLogger = false,
  reviewProposals?: Array<{ name: string; value: import('@price-comparison/catalog/purchase-attributes').TagValue }>) {
  const events: unknown[][] = [];
  let sends = 0;
  const repository = {
    getTagExtractionBatchInputs: async () => ({ jobId: 3n, model: 'mock', inputs, stage: reviewProposals ? 'review' : 'generate',
      ...(reviewProposals ? { proposals: { items: [{ id: '11', tags: reviewProposals }, { id: '12', tags: [] }] } } : {}) }),
  };
  const modelCall = createOpenAiModelCall(repository as never, {
    AI_BASE_URL: 'https://mock.invalid/v1', AI_API_KEY: 'private-key', AI_MODEL: 'mock',
  }, async (_url, init) => {
    sends++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, true);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.deepEqual(body.stream_options, { include_usage: true });
    return new Response([
      { id: 'resp-tag', model: 'actual-model', choices: [{ delta: { content: content.slice(0, 3) } }] },
      { id: 'resp-tag', model: 'actual-model', choices: [{ delta: { content: content.slice(3) }, finish_reason: finishReason }] },
      { id: 'resp-tag', model: 'actual-model', choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n');
  }, { log: (...args: unknown[]) => {
    events.push(args);
    if (throwingLogger && args[0] === 'ai.validation_failed') throw new Error('audit logger unavailable');
  } });
  async function run() {
    const result = await modelCall(job, new AbortController().signal);
    assert.equal(sends, 1);
    return result;
  }
  async function rejected() {
    const failure = await modelCall(job, new AbortController().signal).then(() => assert.fail('response accepted'), classifyProviderFailure);
    assert.equal(sends, 1);
    return failure;
  }
  return { events, run, rejected };
}

function assertProvenance(metadata: AiBatchResultMetadata | undefined, content: string) {
  assert.ok(metadata?.responseDiagnostic, 'tag response must retain shared audit metadata');
  assert.equal(metadata.responseId, 'resp-tag');
  assert.equal(metadata.responseModel, 'actual-model');
  assert.deepEqual(metadata.usage, { promptTokens: 10, completionTokens: 20, totalTokens: 30 });
  assert.equal(typeof metadata.responseMs, 'number');
  assert.equal(typeof metadata.firstContentMs, 'number');
  const diagnostic = metadata.responseDiagnostic;
  assert.equal(diagnostic.contentSha256, createHash('sha256').update(content).digest('hex'));
  assert.equal(diagnostic.outputBytes, Buffer.byteLength(content));
  assert.equal(diagnostic.chunkCount, 3);
  assert.equal(diagnostic.contentChunks, 2);
  assert.equal(diagnostic.inputCount, 2);
  assert.equal(diagnostic.finishReason, 'stop');
  assert.doesNotMatch(JSON.stringify(metadata), /Private listing|private-response|private-key|\u4e2a\u6708/);
  return diagnostic;
}

test('successful tag streams return response provenance and counts with the decision', async () => {
  const tag = { name: 'duration', value: 30 };
  const content = JSON.stringify({ items: [{ id: '11', tags: [tag] }, { id: '12', tags: [] }] });
  const state = setup(content);
  const result = await state.run();
  assert.deepEqual(result.tagExtractionItems, [
    { productId: 11n, tags: [{ name: 'duration', value: 30, evidence: [], proposalIndex: 0 }], rejectedTags: [] },
    { productId: 12n, tags: [], rejectedTags: [] },
  ]);
  const diagnostic = assertProvenance(result.metadata, content);
  assert.equal(diagnostic.phase, 'evidence');
  assert.equal(diagnostic.code, 'accepted');
  assert.equal(diagnostic.returnedItemCount, 2);
  assert.equal(diagnostic.missingItemCount, 0);
});

test('partial extraction responses retain provenance and fail without inventing empty decisions', { timeout: 5000 }, async () => {
  const content = '{"items":[{"id":"11","tags":[]}]}';
  const state = setup(content);
  const diagnostic = assertProvenance((await state.rejected()).responseMetadata, content);
  assert.equal(diagnostic.code, 'invalid_response');
});

test('review rejection counts measure affected items while preserving accepted facts', { timeout: 5000 }, async () => {
  const tags = [
    { name: 'duration', value: 30 },
    { name: 'private-response', value: 'yes' },
    { name: 'another-private-response', value: 'yes' },
  ];
    const content = JSON.stringify({ items: [
      { id: '11', feedback: '', accepted: [true, false, false], complete: true },
      { id: '12', feedback: '', accepted: [], complete: true },
    ] });
    const result = await setup(content, 'stop', false, tags).run();
    const diagnostic = assertProvenance(result.metadata, content);
    assert.equal(diagnostic.returnedItemCount, 2);
    assert.equal(diagnostic.missingItemCount, 0);
    assert.equal(diagnostic.rejectedItemCount, 1, 'two rejected tags on one product count as one affected item');
    assert.equal(diagnostic.code, 'items_rejected');
    const saved = result.tagExtractionItems!;
    assert.deepEqual(saved[0]!.tags, [{ name: 'duration', value: 30, evidence: [], proposalIndex: 0 }]);
    assert.deepEqual(saved[0]!.reviewDecisions, [true, false, false]);
    assert.equal(saved[0]!.rejectedTags.length, 2);
    assert.deepEqual(saved[0]!.rejectedTags.map(tag => [tag.proposalIndex, tag.reasonCode]), [[1, 'review_rejected'], [2, 'review_rejected']]);
});

for (const [name, content, phase] of [
  ['JSON', '{"private-response":', 'json'],
  ['items type', '{"items":"private-response"}', 'schema'],
  ['root keys', '{"items":[],"private-response":true}', 'schema'],
  ['tag fields', '{"items":[{"id":"11","tags":[{"name":"duration","value":[]}]}]}', 'schema'],
  ['extra tag keys', '{"items":[{"id":"11","tags":[{"name":"duration","value":30,"extra":"private-response"}]}]}', 'schema'],
  ...['subscription_warranty', 'usage_warranty', 'warranty_terms'].map(name => [
    name, JSON.stringify({ items: [{ id: '11', tags: [{ name, value: 'private-response' }] }, { id: '12', tags: [] }] }), 'schema',
  ] as const),
  ['duplicate IDs', '{"items":[{"id":"11","tags":[]},{"id":"11","tags":[]}]}', 'schema'],
  ['unknown IDs', '{"items":[{"id":"99","tags":[]}]}', 'schema'],
  ['unsafe IDs', '{"items":[{"id":"0","tags":[]}]}', 'schema'],
] as const) {
  test(`invalid tag ${name} retains completed response provenance without saving or retrying`, { timeout: 5000 }, async () => {
    const state = setup(content);
    const failure = await state.rejected();
    assert.equal(failure.retryClass, 'invalid_response');
    assert.equal(failure.requestOutcome, 'confirmed');
    const diagnostic = assertProvenance(failure.responseMetadata, content);
    assert.equal(diagnostic.phase, phase);
    assert.equal(diagnostic.code, phase === 'json' ? 'invalid_json' : 'invalid_response');
    const validationEvents = state.events.filter(([event]) => event === 'ai.validation_failed');
    assert.equal(validationEvents.length, 1);
    assert.doesNotMatch(JSON.stringify(validationEvents), /private-response|private-key/);
  });
}

test('throwing tag audit loggers preserve the validation failure and its response metadata', async () => {
  const content = '{"items":false}';
  const state = setup(content, 'stop', true);
  await assert.rejects(state.run(), (error: any) => {
    assert.equal(error.retryClass, 'invalid_response');
    assert.equal(error.retryable, false);
    assert.equal(error.requestOutcome, 'confirmed');
    assert.match(error.message, /items array/);
    assertProvenance(error.responseMetadata, content);
    return true;
  });
});

test('truncated tag streams retain transport diagnostics without saving a partial result or resending', { timeout: 5000 }, async () => {
  for (const finishReason of [null, 'length']) {
    const state = setup('{"items":', finishReason);
    const failure = await state.rejected();
    assert.equal(failure.requestOutcome, finishReason === null ? 'unknown' : 'confirmed');
    assert.equal(failure.responseMetadata, undefined);
    assert.equal(state.events.some(([event]) => event === 'ai.validation_failed'), false);
    assert.equal(state.events.filter(([event]) => event === 'ai.response_failed').length, 1);
  }
});
