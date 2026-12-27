import { HostRateLimiter, type HostRateLimitRedis } from './rate-limiter.js';

export const crawlerDefaults = { concurrency: 1, hostConcurrency: 1, allowCatalogEngine: true };

export function createHostRateLimiter(intervals: ReadonlyMap<string, number>, _redis?: HostRateLimitRedis) {
  return new HostRateLimiter(intervals);
}

export function readProxySettings(environment: NodeJS.ProcessEnv) {
  const proxies = (environment.CRAWLER_PROXIES ?? '').split(',').map(item => item.trim()).filter(Boolean);
  return { proxies, publicProxyUrl: proxies[0] };
}
