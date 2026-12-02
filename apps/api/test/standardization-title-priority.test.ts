import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCandidateSearchQuery, buildExtractionPayload } from '../src/ai/adaptive-batching.js';
import { explicitIdentityConflict, identityEvidenceByPriority } from '../src/standardization/identity-policy.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { parseStandardizationProtocolResponse } from '../src/ai/ai.schemas.js';
import { validateStandardizationEvidence } from '../src/ai/standardization-evidence.js';

const gpt = { family: 'openai', product: 'chatgpt', tier: 'plus' };
const claude = { family: 'anthropic', product: 'claude', tier: 'pro' };

test('original title decides a complete identity despite contrary display, spec, category and body', () => {
  const payload = buildExtractionPayload({
    id: '1', name: 'Claude Pro', sourceName: 'ChatGPT Plus', spec: 'Claude Pro',
    category: 'Claude', description: '实际交付 Claude Pro 账号。',
  });
  assert.equal(payload.name, 'ChatGPT Plus');
  assert.deepEqual(identityEvidenceByPriority(payload, 'text'), { name: 'ChatGPT Plus' });
  assert.equal(explicitIdentityConflict(gpt, payload, 'text'), null);
  assert.ok(explicitIdentityConflict(claude, payload, 'text'));
  assert.equal(buildCandidateSearchQuery(payload).canonicalKey, buildCanonicalStandardKey(gpt));
  const inputs = [{ id: '1', payload, candidateStandardProductIds: ['91', '92'] }];
  const candidates = [{ id: '91', ...gpt, aliases: [] }, { id: '92', ...claude, aliases: [] }];
  const response = parseStandardizationProtocolResponse({ items: [{
    id: '1', standardProductId: '91', nullReason: null, evidence: [{ path: 'name', quote: 'ChatGPT Plus' }],
  }] }, inputs);
  assert.equal(validateStandardizationEvidence(response, inputs, candidates), response);
});

test('title warranty and identity scopes are not replaced by lower-priority claims', () => {
  const payload = { name: 'Claude Pro', sourceData: { evidence: '订阅已到期，实际只提供账号截图。' } };
  assert.deepEqual(identityEvidenceByPriority(payload, 'text'), { name: 'Claude Pro' });
  assert.equal(explicitIdentityConflict(claude, payload, 'text'), null);
});

test('an incomplete title retains non-conflicting supplemental facts for model review', () => {
  const payload = { name: '会员账号', sourceData: { evidence: '实际交付 Claude Pro 账号。' } };
  assert.deepEqual(identityEvidenceByPriority(payload, 'text'), payload);
  assert.equal(explicitIdentityConflict(claude, payload, 'text'), null);
  assert.ok(explicitIdentityConflict(gpt, payload, 'text'));
  const partial = { name: 'Claude 账号', sourceData: { evidence: '实际交付 ChatGPT Plus 账号。' } };
  assert.ok(explicitIdentityConflict(gpt, partial, 'text'), 'a body identity cannot replace an explicit title brand');
});
