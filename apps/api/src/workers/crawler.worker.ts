import 'reflect-metadata';
import '../config/env.js';
import { randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { AppModule } from '../app.module.js';
import { JobsRepository } from '../jobs/jobs.repository.js';
import type { ClaimedJob } from '../jobs/jobs.repository.js';
import { WorkerRuntime, type WorkerRuntimeOptions, type WorkerRuntimeService } from './worker-runtime.js';
import { MetricsService } from '../observability/metrics.js';
import { StructuredLogger } from '../observability/request-context.js';
import { platformForUrl, FX_URL, latestCnyPerUsd } from '../platforms/index.js';
import type { PlatformAdapter, SettlementResult } from '../platforms/index.js';
import { isEstimatedSettlement, purchaseEvidence } from '../platforms/settlement.js';
import { buildRatingManifest } from '../platforms/source-evidence.js';
import { ProductsRepository } from '../products/products.repository.js';
import { lockProductRowNames, softDeleteProductNames } from '../products/product-name-deletion.js';
import type { Kysely, Transaction } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';
import { jsonb } from '../database/types.js';
import { sql } from 'kysely';
import { DATABASE } from '../database/database.providers.js';
import { normalizeProductEvidence } from '../standardization/fingerprint.js';
import { jitteredIntervalMs } from '../crawler/jitter.js';
import { DEFAULT_CRAWLER_TARGET_INTERVAL_MS, readCrawlerConfig } from '../config/env.js';
import type { ProxyPool } from '../crawler/proxy-pool.js';
import { createCrawlerTransport } from '../crawler/transport.js';
import { startCrawlerMetricsPublisher } from '../crawler/metrics-store.js';
import { CRAWLER_METRICS_REDIS, type CrawlerRedisClient } from '../crawler/crawler-redis.module.js';
import { FetchSchedulerWorker } from './fetch-scheduler.worker.js';
import { ShopsRepository, type Shop } from '../shops/shops.repository.js';
import { decryptCrawlKey } from '../shops/crawl-key.js';
import { createQualityFetch } from '../quality/quality-network.js';
import { defaultQuotePolicy } from '../catalog/quote-policy.js';
import { needsSettlementRefresh } from '../crawler/settlement-cache.js';
import { CrawlRunMetrics } from '../crawler/run-metrics.js';
import type { CrawlerRequestEvent } from '../crawler/fetch-client.js';
import { crawlClaim, runSettlementRetry, settlementReport, settlementError as describeSettlementError, type SettlementPolicy } from '../crawler/settlement-retry.js';
import { enqueueDueSettlements, refreshQueuedSettlements } from '../crawler/settlement-scheduler.js';
import { DatabaseRedirectOrigins } from '../crawler/redirect-origins.js';
import { mergeShopObservation, needsShopObservation, summarizeProductSales, type ShopObservation } from '../shops/shop-rating.js';

type WorkerFactoryOptions = Omit<Partial<WorkerRuntimeOptions>, 'service' | 'kind'>;

function crawlerPlatformId(shop: Pick<Shop, 'url'>, adapter: PlatformAdapter): string {
  return adapter.platformIdsByHost?.get(new URL(shop.url).hostname.replace(/\.$/, '')) ?? adapter.id;
}

function usesPublicTransport(shop: Pick<Shop, 'url'>, adapter: PlatformAdapter): boolean {
  return !['liandong', '16688'].includes(adapter.id) || !adapter.hosts.includes(new URL(shop.url).hostname);
}

type StorefrontRoute = Pick<ReturnType<typeof readCrawlerConfig>, 'publicProxyUrl' | 'selfHostedProxyUrl'>;

function storefrontProxy(route: StorefrontRoute) {
  return route.selfHostedProxyUrl ?? route.publicProxyUrl;
}

export function crawlerProxyAdmission(pool: Pick<ProxyPool, 'hasReadyEndpoint'> & {
  taskLimit?(platformId: string, host: string): number | undefined;
}, config: StorefrontRoute) {
  return (shop: Pick<Shop, 'url' | 'protocol'>): boolean | number => {
    let adapter: PlatformAdapter;
    try { adapter = platformForUrl(shop.url, shop.protocol); }
    catch { return true; } // Let the handler record invalid shop configuration without making requests.
    const platformId = crawlerPlatformId(shop, adapter);
    if (!usesPublicTransport(shop, adapter)) {
      if (!pool.hasReadyEndpoint(undefined, platformId)) return false;
      return pool.taskLimit?.(platformId, new URL(shop.url).host) ?? true;
    }
    const proxy = storefrontProxy(config);
    return proxy !== config.publicProxyUrl || pool.hasReadyEndpoint(proxy, platformId);
  };
}

export function createCrawlerWorker(service: WorkerRuntimeService, options: WorkerFactoryOptions = {}): WorkerRuntime {
  return new WorkerRuntime({
    service,
    kind: 'fetch_run',
    workerId: options.workerId ?? `crawler-${randomUUID()}`,
    handler: options.handler ?? failClosedHandler,
    ...options,
  });
}

export function failClosedHandler(): Promise<void> {
  return Promise.reject(new Error('worker handler is not configured'));
}

export interface CrawlerHandlerDeps extends StorefrontRoute {
  readonly settlementPolicy?: SettlementPolicy;
  readonly checkResponse?: (protocol: string, target: URL, response: Response) => Promise<void>;
  readonly publicFetchFactory?: typeof createQualityFetch;
  readonly shops?: Pick<ShopsRepository, 'markFetchSucceeded' | 'markFetchFailed'>;
  readonly targetIntervalMs?: number;
  readonly fetchFactory: (signal: AbortSignal, observe: (event: CrawlerRequestEvent) => void, platformId: string) => (url: any, options?: any) => Promise<Response>;
}

export function createCrawlerHandler(database: Kysely<DatabaseSchema>, products: ProductsRepository, deps: CrawlerHandlerDeps) {
  const shops = deps.shops ?? new ShopsRepository(database);
  return async (job: ClaimedJob, signal: AbortSignal = new AbortController().signal): Promise<void> => {
    signal.throwIfAborted();
    const startedAt = performance.now();
    const metrics = new CrawlRunMetrics(job.row.crawl_metrics,
      job.row.task_type === 'settlement' && job.row.source_fetch_run_id != null);
    const initialTotal = metrics.data.durations.total;
    const isSettlement = job.row.task_type === 'settlement';
    const shopId = BigInt(job.row.shop_id as string | bigint);
    let observedShop: Shop | undefined;
    let publicClient: Awaited<ReturnType<typeof createQualityFetch>> | undefined;
    let snapshotPersisted = false;
    let listFinished = false;
    let listStarted = performance.now();
    let transactionStarted: number | undefined;
    const transactionBefore = metrics.data.durations.transaction;
    try {
      const shop = await database.selectFrom('shops').selectAll().where('id', '=', shopId).executeTakeFirst();
      observedShop = shop;
      if (!shop || !shop.enabled || shop.deleted_at) throw new Error('shop is unavailable');
      const adapter = platformForUrl(shop.url, shop.protocol);
      let fetchImpl = deps.fetchFactory(signal, metrics.observe, crawlerPlatformId(shop, adapter));
      if (usesPublicTransport(shop, adapter)) {
        // Custom storefronts must resolve to public addresses on every connection.
        publicClient = await (deps.publicFetchFactory ?? createQualityFetch)(undefined, {
          fetchImpl: fetchImpl as typeof fetch, signal, serverProxyUrl: storefrontProxy(deps),
          reuseConnections: false, proxyDns: deps.selfHostedProxyUrl !== undefined,
        });
        const client = publicClient;
        fetchImpl = async (url, options = {}) => {
          const target = new URL(url);
          const sameOrigin = target.origin === new URL(shop.url).origin;
          if (!sameOrigin && !(['prism', 'acg-faka', 'catalog-json-v1'].includes(adapter.id) && String(url) === FX_URL)) throw new Error('crawler endpoint escaped shop origin');
          // The shared transport bounds the actual network/body operation after admission.
          const response = await client.fetch(url, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
          if (sameOrigin && deps.checkResponse) await deps.checkResponse(adapter.id, target, response);
          return response;
        };
      }
      if (isSettlement) {
        const failure = await runSettlementRetry(database, job, shop, adapter, fetchImpl as typeof fetch, signal, metrics, startedAt, deps.settlementPolicy);
        snapshotPersisted = true;
        if (failure) throw new Error(failure);
        return;
      }
      const previousProducts = await database.selectFrom('products as p')
        .leftJoin('offers as o', 'o.product_id', 'p.id')
        .distinctOn('p.external_id')
        .select(['p.external_id', 'p.name', 'p.spec', 'p.source_category', 'p.source_data',
          'o.price', 'o.is_stale', 'o.settlement_price', 'o.settlement_verified_at', 'o.settlement_payment_method', 'o.settlement_kind',
          'o.settlement_quantity', 'o.settlement_total_amount'])
        .where('p.shop_id', '=', shopId).where('p.deleted_at', 'is', null)
        .orderBy('p.external_id').orderBy('o.captured_at', 'desc').orderBy('o.id', 'desc').execute();
      const previousById = new Map(previousProducts.map(product => [product.external_id, product]));
      const { ttlMs, now } = defaultQuotePolicy();
      const outcomes = new Map<string, SettlementResult>();
      let shopObservation: ShopObservation | undefined;
      let partialList = false;
      let listError: Error | undefined;
      listStarted = performance.now();
      const crawlShop = adapter.id === 'catalog-json-v1'
        ? { ...shop, apiKey: decryptCrawlKey(shop.crawl_key_ciphertext, shop.url) } : shop;
      let blocked = new Set<string>();
      const completeList = await adapter.crawl(undefined, crawlShop, fetchImpl, {
        signal,
        ...(needsShopObservation(shop.shop_rating, shop, now(), ttlMs)
          ? { onShopObservation: (observation: ShopObservation) => { shopObservation = observation; } } : {}),
        onPartialList: error => { partialList = true; listError = error; },
        ...(['prism', 'acg-faka', 'catalog-json-v1'].includes(adapter.id) ? { cnyPerUsd: await latestCnyPerUsd(database) } : {}),
        settlementProductIds: new Set(),
        excludedListingIds: async listings => {
          blocked = await products.blockedListings(listings);
          return blocked;
        },
        onSettlementResult: result => { outcomes.set(result.externalId, result); },
        onListStats: stats => { metrics.data.list = stats; },
      });
      const manifest = partialList ? null : buildRatingManifest(shop, adapter.id, completeList, Date.now());
      const crawled = completeList.filter(item => outcomes.get(String(item.externalId))?.reason !== 'product_unavailable');
      metrics.data.durations.list += Math.round(performance.now() - listStarted);
      listFinished = true;
      signal.throwIfAborted();
      const report = settlementReport(outcomes.values(), listError ? 'partial' : 'succeeded');
      const settlementError = describeSettlementError(report);
      const inputs = crawled.map(item => ({ shopId, externalId: String(item.externalId), name: String(item.name), sourceName: item.sourceName ?? item.name,
        description: item.description ?? '', spec: String(item.spec ?? ''), sourceCategory: String(item.sourceCategory ?? ''),
        sourceData: { ...purchaseEvidence(adapter, item), ...(item.ratingText ? { ratingText: item.ratingText } : {}) },
        normalizedKey: String(item.name).trim().toLowerCase(), url: String(item.url), imageUrl: item.imageUrl ?? undefined, price: String(item.price), stockAvailable: item.inStock }));
      transactionStarted = performance.now();
      await database.transaction().execute(async (transaction) => {
        await assertCurrentCrawl(transaction, job, shop);
        const shopProducts = await transaction.selectFrom('products').select(['id', 'external_id']).where('shop_id', '=', shopId).execute();
        await lockProductRowNames(transaction, shopProducts.map(row => row.id), inputs.map(row => row.name));
        await softDeleteProductNames(transaction, shopProducts.filter(row => blocked.has(row.external_id)).map(row => row.id), 'order_blocked');
        const changes = await products.upsertFetchedProducts(transaction, inputs);
        // Rating evidence is stored separately from goods normalization, under the same locks and transaction fence.
        const captured = crawled.filter(item => item.ratingText);
        for (let start = 0; start < captured.length; start += 500) {
          const values = captured.slice(start, start + 500).map(item => sql`(
            ${changes.productIds.get(`${shopId}:${item.externalId}`)!}::bigint,
            ${JSON.stringify(item.ratingText)}::jsonb
          )`);
          await sql`update products as p set source_data = jsonb_set(p.source_data, '{ratingText}', v.evidence)
            from (values ${sql.join(values)}) as v(id, evidence)
            where p.id = v.id and p.source_data -> 'ratingText' is distinct from v.evidence`.execute(transaction);
        }
        const offersInput = crawled.map(item => ({
          idempotencyKey: `${shopId}:${item.externalId}`,
          productId: changes.productIds.get(`${shopId}:${item.externalId}`)!,
          price: String(item.price).replace(/,/g, ''),
          capturedAt: new Date(),
          stockAvailable: item.inStock,
          stockQuantity: item.stockQuantity != null && Number.isSafeInteger(item.stockQuantity) && item.stockQuantity >= 0 ? item.stockQuantity : null,
          soldCount: item.soldCount != null && Number.isSafeInteger(item.soldCount) && item.soldCount >= 0 ? item.soldCount : null,
          settlementPrice: item.settlement?.price ?? null,
          settlementVerifiedAt: item.settlement?.verifiedAt ?? null,
          settlementPaymentMethod: item.settlement?.paymentMethod ?? null,
          settlementKind: item.settlement?.kind ?? 'verified',
          settlementQuantity: item.settlement?.quantity ?? null,
          settlementTotalAmount: item.settlement?.totalAmount ?? null,
          settlementRefreshAt: adapter.canVerifySettlement === false ? null
            : item.settlement && !isEstimatedSettlement(item.settlement) ? new Date(Date.parse(item.settlement.verifiedAt) + ttlMs)
              : ['deferred', 'recently_verified', 'not_selected'].includes(outcomes.get(String(item.externalId))?.reason ?? '')
              ? needsSettlementRefresh(item, previousById.get(String(item.externalId)), now(), ttlMs,
                adapter.purchaseQuantity?.(item) ?? 1) ? new Date()
                : new Date(previousById.get(String(item.externalId))!.settlement_verified_at!.getTime() + ttlMs)
              : null,
          preserveSettlement: !item.sourceCurrency && adapter.canVerifySettlement !== false
            && previousById.get(String(item.externalId))?.settlement_quantity
              === (adapter.purchaseQuantity ? adapter.purchaseQuantity(item) : 1)
            && (isEstimatedSettlement(item.settlement) || outcomes.get(String(item.externalId))?.status === 'failed'
              || ['recently_verified', 'not_selected', 'deferred'].includes(outcomes.get(String(item.externalId))?.reason ?? '')),
        }));
        await insertOffersInTransaction(transaction, shopId, offersInput, partialList);
        // Only a successful complete snapshot can retire missing listings; stock does not affect presence.
        if (!partialList) {
          const presentProductIds = [...changes.productIds.values()].map(String);
          const missing = await transaction.selectFrom('products').select('id')
            .where('shop_id', '=', shopId).where('deleted_at', 'is', null)
            .where(sql<boolean>`products.id <> all(${presentProductIds}::bigint[])`).execute();
          await softDeleteProductNames(transaction, missing.map(row => row.id), 'crawler_missing');
        }
        const eventProductIds = [...new Set([...changes.changedProducts, ...changes.restoredProducts])];
        const changedIds = new Set(changes.changedProducts);
        const changed = eventProductIds.length ? await transaction.selectFrom('products')
          .select(['id', 'shop_id', 'content_version', 'content_fingerprint', 'source_name', 'source_description', 'name', 'spec', 'source_category', 'source_data'])
          .where('id', 'in', eventProductIds).where('deleted_at', 'is', null).execute() : [];
        for (let start = 0; start < changed.length; start += 500) {
          const events = await transaction.insertInto('product_change_events').values(changed.slice(start, start + 500).map(product => ({
            source_fetch_run_id: job.id,
            product_id: product.id,
            shop_id: product.shop_id,
            content_version: product.content_version,
            fingerprint: product.content_fingerprint,
            event_type: !changedIds.has(product.id) ? 'restored' : product.content_version === 1n ? 'created' : 'evidence_changed',
            payload: JSON.stringify({ sourceName: product.source_name, description: product.source_description,
              ...normalizeProductEvidence({ name: product.name, spec: product.spec, sourceCategory: product.source_category, sourceData: product.source_data }) }) as never,
          }))).returning(['id', 'product_id', 'fingerprint']).execute();
          await transaction.insertInto('standardization_outbox').values(events.map(event => ({ product_id: event.product_id, event_id: event.id, fingerprint: event.fingerprint, status: 'queued' }))).onConflict(c => c.doNothing()).execute();
        }
        await refreshQueuedSettlements(transaction, shop, undefined, undefined, deps.settlementPolicy);
        if (listError) {
          await shops.markFetchFailed(shopId, listError.message, undefined, undefined, transaction);
          metrics.data.listFailed++;
        } else {
          await transaction.updateTable('shops').set({
            rating_manifest: jsonb(manifest),
            shop_rating: jsonb(mergeShopObservation(shop.shop_rating, shop, shopObservation ?? null, Date.now(),
              partialList ? undefined : summarizeProductSales(adapter.id, completeList))),
          }).where('id', '=', shopId).execute();
          await shops.markFetchSucceeded(shopId, jitteredIntervalMs(deps.targetIntervalMs ?? DEFAULT_CRAWLER_TARGET_INTERVAL_MS), transaction);
          metrics.data.listSucceeded++;
        }
        signal.throwIfAborted();
        metrics.data.durations.transaction = transactionBefore + Math.round(performance.now() - transactionStarted!);
        metrics.data.durations.total = initialTotal + Math.round(performance.now() - startedAt);
        const completed = await transaction.updateTable('fetch_runs').set({
          item_count: BigInt(crawled.length), settlement_report: jsonb(report), error: listError?.message ?? settlementError, crawl_metrics: jsonb(metrics.data),
          ...(listError ? {} : { status: 'succeeded' as const, finished_at: sql<Date>`now()`, claimed_by: null, claim_token: null, lease_until: null }),
        })
          .where(crawlClaim(job)).executeTakeFirst();
        if (completed.numUpdatedRows !== 1n) throw new Error('crawler lease expired before commit');
        signal.throwIfAborted();
      });
      snapshotPersisted = true;
      if (listError) throw listError;
    } catch (error) {
      if (!snapshotPersisted) {
        if (!isSettlement) {
          metrics.data.listSucceeded = Number((job.row.crawl_metrics as any)?.listSucceeded ?? 0);
          metrics.data.listFailed = Number((job.row.crawl_metrics as any)?.listFailed ?? 0) + 1;
          if (!listFinished) metrics.data.durations.list += Math.round(performance.now() - listStarted);
        }
        if (/lease|claim.*expired/i.test(error instanceof Error ? error.message : String(error))) metrics.data.leaseFailures++;
        if (transactionStarted !== undefined) metrics.data.durations.transaction = transactionBefore + Math.round(performance.now() - transactionStarted);
        metrics.data.durations.total = initialTotal + Math.round(performance.now() - startedAt);
        // Diagnostics may be saved after expiry, but never after a replacement owns the row.
        await database.updateTable('fetch_runs').set({ crawl_metrics: jsonb(metrics.data) }).where(crawlClaim(job, false)).execute().catch(() => {});
      }
      const shop = observedShop;
      if (shop && !isSettlement && !signal.aborted && !snapshotPersisted) {
        await database.transaction().execute(async transaction => {
          // An obsolete run must never hide quotes from a replacement or a changed source.
          try { await assertCurrentCrawl(transaction, job, shop); } catch { return; }
          signal.throwIfAborted();
          await shops.markFetchFailed(shopId, error instanceof Error ? error.message : String(error), undefined, undefined, transaction);
          // Publish the outcome before WorkerRuntime decides whether this run is retried.
          // The final lease predicate also rolls back health/cache writes after a lock wait.
          const recorded = await transaction.updateTable('fetch_runs').set({ error: error instanceof Error ? error.message : String(error) })
            .where(crawlClaim(job)).executeTakeFirst();
          if (recorded.numUpdatedRows !== 1n) throw new Error('crawler lease expired before failure commit');
          signal.throwIfAborted();
        }).catch(() => {});
      }
      throw error;
    } finally {
      await publicClient?.close();
    }
  };
}

async function assertCurrentCrawl(transaction: Transaction<DatabaseSchema>, job: ClaimedJob, shop: Shop): Promise<void> {
  const currentShop = await transaction.selectFrom('shops').select(['id', 'url', 'platform', 'protocol', 'crawl_key_ciphertext']).where('id', '=', shop.id)
    .where('enabled', '=', true).where('deleted_at', 'is', null).forNoKeyUpdate().executeTakeFirst();
  if (!currentShop) throw new Error('shop is unavailable');
  if (currentShop.url !== shop.url || currentShop.platform !== shop.platform || currentShop.protocol !== shop.protocol
    || currentShop.crawl_key_ciphertext !== shop.crawl_key_ciphertext) throw new Error('shop source changed during crawl');
  const owned = await transaction.selectFrom('fetch_runs').select('id').where('id', '=', job.id)
    .where('shop_id', '=', shop.id).where('status', '=', 'running').where('claimed_by', '=', job.claimed_by).where('attempts', '=', job.attempts)
    .where('claim_token', '=', String(job.row.claim_token)).where('lease_until', '>', sql<Date>`clock_timestamp()`)
    .executeTakeFirst();
  if (!owned) throw new Error('crawler claim or lease expired');
  const newer = await transaction.selectFrom('fetch_runs').select('id').where('shop_id', '=', shop.id)
    .where('task_type', '=', 'list')
    .where('id', '>', job.id).where(eb => eb.or([eb('status', '=', 'succeeded'), eb('error', 'is not', null)])).executeTakeFirst();
  if (newer) throw new Error('crawler snapshot superseded by a newer run');
}

async function insertOffersInTransaction(transaction: Kysely<DatabaseSchema>, shopId: bigint, input: readonly {
  idempotencyKey: string; productId: bigint; price: string; capturedAt: Date; stockAvailable: boolean;
  stockQuantity: number | null;
  soldCount: number | null;
  settlementPrice: string | null; settlementVerifiedAt: string | null; settlementPaymentMethod: string | null;
  settlementKind: 'verified' | 'estimated';
  settlementQuantity: number | null; settlementTotalAmount: string | null;
  settlementRefreshAt: Date | null;
  preserveSettlement: boolean;
}[], partialList: boolean): Promise<void> {
  const keys = input.map((offer) => offer.idempotencyKey);
  const preservedIds = input.filter(offer => offer.preserveSettlement).map(offer => String(offer.productId));
  const estimatedIds = input.filter(offer => offer.settlementKind === 'estimated').map(offer => String(offer.productId));
  const preserve = sql<boolean>`offers.product_id = any(${preservedIds}::bigint[]) and offers.price = excluded.price
    and offers.stock_available and excluded.stock_available and not offers.is_stale
    and (excluded.settlement_price is null or (offers.product_id = any(${estimatedIds}::bigint[])
      and offers.settlement_price is not null and offers.settlement_kind = 'verified'))`;
  if (input.length) await transaction.insertInto('offers').values(input.map((offer, index) => ({
    idempotency_key: keys[index]!, product_id: offer.productId, price: offer.price,
    currency: 'CNY', captured_at: offer.capturedAt, is_stale: false,
    stock_available: offer.stockAvailable === true,
    stock_quantity: offer.stockQuantity,
    sold_count: offer.soldCount,
    settlement_price: offer.settlementPrice,
    settlement_verified_at: offer.settlementVerifiedAt,
    settlement_payment_method: offer.settlementPaymentMethod,
    settlement_kind: offer.settlementKind,
    settlement_quantity: offer.settlementQuantity,
    settlement_total_amount: offer.settlementTotalAmount,
    settlement_refresh_at: offer.settlementRefreshAt,
  }))).onConflict((conflict) => conflict.column('idempotency_key').doUpdateSet(({ ref }) => ({
    price: ref('excluded.price'), captured_at: ref('excluded.captured_at'), is_stale: false,
    stock_available: ref('excluded.stock_available'),
    stock_quantity: ref('excluded.stock_quantity'),
    sold_count: ref('excluded.sold_count'),
    settlement_price: sql`case when ${preserve} then offers.settlement_price else excluded.settlement_price end`,
    settlement_verified_at: sql`case when ${preserve} then offers.settlement_verified_at else excluded.settlement_verified_at end`,
    settlement_payment_method: sql`case when ${preserve} then offers.settlement_payment_method else excluded.settlement_payment_method end`,
    settlement_kind: sql`case when ${preserve} then offers.settlement_kind else excluded.settlement_kind end`,
    settlement_quantity: sql`case when ${preserve} then offers.settlement_quantity else excluded.settlement_quantity end`,
    settlement_total_amount: sql`case when ${preserve} then offers.settlement_total_amount else excluded.settlement_total_amount end`,
    settlement_refresh_at: ref('excluded.settlement_refresh_at'),
  }))).execute();
  if (partialList) return;
  await transaction.updateTable('offers').set({ is_stale: true })
    .where('product_id', 'in', transaction.selectFrom('products').select('id').where('shop_id', '=', shopId))
    .$if(keys.length > 0, query => query.where('idempotency_key', 'not in', keys))
    .where('is_stale', '=', false).execute();
}

export async function startCrawler(checkResponse?: CrawlerHandlerDeps['checkResponse']): Promise<void> {
  const context = await NestFactory.createApplicationContext(AppModule);
  const config = readCrawlerConfig();
  const metrics = context.get(MetricsService);
  const logger = context.get(StructuredLogger);
  const redis = context.get<CrawlerRedisClient | undefined>(CRAWLER_METRICS_REDIS, { strict: false });
  const transport = createCrawlerTransport(config, redis, { metrics, logger, publicProxyUrl: config.publicProxyUrl,
    redirectOrigins: new DatabaseRedirectOrigins(context.get(DATABASE)) });
  const { pool, fetchFactory, settlementPolicy, fetchPolicy, enqueueLists, enqueueSettlements } = transport;
  const jobs = context.get(JobsRepository);
  jobs.setFetchAdmission(crawlerProxyAdmission(pool, config), fetchPolicy);
  const worker = createCrawlerWorker(jobs, {
    refillOnCompletion: transport.refillOnCompletion,
    handler: createCrawlerHandler(context.get(DATABASE), context.get(ProductsRepository), {
      shops: context.get(ShopsRepository),
      targetIntervalMs: config.targetIntervalMs,
      checkResponse,
      settlementPolicy,
      fetchFactory,
      publicProxyUrl: config.publicProxyUrl,
      selfHostedProxyUrl: config.selfHostedProxyUrl,
    }),
    logger,
    metrics,
    concurrency: config.concurrency,
  });
  const scheduler = new FetchSchedulerWorker(context.get(ShopsRepository), `fetch-scheduler-${worker.workerId}`, logger,
    () => enqueueDueSettlements(context.get(DATABASE), undefined, undefined, undefined, settlementPolicy, enqueueSettlements),
    enqueueLists && (limit => enqueueLists(context.get(DATABASE), limit)));
  const publisher = startCrawlerMetricsPublisher({
    metrics,
    redis,
    workerId: worker.workerId,
    proxyPool: pool,
  });
  const controller = new AbortController();
  void scheduler.start(controller.signal).catch(error => logger.error('fetch_scheduler.crashed', error));
  logger.log?.('crawler.started', { proxies: config.proxies.length, concurrency: config.concurrency, hostConcurrency: config.hostConcurrency });
  const shutdown = async () => {
    controller.abort();
    publisher.stop();
    try { await worker.stop(); }
    finally {
      try { await pool.close(); }
      finally { await context.close(); }
    }
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  worker.start();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) void startCrawler();
