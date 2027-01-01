import type { Insertable, Kysely, Transaction } from 'kysely';
import type { DatabaseSchema, OfferTable } from '../database/types.js';
import type { ClaimedJob } from '../jobs/jobs.repository.js';
import { FX_URL, latestCnyPerUsd, type CrawlOptions, type CrawlProduct, type PlatformAdapter, type SettlementResult } from '../platforms/index.js';
import type { ProductsRepository } from '../products/products.repository.js';
import { createQualityFetch } from '../quality/quality-network.js';
import { decryptCrawlKey } from '../shops/crawl-key.js';
import type { Shop, ShopsRepository } from '../shops/shops.repository.js';
import type { ShopObservation } from '../shops/shop-rating.js';
import type { CrawlerConfig } from '../config/env.js';
import type { CrawlRunMetrics } from './run-metrics.js';
import type { CrawlerRequestEvent } from './fetch-client.js';

export interface CrawlContext {
  database: Kysely<DatabaseSchema>;
  products: ProductsRepository;
  job: ClaimedJob;
  shop: Shop;
  adapter: PlatformAdapter;
  metrics: CrawlRunMetrics;
  startedAt: number;
  signal: AbortSignal;
}

export interface CrawlSnapshot {
  completeList: CrawlProduct[];
  listings?: CrawlProduct[];
  blocked: Set<string>;
  outcomes: Map<string, SettlementResult>;
  partialList?: boolean;
  partialRetryMs?: number;
  listError?: Error;
  shopObservation?: ShopObservation;
  offerPolicy?: (item: CrawlProduct, results: ReadonlyMap<string, SettlementResult>) => {
    settlementRefreshAt: Date | null; preserveSettlement: boolean;
  };
  unchangedOffers?: (transaction: Transaction<DatabaseSchema>,
    offers: readonly (Omit<Insertable<OfferTable>, 'product_id'> & { preserveSettlement?: boolean })[],
    productIds: ReadonlyMap<string, bigint>) => Promise<ReadonlySet<bigint>>;
  refresh?: (transaction: Transaction<DatabaseSchema>) => Promise<void>;
}

export interface CrawlerHandlerDeps extends Pick<CrawlerConfig, 'publicProxyUrl' | 'selfHostedProxyUrl'> {
  readonly publicFetchFactory?: typeof createQualityFetch;
  readonly shops?: Pick<ShopsRepository, 'markFetchSucceeded' | 'markFetchFailed' | 'markFetchPartial'>;
  readonly failureBackoff?: (error: unknown) => { baseMs: number; maxMs: number } | undefined;
  readonly targetIntervalMs?: number;
  readonly fetchFactory: (signal: AbortSignal, observe: (event: CrawlerRequestEvent) => void, platformId: string) => (url: any, options?: any) => Promise<Response>;
  readonly collect?: (context: CrawlContext) => Promise<CrawlSnapshot>;
  readonly acquireWrite?: (items: number, signal: AbortSignal, claimToken: string) => Promise<() => void>;
  readonly supplement?: (context: CrawlContext) => Promise<string | null>;
}

export async function withStorefront<Result>({ shop, adapter, signal }: CrawlContext, deps: CrawlerHandlerDeps,
  fetchImpl: typeof fetch, run: (request: typeof fetch) => Promise<Result>): Promise<Result> {
  const client = await (deps.publicFetchFactory ?? createQualityFetch)(undefined, {
    fetchImpl, signal, serverProxyUrl: deps.selfHostedProxyUrl ?? deps.publicProxyUrl,
    reuseConnections: false, proxyDns: deps.selfHostedProxyUrl !== undefined,
  });
  try {
    return await run(async (url, options = {}) => {
      const target = new URL(String(url));
      if (target.origin !== new URL(shop.url).origin && !(adapter.usesExchangeRate && String(url) === FX_URL)) {
        throw new Error('crawler endpoint escaped shop origin');
      }
      return client.fetch(url, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
    });
  } finally { await client.close(); }
}

export async function collectList({ database, products, shop, adapter, signal, metrics }: CrawlContext,
  fetchImpl: typeof fetch, options: CrawlOptions = {}): Promise<CrawlSnapshot> {
  const outcomes = new Map<string, SettlementResult>();
  const crawlShop = adapter.id === 'catalog-json-v1'
    ? { ...shop, apiKey: decryptCrawlKey(shop.crawl_key_ciphertext, shop.url) } : shop;
  let blocked = new Set<string>();
  const completeList = await adapter.crawl(undefined, crawlShop, fetchImpl, {
    ...options,
    signal,
    ...(adapter.usesExchangeRate ? { cnyPerUsd: await latestCnyPerUsd(database) } : {}),
    excludedListingIds: async listings => {
      blocked = await products.blockedListings(listings);
      return blocked;
    },
    onSettlementResult: result => { outcomes.set(result.externalId, result); },
    onListStats: stats => { metrics.data.list = stats; },
  });
  return { completeList, blocked, outcomes };
}

export function collectCatalog(context: CrawlContext, deps: CrawlerHandlerDeps) {
  const request = deps.fetchFactory(context.signal, context.metrics.observe, context.adapter.id);
  return withStorefront(context, deps, request, fetchImpl => collectList(context, fetchImpl));
}
