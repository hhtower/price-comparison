import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCrawlerConfig } from '../src/config/env.js';

test('readCrawlerConfig returns defaults when env is empty', () => {
  const config = readCrawlerConfig({});
  assert.deepEqual(config.proxies, []);
  assert.equal(config.targetIntervalMs, 3_600_000);
  assert.equal(config.concurrency, 2);
  assert.equal(config.hostConcurrency, 2);
  assert.equal(config.hostMinIntervalMs.size, 0);
});

test('readCrawlerConfig validates independent host concurrency', () => {
  assert.equal(readCrawlerConfig({ CRAWLER_HOST_CONCURRENCY: '3' }).hostConcurrency, 3);
  assert.equal(readCrawlerConfig({ CRAWLER_HOST_CONCURRENCY: ' ' }).hostConcurrency, 2);
  for (const value of ['0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992']) {
    assert.throws(() => readCrawlerConfig({ CRAWLER_HOST_CONCURRENCY: value }), /CRAWLER_HOST_CONCURRENCY/);
  }
});

test('readCrawlerConfig preserves an explicit refresh target period', () => {
  assert.equal(readCrawlerConfig({ CRAWLER_TARGET_INTERVAL_MS: '1200000' }).targetIntervalMs, 1_200_000);
  for (const value of ['0', '-1', '1000.5', 'NaN', 'Infinity', 'invalid', '9007199254740992']) {
    assert.throws(() => readCrawlerConfig({ CRAWLER_TARGET_INTERVAL_MS: value }), /CRAWLER_TARGET_INTERVAL_MS.*positive integer/);
  }
});

test('retired settlement cadence does not block startup or change list scheduling', () => {
  assert.deepEqual(readCrawlerConfig({ CRAWLER_SETTLEMENT_INTERVAL_MS: '0' }), readCrawlerConfig({}));
});

test('readCrawlerConfig parses mixed proxy protocols', () => {
  const config = readCrawlerConfig({ CRAWLER_PROXIES: 'http://u:p@1.2.3.4:8080, socks5://5.6.7.8:1080,https://proxy.example.com' });
  assert.deepEqual(config.proxies, ['http://u:p@1.2.3.4:8080', 'socks5://5.6.7.8:1080', 'https://proxy.example.com']);
});

test('readCrawlerConfig rejects invalid proxy entries', () => {
  assert.throws(() => readCrawlerConfig({ CRAWLER_PROXIES: 'not a url' }), /invalid URL/);
  assert.throws(() => readCrawlerConfig({ CRAWLER_PROXIES: 'ftp://1.2.3.4:21' }), /unsupported protocol/);
  assert.throws(() => readCrawlerConfig({ CRAWLER_SELFHOSTED_PROXY_URL: 'not a url' }), /CRAWLER_SELFHOSTED_PROXY_URL.*invalid URL/);
  assert.throws(() => readCrawlerConfig({ CRAWLER_SELFHOSTED_PROXY_URL: 'ftp://1.2.3.4:21' }), /CRAWLER_SELFHOSTED_PROXY_URL.*unsupported protocol/);
});

test('readCrawlerConfig parses the self-hosted proxy override', () => {
  assert.equal(readCrawlerConfig({}).selfHostedProxyUrl, undefined);
  assert.equal(readCrawlerConfig({ CRAWLER_SELFHOSTED_PROXY_URL: '  ' }).selfHostedProxyUrl, undefined);
  assert.equal(readCrawlerConfig({ CRAWLER_SELFHOSTED_PROXY_URL: 'http://172.17.0.1:12795' }).selfHostedProxyUrl, 'http://172.17.0.1:12795');
});

test('readCrawlerConfig overrides host intervals and rejects malformed entries', () => {
  const config = readCrawlerConfig({ CRAWLER_HOST_MIN_INTERVAL_MS: 'shop.example:2000, example.com:100' });
  assert.equal(config.hostMinIntervalMs.get('shop.example'), 2000);
  assert.equal(config.hostMinIntervalMs.get('example.com'), 100);
  assert.throws(() => readCrawlerConfig({ CRAWLER_HOST_MIN_INTERVAL_MS: 'shop.example' }), /invalid entry/);
  assert.throws(() => readCrawlerConfig({ CRAWLER_HOST_MIN_INTERVAL_MS: 'shop.example:abc' }), /invalid entry/);
  for (const value of ['0', '9007199254740992']) {
    assert.throws(() => readCrawlerConfig({ CRAWLER_HOST_MIN_INTERVAL_MS: `shop.example:${value}` }), /CRAWLER_HOST_MIN_INTERVAL_MS/);
  }
});
