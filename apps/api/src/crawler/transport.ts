import type { CrawlerConfig } from '../config/env.js';
import { createRunFetchFactory, type RunFetchFactoryOptions } from './fetch-client.js';
import { ProxyPool } from './proxy-pool.js';
import { createSharedHostRateLimiter, type HostRateLimitRedis } from './rate-limiter.js';

export function createCrawlerTransport(config: CrawlerConfig, redis: HostRateLimitRedis | undefined,
  options: Omit<RunFetchFactoryOptions, 'pool' | 'limiter'>) {
  const limiter = createSharedHostRateLimiter(config.hostMinIntervalMs, redis);
  const pool = new ProxyPool(config.proxies, {
    onEvent: event => options.logger?.warn?.('crawler.proxy_health', event),
  });
  return { pool, fetchFactory: createRunFetchFactory({ ...options, pool, limiter }) };
}
