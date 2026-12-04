import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jitteredIntervalMs } from '../src/crawler/jitter.js';

for (const [target, expected] of [
  [2_700_000, [2_430_000, 2_700_000, 2_970_000]],
  [3_600_000, [3_240_000, 3_600_000, 3_960_000]],
  [4_003, [3_603, 4_003, 4_403]],
  [1_000, [1_000, 1_050, 1_100]],
  [999, [1_000, 1_049, 1_098]],
  [500, [1_000, 1_000, 1_000]],
  [1, [1_000, 1_000, 1_000]],
] as const) {
  test(`jitteredIntervalMs redraws bounded integer delays for target ${target}`, (context) => {
    const samples = [0, 0.5, 1 - Number.EPSILON];
    context.mock.method(Math, 'random', () => samples.shift()!);
    assert.deepEqual([
      jitteredIntervalMs(target),
      jitteredIntervalMs(target),
      jitteredIntervalMs(target),
    ], expected);
  });
}

test('jitteredIntervalMs rejects invalid targets and unsafe jitter bounds', () => {
  for (const target of [0, -1, 1_000.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => jitteredIntervalMs(target), /target interval/i);
  }
});
