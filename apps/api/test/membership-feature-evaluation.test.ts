import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { evaluateMembershipFeatures } from '../scripts/evaluate-membership-features.js';
import {
  MEMBERSHIP_FEATURE_PROMPT_VERSION,
  MEMBERSHIP_FEATURE_REVIEW_PROMPT_VERSION,
} from '../src/ai/membership-feature-request.js';
import {
  MEMBERSHIP_FEATURE_FIXTURE_VERSION, MEMBERSHIP_FEATURE_HELD_OUT_IDS, membershipFeatureCases,
} from './fixtures/membership-feature-cases.js';

// Synthetic protocol controls, never persisted or presented as model observations.
const generation = (membershipKind: string, refs = [0, 1], id = '1') =>
  JSON.stringify({ items: [{ id, refs, membershipKind }] });
const review = (classificationDecision: boolean, code: string | null, refs = [0, 1]) =>
  JSON.stringify({ items: [{ id: '1', classificationDecision, code, refs }] });
const accepted = { id: '101', generation: generation('team_seat'), review: review(true, null) };
const total = membershipFeatureCases.length;

test('offline fixtures retain legacy IDs and diagnostic expectations separately from online examples', () => {
  assert.equal(total, 72);
  assert.deepEqual(membershipFeatureCases.slice(0, 29).map(item => item.id), Array.from({ length: 29 }, (_, index) => String(index + 101)));
  assert.equal(new Set(membershipFeatureCases.map(item => item.id)).size, membershipFeatureCases.length);
  for (const item of membershipFeatureCases) {
    assert.ok(item.name && item.spec && item.reason);
    assert.equal(item.reviewCode === null, item.expectedKind === item.proposedKind, item.id);
  }
  const find = (id: string) => membershipFeatureCases.find(item => item.id === id)!;
  assert.equal(find('106').reviewCode, 'delivery_mismatch');
  for (const id of ['120', '121', '122', '126', '127', '128', '129', '130']) {
    assert.notEqual(find(id).expectedKind, 'short_term', id);
    assert.equal(find(id).reviewCode, 'protection_mismatch', id);
  }
  for (const id of ['105', '109', '114', '123', '124', '125', '131']) {
    assert.equal(find(id).expectedKind, 'short_term', id);
    assert.equal(find(id).reviewCode, 'protection_mismatch', id);
  }
  assert.equal(find('107').expectedKind, 'top_up');
  assert.equal(find('118').expectedKind, 'top_up');
  assert.equal(find('132').expectedKind, 'top_up_half_price');
});

