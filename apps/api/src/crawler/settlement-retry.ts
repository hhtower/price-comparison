import { sql, type Kysely } from 'kysely';
import { jsonb, type DatabaseSchema } from '../database/types.js';
import type { ClaimedJob } from '../jobs/jobs.repository.js';
import { latestCnyPerUsd } from '../platforms/index.js';
import type { CrawlOptions, CrawlProduct, PlatformAdapter, SettlementResult } from '../platforms/index.js';
import { isEstimatedSettlement, SettlementDeferredError, SettlementUnavailableError } from '../platforms/settlement.js';
import type { Shop } from '../shops/shops.repository.js';
import { bumpCatalogVersion } from '../catalog/catalog-version.repository.js';
import type { CrawlRunMetrics } from './run-metrics.js';
import { defaultQuotePolicy } from '../catalog/quote-policy.js';
import { lockProductRowNames, softDeleteProductNames } from '../products/product-name-deletion.js';

const SETTLEMENT_FETCH_LIMIT = 32;
const SETTLEMENT_SLICE_MS = 30_000;
const SETTLEMENT_ITEM_FETCH_LIMIT = 16;
const SETTLEMENT_ITEM_MS = 120_000;

export type SettlementPolicy = (shop: Shop, adapter: PlatformAdapter, limits: { requests: number; sliceMs: number }) =>
  { batchSize: number; forEachSettlement?: CrawlOptions['forEachSettlement'] } | undefined;

export function settlementPlan(shop: Shop, adapter: PlatformAdapter, policy?: SettlementPolicy) {
  const maxProducts = ['liandong', '16688'].includes(adapter.id) ? 100 : 10;
  const plan = policy?.(shop, adapter, { requests: SETTLEMENT_FETCH_LIMIT, sliceMs: SETTLEMENT_SLICE_MS });
  const batchSize = plan?.batchSize ?? maxProducts;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > maxProducts) throw new Error('invalid settlement batch size');
  return { batchSize, maxProducts, forEachSettlement: plan?.forEachSettlement };
}

export function settlementPayload(shop: Shop, rows: readonly {
  id: bigint; content_version: bigint; content_fingerprint: string;
  price: string; captured_at: Date; settlement_verified_at: Date | null; due_at?: Date;
}[]): RetryPayload {
  return {
    source: { url: shop.url, platform: shop.platform, protocol: shop.protocol },
    products: rows.map(row => ({ productId: String(row.id), contentVersion: String(row.content_version), fingerprint: row.content_fingerprint,
      price: row.price, capturedAt: row.captured_at.toISOString(), verifiedAt: row.settlement_verified_at?.toISOString() ?? null,
      ...(row.due_at ? { dueAt: row.due_at.toISOString() } : {}) })),
  };
}

type RetryProduct = {
  productId: string; contentVersion: string; fingerprint: string;
  price: string; capturedAt: string; verifiedAt: string | null;
  dueAt?: string;
}
type RetryPayload = {
  source: { url: string; platform: string; protocol: string | null };
  products: RetryProduct[];
}

/** Final fenced write acquires the task lock only after product work; heartbeats stay free. */
export function crawlClaim(job: ClaimedJob, live = true) {
  return sql<boolean>`id = ${job.id} and status = 'running' and claimed_by = ${job.claimed_by}
    and attempts = ${job.attempts} and claim_token = ${String(job.row.claim_token)}
    ${live ? sql`and lease_until > clock_timestamp()` : sql``}`;
}

export function settlementReport(outcomes: Iterable<SettlementResult>, listStatus = 'succeeded') {
  const report = {
    listStatus, verified: 0, estimated: 0, failed: 0, skipped: 0, retryable: 0,
    reasons: {} as Record<string, number>, issues: [] as Array<{ externalId: string; reason: string }>,
    terminalReasons: {} as Record<string, number>,
    terminalEstimated: 0,
  };
  for (const outcome of outcomes) {
    const estimated = outcome.status === 'estimated' || outcome.estimated === true;
    if (estimated) report.estimated++;
    if (outcome.status !== 'estimated' && !(outcome.status === 'verified' && estimated)) report[outcome.status]++;
    if (outcome.retryable) report.retryable++;
    if (outcome.reason) {
      report.reasons[outcome.reason] = (report.reasons[outcome.reason] ?? 0) + 1;
      if (report.issues.length < 20 && !['not_selected', 'out_of_stock', 'recently_verified'].includes(outcome.reason)) {
        report.issues.push({ externalId: outcome.externalId, reason: outcome.reason });
      }
    }
  }
  return report;
}

