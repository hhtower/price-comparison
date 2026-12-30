import { afterEach, expect, it, vi } from 'vitest';
import { observeBehavior, recordBehavior, quoteContext } from './behavior.js';

let stop;
afterEach(() => { stop?.(); document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('keeps quote identity and repeat clicks without collecting merchant text, URLs or credentials', () => {
  const send = vi.fn();
  stop = observeBehavior(send);
  for (const shopId of ['1', '1', '2']) {
    recordBehavior('outbound', quoteContext('compare', '42', { shopId, productId: `10${shopId}`, price: '12.34', currency: 'CNY', productUrl: 'private', shop: 'secret' }));
  }
  stop();
  const rows = send.mock.calls.flatMap(([batch]) => batch);
  expect(rows.map(row => row.shopId)).toEqual(['1', '1', '2']);
  expect(new Set(rows.map(row => row.id)).size).toBe(3);
  expect(rows[0]).toMatchObject({ productId: '101', standardProductId: '42', entry: 'compare', price: 12.34 });
  expect(JSON.stringify(rows)).not.toMatch(/secret|private/);
});

it('requires continuous visible exposure and deduplicates remounts within a page', async () => {
  vi.useFakeTimers();
  const send = vi.fn();
  let notify;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { notify = callback; }
    observe() {} unobserve() {} disconnect() {}
  });
  const target = document.createElement('a');
  target.dataset.exposure = JSON.stringify({ entry: 'catalog', standardProductId: '42' });
  document.body.append(target);
  stop = observeBehavior(send);
  const show = ratio => notify([{ target, intersectionRatio: ratio, isIntersecting: ratio > 0 }]);
  show(0.6); await vi.advanceTimersByTimeAsync(800); show(0.4); await vi.advanceTimersByTimeAsync(1200);
  expect(send).not.toHaveBeenCalled();
  show(1); await vi.advanceTimersByTimeAsync(1500); show(0); show(1); await vi.advanceTimersByTimeAsync(1500);
  stop();
  expect(send.mock.calls.flatMap(([batch]) => batch)).toHaveLength(1);
});

it('never sends queued events under a different account scope', () => {
  const send = vi.fn();
  let scope = 'first';
  stop = observeBehavior(send, () => scope);
  recordBehavior('filter');
  scope = 'second';
  recordBehavior('history_open');
  stop();
  expect(send.mock.calls.map(([rows, key]) => [key, rows.map(row => row.name)])).toEqual([
    ['first',['filter']], ['second',['history_open']],
  ]);
});
