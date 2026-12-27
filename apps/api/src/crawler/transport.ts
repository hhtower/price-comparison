import type { CrawlerConfig } from '../config/env.js';
import type { Kysely } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';
import type { FetchPolicy } from '../jobs/jobs.repository.js';
import { createRunFetchFactory, type RunFetchFactoryOptions } from './fetch-client.js';
import { ProxyPool } from './proxy-pool.js';
import type { SettlementTasks } from './settlement-tasks.js';
import { createSharedHostRateLimiter, type HostRateLimitRedis } from './rate-limiter.js';

export function createCrawlerTransport(config: CrawlerConfig, redis: HostRateLimitRedis | undefined,
  options: Omit<RunFetchFactoryOptions, 'pool' | 'limiter'>): {
    pool: ProxyPool; fetchFactory: ReturnType<typeof createRunFetchFactory>;
    settlements?: SettlementTasks; fetchPolicy?: FetchPolicy;
    refillOnCompletion?: boolean;
    enqueueLists?: (db: Kysely<DatabaseSchema>, limit: number) => Promise<number>;
  } {
  const limiter = createSharedHostRateLimiter(config.hostMinIntervalMs, redis);
  const pool = new ProxyPool(config.proxies, {
    onEvent: event => options.logger?.warn?.('crawler.proxy_health', event),
  });
  return { pool, fetchFactory: createRunFetchFactory({ ...options, pool, limiter }) };
}
