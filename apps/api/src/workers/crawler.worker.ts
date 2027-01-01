import 'reflect-metadata';
import { crawlerDefaults } from '#source-proxies';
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
import { refreshAdapter } from '../shops/refresh-source.js';
import { purchaseEvidence } from '../platforms/settlement.js';
import { prepareCrawlSnapshot, ProductsRepository } from '../products/products.repository.js';
import type { Kysely, Transaction } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';
import { jsonb } from '../database/types.js';
import { sql } from 'kysely';
import { DATABASE, PG_POOL } from '../database/database.providers.js';
import { normalizeProductEvidence } from '../standardization/fingerprint.js';
import { notifyProductChanges } from '../standardization/product-changes.js';
import { jitteredIntervalMs } from '../crawler/jitter.js';
import { DEFAULT_CRAWLER_TARGET_INTERVAL_MS, readCrawlerConfig } from '../config/env.js';
import { collectCatalog, type CrawlerHandlerDeps } from '../crawler/collect.js';
import { catalogEngine, type CrawlerEngine } from '../crawler/transport.js';
import { startCrawlerMetricsPublisher } from '../crawler/metrics-store.js';
import { CRAWLER_METRICS_REDIS, type CrawlerRedisClient } from '../crawler/crawler-redis.module.js';
import { FetchSchedulerWorker } from './fetch-scheduler.worker.js';
import { ShopsRepository, type Shop } from '../shops/shops.repository.js';
import { CrawlRunMetrics } from '../crawler/run-metrics.js';
import { cancelledFetch, crawlClaim, settlementReport, settlementError as describeSettlementError } from '../crawler/crawl-report.js';
import { DatabaseRedirectOrigins } from '../crawler/redirect-origins.js';
import { prepareShopEvidence } from '../shops/shop-rating.js';

type WorkerFactoryOptions = Omit<Partial<WorkerRuntimeOptions>, 'service' | 'kind'>;

export function createCrawlerWorker(service: WorkerRuntimeService, options: WorkerFactoryOptions = {}): WorkerRuntime {
  return new WorkerRuntime({
    service,
    kind: 'fetch_run',
    concurrency: crawlerDefaults.concurrency,
    workerId: options.workerId ?? `crawler-${randomUUID()}`,
    handler: options.handler ?? failClosedHandler,
    ...options,
  });
}

