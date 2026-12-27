import type { CrawlerConfig } from '../config/env.js';
import type { Kysely } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';
import type { FetchAdmission, FetchPolicy } from '../jobs/jobs.repository.js';
import { createRunFetchFactory, type RunFetchFactoryOptions } from './fetch-client.js';
import { ProxyPool } from './proxy-pool.js';
import type { CrawlerHandlerDeps } from './collect.js';
import { createSharedHostRateLimiter, type HostRateLimitRedis } from './rate-limiter.js';

export type CrawlerEngine = (config: CrawlerConfig, redis: HostRateLimitRedis | undefined,
  options: Omit<RunFetchFactoryOptions, 'pool' | 'limiter'>) => CrawlerHandlerDeps & {
    pool: Pick<ProxyPool, 'snapshot' | 'close'>;
    admit: FetchAdmission;
    fetchPolicy?: FetchPolicy;
    refillOnCompletion?: boolean;
    enqueueLists?: (db: Kysely<DatabaseSchema>, limit: number) => Promise<number>;
    enqueueSupplements?: (db: Kysely<DatabaseSchema>) => Promise<number>;
  };

export function catalogEngine(config: CrawlerConfig, redis: HostRateLimitRedis | undefined,
  options: Omit<RunFetchFactoryOptions, 'pool' | 'limiter'>) {
  const limiter = createSharedHostRateLimiter(config.hostMinIntervalMs, redis);
  const pool = new ProxyPool(config.proxies, {
    onEvent: event => options.logger?.warn?.('crawler.proxy_health', event),
  });
  return { pool, admit: () => config.selfHostedProxyUrl !== undefined || pool.hasReadyEndpoint(config.publicProxyUrl),
    fetchFactory: createRunFetchFactory({ ...options, pool, limiter }) };
}
