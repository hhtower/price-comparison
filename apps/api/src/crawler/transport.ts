import type { CrawlerConfig } from '../config/env.js';
import { crawlerDefaults } from '#source-proxies';
import type { Kysely } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';
import type { FetchAdmission, FetchPolicy } from '../jobs/jobs.repository.js';
import { createRunFetchFactory, type RunFetchFactoryOptions } from './fetch-client.js';
import { FixedProxy, type ProxyPool } from './proxy-pool.js';
import type { CrawlerHandlerDeps } from './collect.js';
import { HostRateLimiter, type HostRateLimitRedis } from './rate-limiter.js';

export type CrawlerEngine = (config: CrawlerConfig, redis: HostRateLimitRedis | undefined,
  options: Omit<RunFetchFactoryOptions, 'pool' | 'limiter'> & { poolMax?: number }) => CrawlerHandlerDeps & {
    pool: Pick<ProxyPool, 'snapshot' | 'close'>;
    admit: FetchAdmission;
    fetchPolicy?: FetchPolicy;
    refillOnCompletion?: boolean;
    writeCapacity?: number;
    enqueueLists?: (db: Kysely<DatabaseSchema>, limit: number) => Promise<number>;
    enqueueSupplements?: (db: Kysely<DatabaseSchema>) => Promise<number>;
  };

export const catalogEngine = crawlerDefaults.allowCatalogEngine ? createCatalogEngine : undefined;

function createCatalogEngine(config: CrawlerConfig, _redis: HostRateLimitRedis | undefined,
  options: Omit<RunFetchFactoryOptions, 'pool' | 'limiter'>) {
  const limiter = new HostRateLimiter(config.hostMinIntervalMs);
  const pool = new FixedProxy(config.publicProxyUrl);
  return { pool, admit: () => config.selfHostedProxyUrl !== undefined || pool.ready(),
    fetchFactory: createRunFetchFactory({ ...options, pool, limiter }) };
}