export function settlementError(report: ReturnType<typeof settlementReport>): string | null {
  return report.failed ? `settlement ${report.retryable ? 'network ' : ''}failure: ${report.failed} failed; ${JSON.stringify(report.reasons)}` : null;
}

function sourceMatches(shop: Shop, payload: RetryPayload): boolean {
  return shop.url === payload.source.url && shop.platform === payload.source.platform && shop.protocol === payload.source.protocol;
}

async function retryCandidates(db: Kysely<DatabaseSchema>, shop: Shop, payload: RetryPayload, requirePublished = true) {
  if (!payload.products.length || !sourceMatches(shop, payload)) return [];
  const rows = await db.selectFrom('products as p').innerJoin('offers as o', 'o.product_id', 'p.id')
    .select(['p.id', 'p.external_id', 'p.content_version', 'p.content_fingerprint', 'p.name', 'p.spec', 'p.source_category', 'p.source_data', 'p.url',
      'o.id as offer_id', 'o.price', 'o.captured_at', 'o.settlement_verified_at',
      'o.settlement_price', 'o.settlement_payment_method', 'o.settlement_kind', 'o.settlement_quantity'])
    .where('p.shop_id', '=', shop.id).where('p.id', 'in', payload.products.map(item => BigInt(item.productId)))
    .where('p.deleted_at', 'is', null).where('o.is_stale', '=', false).where('o.stock_available', '=', true)
    .where('o.captured_at', '>', new Date(Date.now() - defaultQuotePolicy().ttlMs))
    .$if(requirePublished, query => query.where(sql<boolean>`exists (select 1 from standard_product_members m join standard_products sp on sp.id = m.standard_product_id
      where m.product_id = p.id and m.publication_state = 'published' and sp.verification_state = 'verified'
        and not sp.hidden and sp.merged_into_id is null)`))
    .distinctOn('p.id').orderBy('p.id').orderBy('o.captured_at', 'desc').orderBy('o.id', 'desc').execute();
  // 请求预算按载荷优先级消费，数据库去重和加锁仍按商品 ID 排序。
  const baselines = new Map(payload.products.map((row, index) => [row.productId, { ...row, index }]));
  return rows.filter(row => {
    const baseline = baselines.get(String(row.id))!;
    return String(row.content_version) === baseline.contentVersion && row.content_fingerprint === baseline.fingerprint
      && row.price === baseline.price && row.captured_at.toISOString() === baseline.capturedAt
      && (row.settlement_verified_at?.toISOString() ?? null) === baseline.verifiedAt;
  }).sort((a, b) => baselines.get(String(a.id))!.index - baselines.get(String(b.id))!.index);
}

