import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createVisitTracker } from './analytics.js';

let stop;
const payloads = () => fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
  localStorage.clear(); sessionStorage.clear(); history.replaceState({}, '', '/');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
});
afterEach(() => {
  stop?.(); stop = undefined; history.replaceState({}, '', '/');
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

it.each([
  ['https://www.google.com.hk/search?q=secret', 'google'], ['https://cn.bing.com/', 'bing'],
  ['https://m.baidu.com/', 'baidu'], ['https://chatgpt.com/c/secret', 'chatgpt'],
  ['https://gemini.google.com/app/secret', 'gemini'], ['https://www.perplexity.ai/', 'perplex'],
  ['https://chat.deepseek.com/', 'deepseek'], ['https://claude.ai/', 'claude'],
  ['https://chatgpt.com.example.net/', 'external'], ['https://notbaidu.com/', 'external'],
  ['https://mail.google.com/', 'external'], [location.origin + '/guide', 'internal'], ['', 'direct'],
])('classifies %s without reporting the referrer', (referrer, source) => {
  vi.spyOn(document, 'referrer', 'get').mockReturnValue(referrer);
  history.replaceState({}, '', '/?c=abc');
  stop = createVisitTracker().start('catalog');
  expect(payloads()[0]).toMatchObject({ source, channel: 'abc' });
  expect(fetch.mock.calls[0][1].body).not.toMatch(/https?:|secret/);
});

it('keeps a short channel through navigation and reload without collecting other URL fields', () => {
  history.replaceState({}, '', '/?c=a&token=private');
  const tracker = createVisitTracker(); stop = tracker.start('catalog');
  const first = payloads()[0];
  expect(first.channel).toBe('a');
  stop(); history.replaceState({}, '', '/tools'); stop = tracker.start('tools_ai');
  expect(payloads().at(-1)).toMatchObject({ channel: 'a', sessionId: first.sessionId });
  stop(); stop = createVisitTracker().start('catalog');
  expect(payloads().at(-1).channel).toBe('a');
  expect(JSON.stringify(payloads())).not.toContain('private');
});

it('switches channels on a new link, preserving the previous visit snapshot', () => {
  history.replaceState({}, '', '/?c=a');
  const tracker = createVisitTracker(); stop = tracker.start('catalog');
  const first = payloads()[0];
  history.pushState({}, '', '/?c=b');
  tracker.action('outbound');
  expect(payloads().at(-1)).toMatchObject({ channel: 'b', visitorId: first.visitorId });
  expect(payloads().at(-1).visitId).not.toBe(first.visitId);
  expect(payloads().filter(value => value.visitId === first.visitId).every(value => value.channel === 'a')).toBe(true);
  expect(payloads().at(-1).actions[0].name).toBe('outbound');
});

it('expires channel attribution after idle time even if the old link remains in the address bar', async () => {
  history.replaceState({}, '', '/?c=a');
  const tracker = createVisitTracker(); stop = tracker.start('catalog');
  const first = payloads()[0];
  expect(first.channel).toBe('a');
  await vi.advanceTimersByTimeAsync(31 * 60000);
  tracker.action('search');
  expect(payloads().at(-1).channel).toBeUndefined();
  expect(payloads().at(-1).sessionId).not.toBe(first.sessionId);
});

it.each(['reload', 'filter'])('does not reactivate an expired channel through %s', async mode => {
  history.replaceState({}, '', '/?c=a');
  const tracker = createVisitTracker(); stop = tracker.start('catalog');
  expect(payloads()[0].channel).toBe('a');
  await vi.advanceTimersByTimeAsync(31 * 60000);
  if (mode === 'reload') { stop(); stop = createVisitTracker().start('catalog'); }
  else { history.replaceState({}, '', '/?c=a&sort=price'); tracker.action('filter'); }
  expect(payloads().at(-1).channel).toBeUndefined();
});

it('keeps active tab attribution when another tab rotates the shared session', async () => {
  history.replaceState({}, '', '/?c=a');
  const tracker = createVisitTracker(); stop = tracker.start('catalog');
  await vi.advanceTimersByTimeAsync(60000);
  localStorage.setItem('price-radar:session', JSON.stringify({ id: '44444444-4444-4444-8444-444444444444', at: Date.now() }));
  tracker.action('outbound');
  expect(payloads().at(-1).channel).toBe('a');
});

it('does not rotate another active tab session when this tab resumes after idle', async () => {
  history.replaceState({}, '', '/?c=a');
  const tracker = createVisitTracker(); stop = tracker.start('catalog');
  const sharedId = payloads()[0].sessionId;
  await vi.advanceTimersByTimeAsync(31 * 60000);
  localStorage.setItem('price-radar:session', JSON.stringify({ id: sharedId, at: Date.now() }));
  tracker.action('outbound');
  expect(payloads().at(-1)).toMatchObject({ sessionId: sharedId });
  expect(payloads().at(-1).channel).toBeUndefined();
});

it('does not inherit an unrelated tab channel from shared local storage', () => {
  history.replaceState({}, '', '/?c=a');
  stop = createVisitTracker().start('catalog');
  stop(); sessionStorage.clear(); history.replaceState({}, '', '/');
  stop = createVisitTracker().start('catalog');
  expect(payloads().at(-1).channel).toBeUndefined();
});

it('allows a fresh navigation from an external ad to reuse the same code after expiry', async () => {
  history.replaceState({}, '', '/?c=a');
  stop = createVisitTracker().start('catalog');
  await vi.advanceTimersByTimeAsync(31 * 60000); stop();
  Object.defineProperty(document, 'referrer', { configurable: true, value: 'https://ads.example/' });
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'navigate' }]);
  stop = createVisitTracker().start('catalog');
  expect(payloads().at(-1).channel).toBe('a');
  Object.defineProperty(document, 'referrer', { configurable: true, value: '' });
});

