import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeShopUrl } from '../src/shops/shop-url.js';

test('all shops preserve path case and tenant keys and reject unsafe URLs', () => {
  for (const host of ['shop.example', 'www.shop.example']) {
    assert.equal(normalizeShopUrl(`http://${host}./Ab.c/?tenant=Two&utm_source=test#top`), `https://${host}/Ab.c?tenant=Two`);
    assert.equal(normalizeShopUrl(`https://${host}/`), `https://${host}/`);
  }
  for (const url of ['http://127.0.0.1/', 'https://[::1]/', 'https://localhost/', 'https://private.local./',
    'https://user:pass@store.example/', 'https://store.example:8080/', 'javascript:alert(1)']) {
    assert.equal(normalizeShopUrl(url), null, url);
  }
});
