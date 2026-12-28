import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCatalogWorker } from '../src/workers/catalog.worker.js';

test('catalog worker drains work and stops after the current publication', async () => {
  const controller = new AbortController();
  let calls = 0;
  await runCatalogWorker(async queue => {
    if (queue === 'ratings') return false;
    if (++calls === 3) controller.abort();
    return true;
  }, controller.signal);
  assert.equal(calls, 3);
});

test('a slow rating batch does not block product publication or get abandoned at shutdown', { timeout: 2000 }, async () => {
  const controller = new AbortController();
  const release = Promise.withResolvers<void>();
  let ratings = 0, products = 0;
  await runCatalogWorker(async queue => {
    if (queue === 'ratings') {
      await release.promise;
      ratings++;
    } else if (++products === 8) {
      controller.abort();
      release.resolve();
    }
    return true;
  }, controller.signal);
  assert.deepEqual({ ratings, products }, { ratings: 1, products: 8 });
});

test('catalog worker can cancel its idle wait', async () => {
  const controller = new AbortController();
  const running = runCatalogWorker(async () => false, controller.signal);
  setImmediate(() => controller.abort());
  await running;
});

test('a rolled-back concurrent update does not stall publication for five seconds', { timeout: 2000 }, async () => {
  const controller = new AbortController();
  const errors: string[] = [];
  let attempts = 0;
  await runCatalogWorker(async queue => {
    if (queue === 'ratings') return false;
    if (++attempts === 1) throw Object.assign(new Error('serialization'), { code: '40001' });
    controller.abort();
    return true;
  }, controller.signal, { error(message: string) { errors.push(message); } });
  assert.equal(attempts, 2);
  assert.deepEqual(errors, []);
});

test('catalog worker sanitizes failures and cancels retry backoff', async () => {
  const controller = new AbortController();
  const errors: string[] = [];
  await runCatalogWorker(async queue => {
    if (queue === 'ratings') return false;
    throw new Error('private source data');
  }, controller.signal, {
    error(message: string) { errors.push(message); controller.abort(); },
  });
  assert.deepEqual(errors, ['catalog.projection_failed']);
});
