import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkerRuntime } from '../src/workers/worker-runtime.js';

const truncated = () => Object.assign(new Error('truncated'), {
  retryClass: 'invalid_response', retryable: false, requestOutcome: 'confirmed', outputLimit: true,
});
const options = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 10_000,
  reserveRecovery: () => true });

test('confirmed truncation recovers only the failed request once with a distinct reason', async () => {
  const attempts: unknown[] = [];
  const result = await WorkerRuntime.runRequest(async reason => {
    attempts.push(reason);
    if (!reason) throw truncated();
    return 'complete';
  }, options());
  assert.equal(result, 'complete');
  assert.deepEqual(attempts, [undefined, 'output_limit']);
});

test('HTTP temporary failures use the shared bounded recovery and do not replay a repeated failure', async () => {
  for (const status of [429, 524]) {
    let attempts = 0;
    const error = Object.assign(new Error('temporary'), { status, headers: new Headers({ 'retry-after': '0' }) });
    await assert.rejects(WorkerRuntime.runRequest(async () => { attempts++; throw error; }, options()), error);
    assert.equal(attempts, 2);
  }
});

test('explicit recovery delays bound the attempts and each failure is classified again', async () => {
  const busy = Object.assign(new Error('busy'), { status: 503 });
  const config = { ...options(), recoveryDelaysMs: [5, 10] };
  const attempts: unknown[] = [];
  await assert.rejects(WorkerRuntime.runRequest(async reason => {
    attempts.push(reason);
    throw reason ? busy : truncated();
  }, config), busy);
  assert.deepEqual(attempts, [undefined, 'output_limit', 'provider_transient']);
  for (const terminal of [new Error('unknown'), Object.assign(new Error('unauthorized'), { status: 401 })]) {
    let calls = 0;
    await assert.rejects(WorkerRuntime.runRequest(async () => { throw ++calls === 1 ? busy : terminal; }, config), terminal);
    assert.equal(calls, 2);
  }
});

test('unknown, policy, configuration and semantic failures are never automatically replayed', async () => {
  for (const error of [
    new Error('socket closed'), Object.assign(new Error('unauthorized'), { status: 401 }),
    Object.assign(new Error('response_format unavailable'), { status: 400 }),
    Object.assign(new Error('outside HTTP range'), { status: 600 }),
    Object.assign(new Error('invalid JSON'), { retryClass: 'invalid_response', retryable: false, requestOutcome: 'confirmed' }),
    Object.assign(new Error('policy'), { retryClass: 'provider_policy_rejection', retryable: false, requestOutcome: 'confirmed' }),
    Object.assign(new Error('policy'), { status: 503, code: 'content_policy_violation' }),
    Object.assign(new Error('unconfirmed length'), { outputLimit: true }),
  ]) {
    let attempts = 0;
    await assert.rejects(WorkerRuntime.runRequest(async () => { attempts++; throw error; }, options()), error);
    assert.equal(attempts, 1);
  }
});

test('expired requests never start and cancellation before recovery consumes no allowance', async () => {
  let attempts = 0;
  await assert.rejects(WorkerRuntime.runRequest(async () => { attempts++; }, { ...options(), deadlineAt: Date.now() - 1 }),
    /deadline/u);
  const controller = new AbortController();
  await assert.rejects(WorkerRuntime.runRequest(async () => {
    attempts++;
    controller.abort(new Error('cancelled'));
    throw truncated();
  }, { ...options(), signal: controller.signal, reserveRecovery: () => assert.fail('no recovery after cancellation') }),
  /cancelled/u);
  assert.equal(attempts, 1);
});

test('recovery requires remaining whole-turn allowance and respects Retry-After beyond the deadline', async () => {
  for (const exhausted of [true, false]) {
    let attempts = 0;
    const error = Object.assign(new Error('busy'), { status: 429, headers: new Headers({ 'retry-after': exhausted ? '0' : '3600' }) });
    await assert.rejects(WorkerRuntime.runRequest(async () => { attempts++; throw error; },
      { ...options(), reserveRecovery: () => !exhausted }), error);
    assert.equal(attempts, 1);
  }
});

test('cancellation during backoff prevents another request', async () => {
  const controller = new AbortController();
  let attempts = 0;
  let reserved!: () => void;
  const ready = new Promise<void>(resolve => { reserved = resolve; });
  const pending = WorkerRuntime.runRequest(async () => {
    attempts++;
    throw Object.assign(new Error('busy'), { status: 524, headers: new Headers({ 'retry-after': '2' }) });
  }, { ...options(), signal: controller.signal, reserveRecovery: () => { reserved(); return true; } });
  await ready;
  controller.abort(new Error('cancelled'));
  await assert.rejects(pending, /cancelled/u);
  assert.equal(attempts, 1);
});
