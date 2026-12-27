import type { Kysely, Transaction } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';
import type { ClaimedJob } from '../jobs/jobs.repository.js';
import type { CrawlProduct, PlatformAdapter, SettlementResult } from '../platforms/index.js';
import type { Shop } from '../shops/shops.repository.js';
import type { CrawlRunMetrics } from './run-metrics.js';

type OfferPolicy = (item: CrawlProduct, results: ReadonlyMap<string, SettlementResult>) => {
  settlementRefreshAt: Date | null; preserveSettlement: boolean;
};

export interface SettlementTasks {
  prepare(db: Kysely<DatabaseSchema>, shopId: bigint, adapter: PlatformAdapter, now: () => number, ttlMs: number): Promise<OfferPolicy | undefined>;
  run(db: Kysely<DatabaseSchema>, job: ClaimedJob, shop: Shop, adapter: PlatformAdapter,
    fetchImpl: typeof fetch, signal: AbortSignal, metrics: CrawlRunMetrics, startedAt: number): Promise<string | null>;
  refresh(tx: Transaction<DatabaseSchema>, shop: Shop): Promise<void>;
  enqueue(db: Kysely<DatabaseSchema>): Promise<number>;
}

export const settlementTasks: SettlementTasks | undefined = undefined;