test('corrected offers and near neighbors have explicit offline labels and score rejected proposals independently', () => {
  const expectations = [
    { id: '117', expectedKind: 'top_up_half_price', proposedKind: 'top_up', reviewCode: 'delivery_mismatch' },
    { id: '133', expectedKind: 'account', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch' },
    { id: '134', expectedKind: 'team_seat', proposedKind: 'team_owner', reviewCode: 'delivery_mismatch' },
    { id: '135', expectedKind: 'team_non_rotating', proposedKind: 'team_non_rotating', reviewCode: null },
    { id: '136', expectedKind: 'team_non_rotating', proposedKind: 'team_rotating', reviewCode: 'delivery_mismatch' },
    { id: '137', expectedKind: 'short_term', proposedKind: 'account', reviewCode: 'protection_mismatch' },
    { id: '138', expectedKind: 'top_up_half_price', proposedKind: 'account', reviewCode: 'delivery_mismatch' },
    { id: '139', expectedKind: 'short_term', proposedKind: 'account', reviewCode: 'delivery_mismatch' },
    { id: '140', expectedKind: 'top_up', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch' },
    { id: '141', expectedKind: 'top_up', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch' },
    { id: '142', expectedKind: 'short_term', proposedKind: 'top_up', reviewCode: 'protection_mismatch' },
    { id: '143', expectedKind: 'team_non_rotating', proposedKind: 'team_non_rotating', reviewCode: null },
    { id: '144', expectedKind: 'unclassified', proposedKind: 'team_owner', reviewCode: 'insufficient_source' },
    { id: '145', expectedKind: 'top_up', proposedKind: 'short_term', reviewCode: 'protection_mismatch' },
    { id: '146', expectedKind: 'unclassified', proposedKind: 'team_seat', reviewCode: 'protection_mismatch' },
    { id: '147', expectedKind: 'short_term', proposedKind: 'account', reviewCode: 'protection_mismatch' },
    { id: '148', expectedKind: 'account', proposedKind: 'account', reviewCode: null },
    { id: '149', expectedKind: 'short_term', proposedKind: 'top_up', reviewCode: 'protection_mismatch' },
  ];
  for (const expected of expectations) {
    const fixture = membershipFeatureCases.find(item => item.id === expected.id);
    assert.ok(fixture, `Missing case ${expected.id}`);
    const { id, expectedKind, proposedKind, reviewCode } = fixture;
    assert.deepEqual({ id, expectedKind, proposedKind, reviewCode }, expected);
  }
  // Deliberately wrong synthetic classifications test scoring, not model accuracy.
  const report = evaluateMembershipFeatures({ cases: expectations.map(item => ({
    id: item.id, generation: generation(item.proposedKind), review: review(item.reviewCode === null, item.reviewCode),
  })) });
  for (const expected of expectations) {
    const row = report.cases.find(item => item.id === expected.id)!;
    assert.equal(row.status, 'valid', expected.id);
    assert.equal(row.classificationCorrect, expected.expectedKind === expected.proposedKind, expected.id);
    assert.equal(row.reviewCorrect, true, expected.id);
    assert.equal(row.passed, expected.expectedKind === expected.proposedKind, expected.id);
    assert.deepEqual(row.proposalRefs, [0, 1]);
    assert.equal(row.split, expected.id === '117' ? 'regression' : 'heldOut');
  }
  assert.equal(report.modelCalls, 0);
  assert.equal(report.semanticPopulationAccuracy, 'unknown');
});

test('valid wire records restore local IDs and score reviews against the fixed proposal', () => {
  const report = evaluateMembershipFeatures({ cases: [
    accepted,
    { id: '106', generation: generation('short_term'), review: review(false, 'delivery_mismatch') },
    { id: '120', generation: generation('short_term'), review: review(false, 'protection_mismatch') },
  ] });
  assert.deepEqual(report.coverage, { total, provided: 3, missing: total - 3, valid: 3, generationValid: 3, reviewValid: 3, ratio: 3 / total });
  assert.deepEqual(report.classification, { correct: 2, total, accuracy: 2 / total });
  assert.deepEqual(report.review, { correct: 3, total, accuracy: 3 / total });
  assert.equal(report.passed, 2);
  const ambiguousDelivery = report.cases.find(item => item.id === '106')!;
  assert.equal(ambiguousDelivery.generation?.id, '106');
  assert.equal(ambiguousDelivery.review?.id, '106');
  assert.equal(ambiguousDelivery.proposedKind, 'top_up');
  assert.equal(ambiguousDelivery.reviewCorrect, true);
  const wrongGeneration = report.cases.find(item => item.id === '120')!;
  assert.equal(wrongGeneration.classificationCorrect, false);
  assert.equal(wrongGeneration.reviewCorrect, true);
  assert.match(wrongGeneration.diagnostics.join(' '), /Expected classification top_up/);
  assert.equal(report.provenance, 'provided-recordings');
  assert.equal(report.semanticPopulationAccuracy, 'unknown');
  assert.equal(report.recordingPromptVersions, 'unknown');
  assert.equal(report.modelCalls, 0);
  assert.equal(report.fixtureVersion, MEMBERSHIP_FEATURE_FIXTURE_VERSION);
  assert.deepEqual(report.promptVersions, { generation: MEMBERSHIP_FEATURE_PROMPT_VERSION, review: MEMBERSHIP_FEATURE_REVIEW_PROMPT_VERSION });
});

test('a correct rejection with the wrong diagnostic is not a correct review', () => {
  const report = evaluateMembershipFeatures({ cases: [
    { id: '106', generation: generation('short_term'), review: review(false, 'protection_mismatch') },
    { id: '102', generation: generation('team_owner'), review: review(true, null) },
  ] });
  const wrongCode = report.cases.find(item => item.id === '106')!;
  assert.equal(wrongCode.reviewVerdictCorrect, true);
  assert.equal(wrongCode.reviewCodeCorrect, false);
  assert.equal(wrongCode.reviewCorrect, false);
  assert.equal(wrongCode.passed, false);
  assert.match(wrongCode.diagnostics.join(' '), /Expected review code delivery_mismatch; received protection_mismatch/);
  assert.equal(report.reviewVerdict.correct, 1);
  assert.equal(report.reviewCode.correct, 0);
  assert.equal(report.review.correct, 0);
  assert.equal(report.protocolErrors.cases, 0);
});

test('Team role, rotation deadlines and unsupported evidence fixtures use their frozen family in offline scoring', () => {
  const expected = ['unclassified', 'team_rotating', 'team_rotating', 'unclassified', 'unclassified',
    'unclassified', 'team_non_rotating', 'unclassified', 'unclassified',
    'team_owner', 'unclassified', 'team_owner', 'team_owner', 'team_seat',
    'team_non_rotating', 'team_rotating', 'unclassified', 'unclassified', 'unclassified',
    'unclassified', 'unclassified', 'team_seat', 'unclassified'];
  const selected = membershipFeatureCases.filter(item => Number(item.id) >= 150);
  assert.deepEqual(selected.map(item => item.expectedKind), expected);
  const report = evaluateMembershipFeatures({ cases: selected.map(item => ({
    id: item.id, generation: generation(item.expectedKind),
    review: review(item.expectedKind === item.proposedKind, item.reviewCode),
  })) });
  assert.equal(report.passed, 23);
  assert.equal(report.protocolErrors.cases, 0);
  assert.equal(report.semanticPopulationAccuracy, 'unknown');
  const legacy = evaluateMembershipFeatures({ cases: [{ id: '135', generation: generation('short_term'), review: review(true, null) }] });
  assert.equal(legacy.protocolErrors.generation, 1);
});

test('held-out scores exclude examples that appeared in the previous prompt', () => {
  const report = evaluateMembershipFeatures({ cases: [
    accepted,
    { id: '130', generation: generation('top_up'), review: review(false, 'protection_mismatch') },
  ] });
  assert.deepEqual(report.splits.regression, { total: 29, provided: 1, classificationCorrect: 1, reviewCorrect: 1, passed: 1 });
  assert.deepEqual(report.splits.heldOut, { total: MEMBERSHIP_FEATURE_HELD_OUT_IDS.length, provided: 1, classificationCorrect: 1, reviewCorrect: 1, passed: 1 });
  assert.deepEqual(report.cases.filter(item => item.split === 'heldOut').map(item => item.id), MEMBERSHIP_FEATURE_HELD_OUT_IDS);
});

test('missing records never pass and remain in all accuracy denominators', () => {
  const report = evaluateMembershipFeatures({ cases: [] });
  assert.equal(report.coverage.missing, total);
  assert.equal(report.coverage.valid, 0);
  assert.equal(report.passed, 0);
  assert.equal(report.classification.accuracy, 0);
  assert.equal(report.review.accuracy, 0);
  assert.ok(report.cases.every(item => item.status === 'missing'
    && !item.classificationCorrect && !item.reviewVerdictCorrect && !item.reviewCodeCorrect
    && item.generation === null && item.review === null && item.diagnostics.includes('Missing recording')));
});

test('protocol failures are isolated by stage and reject invalid JSON, IDs, refs and schemas', () => {
  const report = evaluateMembershipFeatures({ cases: [
    { id: '101', generation: '{"items":', review: review(true, null) },
    { id: '102', generation: generation('team_owner'), review: review(false, 'delivery_mismatch', [2]) },
    { id: '103', generation: generation('account', [0, 1], '103'), review: '{"items":[]}' },
    { id: '104', generation: generation('rental', [2]), review: review(true, 'delivery_mismatch') },
    { id: '105', generation: generation('invalid'), review: '{"items":[{"id":"1","classificationDecision":true,"code":null,"refs":[0],"extra":1}]}' },
    { id: '106', generation: generation('short_term', [0, 0]), review: review(false, 'invalid') },
  ] });
  assert.deepEqual(report.protocolErrors, { cases: 6, generation: 5, review: 5 });
  assert.equal(report.coverage.valid, 0);
  assert.equal(report.classification.correct, 1);
  assert.equal(report.review.correct, 1);
  assert.equal(report.passed, 0);
  assert.equal(report.coverage.missing, total - 6);
  assert.ok(report.cases.filter(item => item.status === 'protocol_error')
    .every(item => item.protocolErrors.length > 0 && item.diagnostics.some(message => message.includes('protocol error'))));
});

test('recording envelope rejects duplicates, unknown IDs and malformed rows without partial scoring', () => {
  assert.throws(() => evaluateMembershipFeatures({ cases: [accepted, accepted] }), /Duplicate case ID: 101/);
  assert.throws(() => evaluateMembershipFeatures({ cases: [accepted, { ...accepted, id: '999' }] }), /Unknown case ID: 999/);
  for (const malformed of [
    null, [], 'recording', {}, { cases: null }, { cases: {} }, { cases: [], extra: true },
    { cases: [null] }, { cases: [[]] }, { cases: [{ ...accepted, id: 101 }] },
    { cases: [{ id: '101', generation: accepted.generation }] },
    { cases: [{ ...accepted, generation: { items: [] } }] },
    { cases: [{ ...accepted, review: null }] }, { cases: [{ ...accepted, extra: true }] },
  ]) {
    assert.throws(() => evaluateMembershipFeatures(malformed), /Recording must|Each recording must/);
  }
});

test('CLI writes an offline report and rejects invalid recordings without creating a report', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'membership-evaluation-test-'));
  const script = fileURLToPath(new URL('../scripts/evaluate-membership-features.ts', import.meta.url));
  const input = path.join(directory, 'synthetic-protocol-controls.json');
  const output = path.join(directory, 'report.json');
  const rejectedOutput = path.join(directory, 'rejected.json');
  try {
    await writeFile(input, JSON.stringify({ cases: [accepted] }), 'utf8');
    const valid = spawnSync(process.execPath, ['--import', 'tsx', script, input, output], { encoding: 'utf8' });
    assert.equal(valid.status, 0, valid.stderr);
    const report = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(report.coverage.provided, 1);
    assert.equal(report.passed, 1);
    assert.equal(report.provenance, 'provided-recordings');
    assert.ok(valid.stdout.includes(`Evaluated 1/${total} recordings`));
    const savedReport = await readFile(output, 'utf8');
    const overwrite = spawnSync(process.execPath, ['--import', 'tsx', script, input, output], { encoding: 'utf8' });
    assert.notEqual(overwrite.status, 0);
    assert.equal(await readFile(output, 'utf8'), savedReport);
    await writeFile(input, JSON.stringify({ cases: [accepted, accepted] }), 'utf8');
    const invalid = spawnSync(process.execPath, ['--import', 'tsx', script, input, rejectedOutput], { encoding: 'utf8' });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Duplicate case ID: 101/);
    await assert.rejects(readFile(rejectedOutput), { code: 'ENOENT' });
    const samePath = spawnSync(process.execPath, ['--import', 'tsx', script, input, input], { encoding: 'utf8' });
    assert.equal(samePath.status, 1);
    assert.match(samePath.stderr, /Report path must differ/);
  } finally {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('membership-evaluation-test-'));
    await rm(directory, { recursive: true, force: true });
  }
});
