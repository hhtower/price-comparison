import assert from 'node:assert/strict';
import test from 'node:test';
import { settlementEvidence } from '../src/platforms/source-evidence.js';
import { normalizeProductEvidence } from '../src/standardization/fingerprint.js';

test('settlement treats absent descriptions and persisted empty evidence equally', () => {
  const fresh = { name: 'Product', sourceData: { minimum: 1 } };
  const persisted = { name: 'Product', sourceData: { minimum: 1, evidence: '' } };
  assert.deepEqual(settlementEvidence(fresh), settlementEvidence(persisted));
  assert.deepEqual(settlementEvidence(fresh).sourceData, { evidence: '', minimum: 1 });
  assert.deepEqual(normalizeProductEvidence(fresh).sourceData, { minimum: 1 });
});

test('settlement compares a fresh complete body with persisted evidence without mutating either', () => {
  const fresh = { name: 'Product', description: 'Summary\nFull body', sourceData: { evidence: 'Summary', content: 'Full body' } };
  const persisted = { name: 'Product', sourceData: { evidence: 'Summary Full body', content: 'Full body' } };
  const snapshot = structuredClone([fresh, persisted]);
  assert.deepEqual(settlementEvidence(fresh), settlementEvidence(persisted));
  assert.deepEqual([fresh, persisted], snapshot);
});

test('settlement keeps old persisted evidence separate from changed or removed source descriptions', () => {
  const persisted = { name: 'Product', sourceData: { evidence: 'Old terms' } };
  for (const description of ['New terms', '', undefined]) {
    const fresh = { name: 'Product', description };
    assert.notDeepEqual(settlementEvidence(persisted), settlementEvidence(fresh));
  }
  assert.equal(settlementEvidence({
    name: 'Product', description: '', sourceData: { evidence: 'Old terms' },
  }).sourceData.evidence, '');
});

test('settlement retains identity, quantity rules and category differences', () => {
  const baseline = { name: 'Product', spec: 'Monthly', sourceCategory: 'Accounts', sourceData: { minimum: 1, evidence: '' } };
  for (const changed of [
    { ...baseline, name: 'Other product' }, { ...baseline, spec: 'Annual' },
    { ...baseline, sourceCategory: 'Codes' }, { ...baseline, sourceData: { minimum: 3, evidence: '' } },
  ]) assert.notDeepEqual(settlementEvidence(baseline), settlementEvidence(changed));
});
