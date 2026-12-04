import test from 'node:test';
import assert from 'node:assert/strict';
import { usdPerCnyRate, usdToCny, FX_URL } from '../src/platforms/exchange-rate.js';

test('USD conversion divides by USD-per-CNY and rounds decimal ties without floating point', async () => {
  const rate = await usdPerCnyRate(() => assert.fail('injected rate must avoid network'), undefined, '0.125');
  for (const [usd, cny] of [['17.12', '136.96'], ['0', '0.00'], ['0.000625', '0.01'],
    ['0.000624', '0.00'], ['124999999999.99875', '999999999999.99']]) {
    assert.equal(usdToCny(usd, rate), cny);
  }
  assert.throws(() => usdToCny('125000000000', rate), /storage limit/);
  for (const value of ['-1', 'NaN', '1e3', '', '0.0000000000001']) {
    assert.throws(() => usdToCny(value, rate), /invalid USD/);
  }
});

test('FX requests use the Cloudflare feed and reject missing, nonpositive or malformed rates', async () => {
  assert.equal(FX_URL, 'https://latest.currency-api.pages.dev/v1/currencies/cny.json');
  const rate = await usdPerCnyRate(async (url, options) => {
    assert.equal(url, FX_URL);
    assert.equal(options.redirect, 'error');
    return Response.json({ cny: { usd: 0.125 } });
  });
  assert.equal(usdToCny('17.12', rate), '136.96');
  for (const usd of [undefined, null, '', 0, -1, 'NaN', '1e-1', {}, '0.0000000000001']) {
    await assert.rejects(usdPerCnyRate(async () => Response.json({ cny: { usd } })), /invalid exchange rate/);
  }
});

test('FX errors and cancellation cannot become an unconverted fallback', async () => {
  for (const status of [403, 429, 503]) {
    await assert.rejects(usdPerCnyRate(async () => new Response('', { status })),
      { name: status === 503 ? 'Error' : 'CrawlerBlockedError' });
  }
  const controller = new AbortController();
  await assert.rejects(usdPerCnyRate(async () => {
    controller.abort();
    return Response.json({ cny: { usd: 0.125 } });
  }, controller.signal), { name: 'AbortError' });
  await assert.rejects(usdPerCnyRate(() => assert.fail('cancelled request'), controller.signal, '0.125'),
    { name: 'AbortError' });
});