/** Commit recovered prices and shrink the payload before WorkerRuntime retries the remainder. */
export async function runSettlementRetry(
  db: Kysely<DatabaseSchema>, job: ClaimedJob, shop: Shop, adapter: PlatformAdapter,
  fetchImpl: typeof fetch, signal: AbortSignal, metrics: CrawlRunMetrics, startedAt: number,
  policy?: SettlementPolicy,
): Promise<string | null> {
  const payload = job.row.settlement_payload as RetryPayload;
  if (!payload?.source || !Array.isArray(payload.products)) throw new Error('invalid settlement retry payload');
  const candidates = await retryCandidates(db, shop, payload);
  const products: CrawlProduct[] = candidates.map(row => ({
    externalId: row.external_id, name: row.name, spec: row.spec, sourceCategory: row.source_category,
    sourceData: row.source_data as CrawlProduct['sourceData'], url: row.url, price: row.price, inStock: true,
  }));
  const outcomes = new Map<string, SettlementResult>();
  const plan = settlementPlan(shop, adapter, policy);
  const settlementStarted = performance.now();
  const deadline = Date.now() + SETTLEMENT_SLICE_MS;
  const initialRequests = metrics.data.requests;
  let fetches = 0, admitted = 0, itemStart = 0;
  let itemDeadline = Date.now() + SETTLEMENT_ITEM_MS;
  const requests = () => Math.max(fetches, metrics.data.requests - initialRequests);
  const beforeSettlement = () => {
    signal.throwIfAborted();
    if (admitted > 0 && (requests() >= SETTLEMENT_FETCH_LIMIT || Date.now() >= deadline)) {
      throw new SettlementDeferredError();
    }
    admitted++;
    itemStart = requests();
    itemDeadline = Date.now() + SETTLEMENT_ITEM_MS;
  };
  const boundedFetch: typeof fetch = (input, init) => {
    signal.throwIfAborted();
    // A started product can finish its prerequisites, but cannot consume unbounded requests or time.
    if (requests() - itemStart >= SETTLEMENT_ITEM_FETCH_LIMIT || Date.now() >= itemDeadline) {
      throw new SettlementUnavailableError('verification_budget_exceeded');
    }
    fetches++;
    return fetchImpl(input, init);
  };
  try {
    if (products.length && adapter.settle && adapter.canVerifySettlement !== false) await adapter.settle(shop, products, boundedFetch, {
      signal, maxSettlementProducts: plan.maxProducts, beforeSettlement, forEachSettlement: plan.forEachSettlement,
      ...(['prism', 'acg-faka'].includes(adapter.id) ? { cnyPerUsd: await latestCnyPerUsd(db) } : {}),
      onSettlementResult: result => outcomes.set(result.externalId, result),
    });
  } finally { metrics.data.durations.settlement += Math.round(performance.now() - settlementStarted); }
  signal.throwIfAborted();
  const transactionStarted = performance.now();
  let failure: string | null = null;
  await db.transaction().execute(async tx => {
    const currentShop = await tx.selectFrom('shops').selectAll().where('id', '=', shop.id)
      .where('enabled', '=', true).where('deleted_at', 'is', null).forNoKeyUpdate().executeTakeFirst();
    const unavailableIds = candidates.filter(row => outcomes.get(row.external_id)?.reason === 'product_unavailable').map(row => row.id);
    if (unavailableIds.length) await lockProductRowNames(tx, unavailableIds);
    // Lock products in canonical order so concurrent edits cannot race the baseline recheck.
    if (payload.products.length) await tx.selectFrom('products').select('id').where('id', 'in', payload.products.map(row => BigInt(row.productId)))
      .orderBy('id').forNoKeyUpdate().execute();
    const current = currentShop ? await retryCandidates(tx, currentShop, payload) : [];
    const byExternal = new Map(products.map(product => [String(product.externalId), product]));
    const remaining = new Set<string>();
    const applicableOutcomes: SettlementResult[] = [];
    const quotes: Array<{ id: string; price: string; at: string; method: string; kind: 'verified' | 'estimated';
      quantity: number; total: string; estimated: boolean }> = [];
    const deferred: bigint[] = [];
    const retired: bigint[] = [];
    const soldOut: bigint[] = [];
    for (const row of current) {
      const outcome = outcomes.get(row.external_id);
      if (outcome) applicableOutcomes.push(outcome);
      if (outcome?.reason === 'product_unavailable') { retired.push(row.id); continue; }
      if (outcome?.reason === 'out_of_stock') { soldOut.push(row.offer_id); continue; }
      const quote = byExternal.get(row.external_id)?.settlement;
      const estimated = isEstimatedSettlement(quote);
      // A retry's estimate must not invalidate its frozen verification baseline or replace a real quote.
      if (quote && (!estimated || (!outcome?.retryable && (byExternal.get(row.external_id)?.sourceCurrency || row.settlement_price === null
        || isEstimatedSettlement({ kind: row.settlement_kind })
        || row.settlement_quantity !== quote.quantity)))) {
        quotes.push({ id: String(row.offer_id), price: quote.price, at: quote.verifiedAt,
          method: quote.paymentMethod, kind: estimated ? 'estimated' : 'verified',
          quantity: quote.quantity, total: quote.totalAmount, estimated });
      }
      if (outcome?.retryable) remaining.add(String(row.id));
      if (outcome?.reason === 'deferred') deferred.push(row.offer_id);
    }
    if (retired.length) await softDeleteProductNames(tx, retired, 'crawler_missing');
    if (current.length) await tx.updateTable('offers').set({ settlement_refresh_at: null })
      .where('id', 'in', current.map(row => row.offer_id)).execute();
    if (soldOut.length) await tx.updateTable('offers').set({ stock_available: false, stock_quantity: null })
      .where('id', 'in', soldOut).execute();
    if (quotes.length) {
      await sql`update offers o set settlement_price = v.price::numeric, settlement_verified_at = v.at::timestamptz,
        settlement_payment_method = v.method, settlement_quantity = v.quantity,
        settlement_kind = v.kind,
        settlement_total_amount = v.total::numeric,
        settlement_refresh_at = case when v.estimated then null
          else v.at::timestamptz + ${defaultQuotePolicy().ttlMs} * interval '1 millisecond' end
        from jsonb_to_recordset(${JSON.stringify(quotes)}::jsonb)
        as v(id text, price text, at text, method text, kind text, quantity integer, total text, estimated boolean) where o.id = v.id::bigint`.execute(tx);
    }
    if (quotes.length || retired.length || soldOut.length) await bumpCatalogVersion(tx);
    if (deferred.length && adapter.canVerifySettlement !== false) await tx.updateTable('offers').set({ settlement_refresh_at: new Date() })
      .where('id', 'in', deferred).execute();
    // Only a first claim can restore eligibility; later claims may have already spent a retry budget.
    const unattempted = currentShop && job.attempts === 1n && metrics.data.attempts === 1
      ? (await retryCandidates(tx, currentShop, payload, false))
      .filter(row => !outcomes.has(row.external_id)) : [];
    if (unattempted.length && adapter.canVerifySettlement !== false) await tx.updateTable('offers').set({ settlement_refresh_at: new Date() })
      .where('id', 'in', unattempted.map(row => row.offer_id)).execute();
    const report = settlementReport(applicableOutcomes, 'not_requested');
    const previousReport = job.row.settlement_report as ReturnType<typeof settlementReport> | null;
    report.verified += previousReport?.verified ?? 0;
    report.skipped += previousReport?.skipped ?? 0;
    report.estimated += previousReport?.terminalEstimated ?? 0;
    report.terminalEstimated = previousReport?.terminalEstimated ?? 0;
    for (const [reason, count] of Object.entries(previousReport?.terminalReasons ?? {})) {
      report.failed += count;
      report.reasons[reason] = (report.reasons[reason] ?? 0) + count;
      report.terminalReasons[reason] = count;
    }
    for (const outcome of applicableOutcomes) {
      if (!outcome.retryable && (outcome.status === 'estimated' || outcome.estimated)) report.terminalEstimated++;
      if (outcome.status === 'failed' && !outcome.retryable) {
        const reason = outcome.reason ?? 'invalid_quote';
        report.terminalReasons[reason] = (report.terminalReasons[reason] ?? 0) + 1;
      }
    }
    report.skipped += payload.products.length - current.length;
    if (payload.products.length !== current.length) report.reasons.superseded = payload.products.length - current.length;
    failure = report.retryable ? settlementError(report) : null;
    metrics.data.durations.transaction += Math.round(performance.now() - transactionStarted);
    metrics.data.durations.total += Math.round(performance.now() - startedAt);
    signal.throwIfAborted();
    const completed = await tx.updateTable('fetch_runs').set({
      settlement_payload: jsonb({ ...payload, products: payload.products.filter(item => remaining.has(item.productId)) }),
      settlement_report: jsonb(report), crawl_metrics: jsonb(metrics.data), error: settlementError(report), item_count: BigInt(current.length),
      ...(failure ? {} : { status: report.failed ? 'failed' as const : 'succeeded' as const, finished_at: sql<Date>`now()`, claimed_by: null, claim_token: null, lease_until: null }),
    }).where(crawlClaim(job)).executeTakeFirst();
    if (completed.numUpdatedRows !== 1n) throw new Error('crawler lease expired before settlement commit');
    signal.throwIfAborted();
  });
  return failure;
}