export function failClosedHandler(): Promise<void> {
  return Promise.reject(new Error('worker handler is not configured'));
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
    const cancel = async () => {
      const cancelled = await database.updateTable('fetch_runs').set(cancelledFetch).where(crawlClaim(job)).executeTakeFirst();
      if (cancelled.numUpdatedRows !== 1n) throw new Error('crawler lease expired before cancellation');
    };
    if (isSettlement && !deps.supplement) return cancel();
    const shopId = BigInt(job.row.shop_id as string | bigint);
    let observedShop: Shop | undefined;
    let snapshotPersisted = false;
    let listFinished = false;
    let listStarted = performance.now();
    let transactionStarted: number | undefined;
    let releaseWrite: (() => void) | undefined;
    const transactionBefore = metrics.data.durations.transaction;
    try {
      const shop = await database.selectFrom('shops').selectAll().where('id', '=', shopId).executeTakeFirst();
      observedShop = shop;
      if (!shop || !shop.enabled || shop.deleted_at) throw new Error('shop is unavailable');
      const adapter = refreshAdapter(shop);
      if (!adapter) return cancel();
      const context = { database, products, job, shop, adapter, metrics, startedAt, signal };
      if (isSettlement && deps.supplement) {
        const failure = await deps.supplement(context);
        snapshotPersisted = true;
        if (failure) throw new Error(failure);
        return;
      }
      listStarted = performance.now();
      const { completeList, listings: crawled = completeList, blocked, outcomes, partialList = false, partialRetryMs, listError, shopObservation, offerPolicy, unchangedOffers, refresh } =
        await (deps.collect ? deps.collect(context) : collectCatalog(context, deps));
      metrics.data.durations.list += Math.round(performance.now() - listStarted);
      listFinished = true;
      signal.throwIfAborted();
      const capturedAt = new Date();
      releaseWrite = await deps.acquireWrite?.(crawled.length, signal, String(job.row.claim_token));
      signal.throwIfAborted();
      const partial = partialList && partialRetryMs !== undefined;
      if (partial && !crawled.length) throw listError ?? new Error('incomplete snapshot without usable items');
      const partialReason = partial ? listError?.message ?? 'incomplete snapshot' : undefined;
      const report = settlementReport(outcomes.values(), partial || listError ? 'partial' : 'succeeded');
      const settlementError = describeSettlementError(report);
      const inputs = crawled.map(item => ({ shopId, externalId: String(item.externalId), name: String(item.name), sourceName: item.sourceName ?? item.name,
        description: item.description ?? '', spec: String(item.spec ?? ''), sourceCategory: String(item.sourceCategory ?? ''),
        sourceData: { ...purchaseEvidence(adapter, item), ...(item.ratingText ? { ratingText: item.ratingText } : {}) },
        normalizedKey: String(item.name).trim().toLowerCase(), url: String(item.url), imageUrl: item.imageUrl ?? undefined, price: String(item.price), stockAvailable: item.inStock }));
      const snapshot = prepareCrawlSnapshot(inputs);
      const evidence = partialList || listError ? null
        : prepareShopEvidence(shop, adapter.id, completeList, shopObservation ?? null, Date.now());
      const offers = crawled.map(item => {
        const policy = offerPolicy?.(item, outcomes);
        return {
          idempotency_key: `${shopId}:${item.externalId}`,
          price: String(item.price).replace(/,/g, ''), currency: 'CNY', captured_at: capturedAt,
          is_stale: false, stock_available: item.inStock === true,
          stock_quantity: item.stockQuantity != null && Number.isSafeInteger(item.stockQuantity) && item.stockQuantity >= 0 ? item.stockQuantity : null,
          sold_count: item.soldCount != null && Number.isSafeInteger(item.soldCount) && item.soldCount >= 0 ? item.soldCount : null,
          settlement_price: item.settlement?.price ?? null, settlement_verified_at: item.settlement?.verifiedAt ?? null,
          settlement_payment_method: item.settlement?.paymentMethod ?? null, settlement_kind: item.settlement?.kind ?? 'verified' as const,
          settlement_quantity: item.settlement?.quantity ?? null, settlement_total_amount: item.settlement?.totalAmount ?? null,
          settlement_refresh_at: policy?.settlementRefreshAt ?? null, preserveSettlement: policy?.preserveSettlement,
        };
      });
      await publishSnapshot(database, offers, signal, async (transaction, source) => {
        transactionStarted = performance.now();
        await assertCurrentCrawl(transaction, job, shop);
        const changes = await products.persistCrawlSnapshot(transaction, shopId, snapshot, blocked, partialList);
        const unchanged = await unchangedOffers?.(transaction, offers, changes.productIds);
        await insertOffersInTransaction(transaction, shopId, offers, changes.productIds, source, partialList, unchanged);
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
          }))).returning('product_id').execute();
          await notifyProductChanges(transaction, events.map(event => event.product_id));
        }
        await refresh?.(transaction);
        if (partial && partialReason !== undefined) {
          await shops.markFetchPartial(shopId, partialReason, partialRetryMs, transaction);
          metrics.data.listPartial = (metrics.data.listPartial ?? 0) + 1;
        } else if (listError) {
          await shops.markFetchFailed(shopId, listError.message, undefined, undefined, transaction);
          metrics.data.listFailed++;
        } else {
          if (evidence) await transaction.updateTable('shops').set(evidence).where('id', '=', shopId).execute();
          await shops.markFetchSucceeded(shopId, jitteredIntervalMs(deps.targetIntervalMs ?? DEFAULT_CRAWLER_TARGET_INTERVAL_MS), transaction);
          metrics.data.listSucceeded++;
        }
        signal.throwIfAborted();
        metrics.data.durations.transaction = transactionBefore + Math.round(performance.now() - transactionStarted!);
        metrics.data.durations.total = initialTotal + Math.round(performance.now() - startedAt);
        const completed = await transaction.updateTable('fetch_runs').set({
          item_count: BigInt(crawled.length), settlement_report: jsonb(report), error: partialReason ?? listError?.message ?? settlementError, crawl_metrics: jsonb(metrics.data),
          ...(listError && !partial ? {} : { status: 'succeeded' as const, finished_at: sql<Date>`now()`, claimed_by: null, claim_token: null, lease_until: null }),
        })
          .where(crawlClaim(job)).executeTakeFirst();
        if (completed.numUpdatedRows !== 1n) throw new Error('crawler lease expired before commit');
        signal.throwIfAborted();
      });
      snapshotPersisted = true;
      if (listError && !partial) throw listError;
    } catch (error) {
      if (!snapshotPersisted) {
        if (!isSettlement) {
          metrics.data.listSucceeded = Number((job.row.crawl_metrics as any)?.listSucceeded ?? 0);
          metrics.data.listPartial = Number((job.row.crawl_metrics as any)?.listPartial ?? 0);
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
          const delay = deps.failureBackoff?.(error);
          await shops.markFetchFailed(shopId, error instanceof Error ? error.message : String(error), delay?.baseMs, delay?.maxMs, transaction);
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
      releaseWrite?.();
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

const offerColumns = ['idempotency_key', 'price', 'currency', 'captured_at', 'is_stale', 'stock_available', 'stock_quantity',
  'sold_count', 'settlement_price', 'settlement_verified_at', 'settlement_payment_method', 'settlement_kind',
  'settlement_quantity', 'settlement_total_amount', 'settlement_refresh_at'] as const;
const columns = sql.join(offerColumns.map(name => sql.id(name)));

async function publishSnapshot(database: Kysely<DatabaseSchema>, batch: readonly object[], signal: AbortSignal,
  publish: (tx: Transaction<DatabaseSchema>, source: ReturnType<typeof sql>) => Promise<void>) {
  const rows = (items: readonly object[]) => sql`jsonb_populate_recordset(null::offers, ${JSON.stringify(items)}::jsonb)`;
  if (batch.length <= 500) {
    const source = rows(batch);
    return database.transaction().execute(tx => publish(tx, source));
  }
  await database.connection().execute(async connection => {
    await sql`create temporary table crawl_stage as select ${columns} from offers with no data`.execute(connection);
    try {
      for (let start = 0; start < batch.length; start += 500) {
        signal.throwIfAborted();
        await sql`insert into pg_temp.crawl_stage select ${columns} from ${rows(batch.slice(start, start + 500))}`.execute(connection);
      }
      signal.throwIfAborted();
      await connection.transaction().execute(async tx => {
        await publish(tx, sql`pg_temp.crawl_stage`);
        await sql`drop table pg_temp.crawl_stage`.execute(tx);
      });
    } catch (error) {
      await sql`drop table if exists pg_temp.crawl_stage`.execute(connection);
      throw error;
    }
  });
}

async function insertOffersInTransaction(transaction: Transaction<DatabaseSchema>, shopId: bigint,
  input: readonly { idempotency_key: string; preserveSettlement?: boolean }[], ids: ReadonlyMap<string, bigint>,
  source: ReturnType<typeof sql>, partialList: boolean, unchanged?: ReadonlySet<bigint>): Promise<void> {
  const observed = input.map(offer => offer.idempotency_key);
  const keys = unchanged?.size ? observed.filter(key => !unchanged.has(ids.get(key)!)) : observed;
  if (keys.length) {
    const preservedKeys = input.filter(offer => offer.preserveSettlement).map(offer => offer.idempotency_key);
    const preserve = sql<boolean>`excluded.idempotency_key = any(${preservedKeys}::text[]) and offers.price = excluded.price
      and offers.stock_available and excluded.stock_available and not offers.is_stale
      and (excluded.settlement_price is null or (excluded.settlement_kind = 'estimated'
        and offers.settlement_price is not null and offers.settlement_kind = 'verified'))`;
    const productIds = keys.map(key => String(ids.get(key)));
    const result = await transaction.insertInto('offers').columns(['product_id', ...offerColumns])
      .expression(sql`select mapping.id, ${columns} from ${source} as staged
        join unnest(${keys}::text[], ${productIds}::bigint[]) mapping(key,id) on mapping.key=staged.idempotency_key
        order by mapping.id`)
      .onConflict((conflict) => conflict.column('idempotency_key').doUpdateSet(({ ref }) => ({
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
    }))).executeTakeFirst();
    if (result.numInsertedOrUpdatedRows !== BigInt(keys.length)) throw new Error('incomplete crawl snapshot');
  }
  if (partialList) return;
  await transaction.updateTable('offers').set({ is_stale: true })
    .where('product_id', 'in', transaction.selectFrom('products').select('id').where('shop_id', '=', shopId))
    .$if(observed.length > 0, query => query.where(sql<boolean>`idempotency_key <> all(${observed}::text[])`))
    .where('is_stale', '=', false).execute();
}

export async function startCrawler(engine: CrawlerEngine | undefined): Promise<void> {
  if (!engine) throw new Error('default catalog engine is disabled');
  const context = await NestFactory.createApplicationContext(AppModule);
  const config = readCrawlerConfig();
  const metrics = context.get(MetricsService);
  const logger = context.get(StructuredLogger);
  const redis = context.get<CrawlerRedisClient | undefined>(CRAWLER_METRICS_REDIS, { strict: false });
  const transport = engine(config, redis, { metrics, logger, poolMax: context.get(PG_POOL).options.max, publicProxyUrl: config.publicProxyUrl,
    redirectOrigins: new DatabaseRedirectOrigins(context.get(DATABASE)) });
  const { pool, admit, fetchPolicy, enqueueLists, enqueueSupplements } = transport;
  const jobs = context.get(JobsRepository);
  jobs.setFetchAdmission(admit, fetchPolicy);
  const worker = createCrawlerWorker(jobs, {
    refillOnCompletion: transport.refillOnCompletion,
    handler: createCrawlerHandler(context.get(DATABASE), context.get(ProductsRepository), {
      ...transport, shops: context.get(ShopsRepository), targetIntervalMs: config.targetIntervalMs,
      publicProxyUrl: config.publicProxyUrl, selfHostedProxyUrl: config.selfHostedProxyUrl,
    }),
    logger,
    metrics,
    concurrency: config.concurrency + (transport.writeCapacity ?? 0),
  });
  const scheduler = new FetchSchedulerWorker(context.get(ShopsRepository), `fetch-scheduler-${worker.workerId}`, logger,
    enqueueSupplements && (() => enqueueSupplements(context.get(DATABASE))),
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

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) void startCrawler(catalogEngine);
