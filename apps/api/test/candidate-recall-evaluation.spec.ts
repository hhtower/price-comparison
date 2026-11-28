import assert from 'node:assert/strict';
import test from 'node:test';
import { BoundedCandidateIndex } from '../src/standardization/candidate-index.js';
import { evaluateCandidateRecall } from '../src/standardization/candidate-recall-evaluation.js';

test('offline recall counts reviewed targets and weights without treating other candidates as errors', () => {
  const index = new BoundedCandidateIndex([
    { id: 'a', family: 'acme', product: 'studio', tier: 'plus', aliases: [] },
    { id: 'b', family: 'bravo', product: 'editor', tier: 'plus', aliases: [] },
  ]);
  const report = evaluateCandidateRecall(index, [
    { id: 'first', query: { text: 'Acme Studio Plus' }, expectedId: 'a', weight: 2 },
    { id: 'alternative', query: { text: 'Plus 月卡' }, expectedId: 'b' },
    { id: 'missing', query: { text: 'no such brand' }, expectedId: 'a' },
  ]);
  assert.equal(report.cases, 3);
  assert.equal(report.total, 4);
  assert.equal(report.recalled, 3);
  assert.equal(report.top1, 2);
  assert.equal(report.top5, 3);
  assert.equal(report.meanReciprocalRank, 0.625);
  assert.deepEqual(report.rows.map(row => row.rank), [1, 2, 0]);
  assert.equal(report.rows[1]?.candidateIds.length, 2);
});

test('offline recall rejects duplicate case ids and invalid weights rather than inflating the denominator', () => {
  const index = new BoundedCandidateIndex([]);
  const row = { id: 'one', query: { text: 'Plus' }, expectedId: 'a' };
  assert.throws(() => evaluateCandidateRecall(index, [row, row]), /duplicate/i);
  for (const weight of [0, -1, 0.5, NaN]) {
    assert.throws(() => evaluateCandidateRecall(index, [{ ...row, weight }]), /weight/i);
  }
});