it('does not reactivate an old tagged document when returning from an untagged page after expiry', async () => {
  history.replaceState({}, '', '/?c=a'); stop = createVisitTracker().start('catalog');
  stop(); history.replaceState({}, '', '/tools'); stop = createVisitTracker().start('tools_ai');
  await vi.advanceTimersByTimeAsync(31 * 60000); stop();
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'back_forward' }]);
  history.replaceState({}, '', '/?c=a'); stop = createVisitTracker().start('catalog');
  expect(payloads().at(-1).channel).toBeUndefined();
});

it('does not treat same-document history restoration as another promotion click', async () => {
  history.replaceState({}, '', '/?c=a');
  const tracker = createVisitTracker(); stop = tracker.start('catalog');
  history.pushState({}, '', '/products/1'); window.dispatchEvent(new PopStateEvent('popstate'));
  tracker.action('search');
  await vi.advanceTimersByTimeAsync(31 * 60000);
  history.replaceState({}, '', '/?c=a'); window.dispatchEvent(new PopStateEvent('popstate'));
  tracker.action('outbound');
  expect(payloads().at(-1).channel).toBeUndefined();
});

it('a duplicated tab continues its inherited, unexpired attribution without sharing future changes', () => {
  history.replaceState({}, '', '/?c=a');
  const original = createVisitTracker(); stop = original.start('catalog');
  stop(); history.replaceState({}, '', '/tools'); stop = original.start('tools_ai');
  const inherited = sessionStorage.getItem('price-radar:channel');
  stop(); history.replaceState({}, '', '/?c=b'); stop = original.start('catalog');
  expect(payloads().at(-1).channel).toBe('b');
  stop(); sessionStorage.setItem('price-radar:channel', inherited); history.replaceState({}, '', '/tools');
  stop = createVisitTracker().start('tools_ai');
  expect(payloads().at(-1).channel).toBe('a');
});

it.each(['', 'A', '../secret', 'https://example.com', 'a'.repeat(33), 'a&c=b', '%0a', '广告'])(
  'ignores invalid or ambiguous channel %s while keeping normal analytics working', value => {
    history.replaceState({}, '', '/?c=' + value);
    stop = createVisitTracker().start('catalog');
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0].channel).toBeUndefined();
  },
);

it('keeps in-memory attribution when browser storage is unavailable', () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
  history.replaceState({}, '', '/?c=ad_1-x');
  const tracker = createVisitTracker(); stop = tracker.start('catalog');
  stop(); history.replaceState({}, '', '/tools'); stop = tracker.start('tools_ip');
  expect(payloads().at(-1).channel).toBe('ad_1-x');
});
