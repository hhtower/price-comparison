import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import { defaultQuotePolicy } from '../catalog/quote-policy.js';
import { readCrawlerConfig } from '../config/env.js';
import { DATABASE } from '../database/database.providers.js';
import type { DatabaseSchema } from '../database/types.js';
import { platformForUrl } from '../platforms/index.js';
import { canonicalPlatformHost } from '#source-hosts';
import type { CrawlHostMetrics, CrawlMetricsData } from './run-metrics.js';

type RequestCounts = Pick<CrawlHostMetrics, 'requests' | 'retries' | 'list' | 'channel' | 'settlement'>;

/** List-round capacity from successful list samples; excludes standalone verification and queue waits. */
export interface HostBudget extends RequestCounts {
  host: string;
  shops: number;
  sampledShops: number;
  estimatedMs: number | null;
  recommendedIntervalMs: number | null;
}

export interface CrawlerDiagnostics {
  instances: { queued: number; running: number; failedRecent: number };
  oldestQueuedMs: number | null;
  deferred: number;
  windowRuns: number;
  listSucceeded: number;
  listPartial: number;
  listFailed: number;
  coverage: {
    eligible: number; verified: number; priced: number; estimated: number; expired: number; missing: number;
    supported: number; supportedVerified: number; unsupported: number;
  };
  verification: { windowMs: number; ttlMs: number; hosts: HostVerification[] };
  budgets: HostBudget[];
  targetIntervalMs: number;
  staleAfterMs: number;
  health: PlatformHealth[];
  settlementQueue: { queued: number; running: number; deferred: number; failedRecent: number };
}

export interface HostVerification {
  host: string;
  supported: number;
  fresh: number;
  recentlyVerified: number;
  requiredPerMinute: number;
  observedPerMinute: number;
  estimatedCycleMs: number | null;
  status: 'no_demand' | 'no_sample' | 'below_required' | 'meeting_required';
}

export interface PlatformHealth {
  host: string;
  activeShops: number;
  lastSuccessAt: string | null;
  lastPartialAt: string | null;
  lastFailureAt: string | null;
  oldestSuccessAt: string | null;
  staleShops: number;
  neverSucceededShops: number;
  listSucceeded: number;
  listPartial: number;
  listFailed: number;
  settlementFailed: number;
  topErrors: { cause: string; list: number; settlement: number }[];
  publicOffers: number;
  staleOffers: number;
  status: 'fresh' | 'partial' | 'no_history' | 'no_success' | 'majority_stale' | 'stale_offers';
}

function validMetrics(value: unknown): value is CrawlMetricsData {
  return !!value && typeof value === 'object' && (value as CrawlMetricsData).version === 1;
}

function metric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function shopHost(url: string): string | null {
  try { return canonicalPlatformHost(new URL(url).hostname); } catch { return null; }
}

@Injectable()
export class DiagnosticsRepository {
  constructor(@Inject(DATABASE) private readonly database: Kysely<DatabaseSchema>) {}

  async snapshot(): Promise<CrawlerDiagnostics> {
    const now = new Date();
    const windowStart = new Date(now.getTime() - 3_600_000);
    const config = readCrawlerConfig();
    const staleAfterMs = 2 * config.targetIntervalMs;
    const staleBefore = new Date(now.getTime() - staleAfterMs);
    const quoteTtlMs = defaultQuotePolicy().ttlMs;
    const verificationWindowMs = Math.min(3_600_000, quoteTtlMs);
    const verificationWindowStart = new Date(now.getTime() - verificationWindowMs);
    const quoteFreshAfter = new Date(now.getTime() - quoteTtlMs);
    const supportedShops = new Set<bigint>();
    const hostByShop = new Map<bigint, string>();
    const [queue, recent, coverage, shops, samples] = await Promise.all([
      sql<{ oldest: Date | null; queued: string; running: string; deferred: string; settlement_queued: string; settlement_running: string; settlement_deferred: string }>`
        select min(greatest(started_at, available_at)) filter (where available_at <= ${now} and (status = 'queued' or (status = 'running' and (lease_until is null or lease_until <= ${now})))) as oldest,
          count(*) filter (where available_at <= ${now} and (status = 'queued' or (status = 'running' and (lease_until is null or lease_until <= ${now}))))::text as queued,
          count(*) filter (where status = 'running' and lease_until > ${now})::text as running,
          count(*) filter (where status in ('queued', 'running') and available_at > ${now})::text as deferred,
          count(*) filter (where task_type = 'settlement' and available_at <= ${now} and (status = 'queued' or (status = 'running' and (lease_until is null or lease_until <= ${now}))))::text as settlement_queued,
          count(*) filter (where task_type = 'settlement' and status = 'running' and lease_until > ${now})::text as settlement_running,
          count(*) filter (where task_type = 'settlement' and available_at > ${now})::text as settlement_deferred
        from fetch_runs where status in ('queued', 'running')`.execute(this.database),
      sql<{ shop_id: bigint; failure_cause: string | null; list_succeeded: string; list_partial: string; list_failed: string; failed_recent: string; settlement_failed: string }>`
        select shop_id,
          case when status <> 'failed' and not partial then null
            when left(error, 512) like '%店铺编号不能为空%' then '缺少店铺编号'
            when left(error, 512) ~* 'pagination|duplicate product|duplicate SKU' then '分页或商品标识冲突'
            when left(error, 512) ~* 'incomplete snapshot' then '商品列表不完整'
            when left(error, 512) ~* 'HTTP [45][0-9]{2}' then upper(substring(left(error, 512) from '(?i)HTTP [45][0-9]{2}'))
            when left(error, 512) ~* 'timeout|timed out|超时' then '请求超时'
            when left(error, 512) ~* 'proxy|代理' then '代理错误'
            when left(error, 512) ~* 'redirect|重定向|跳转' then '跳转错误'
            when left(error, 512) ~* 'invalid|schema|json|响应|协议' then '响应校验失败'
            when left(error, 512) ~* 'fetch failed|ECONN|ENOTFOUND|network|网络|连接' then '网络连接失败'
            else '其他错误' end as failure_cause,
          count(*) filter (where task_type = 'list' and status = 'succeeded' and not partial)::text as list_succeeded,
          count(*) filter (where partial)::text as list_partial,
          count(*) filter (where task_type = 'list' and status = 'failed')::text as list_failed,
          count(*) filter (where status = 'failed')::text as failed_recent,
          count(*) filter (where task_type = 'settlement' and status = 'failed')::text as settlement_failed
        from (select shop_id, status, task_type, error,
          case when task_type = 'list' and status = 'succeeded' and error is not null
            then settlement_report->>'listStatus' is not distinct from 'partial' else false end as partial
          from fetch_runs where status in ('succeeded', 'failed') and finished_at >= ${windowStart}) recent
        group by shop_id, failure_cause`.execute(this.database),
      sql<{ shop_id: bigint; eligible: string; verified: string; stale: string; priced: string;
        estimated: string; expired: string; missing: string; recently_verified: string }>`
        select coverage.* from (select latest.shop_id, count(*)::text as eligible,
          count(*) filter (where latest.captured_at < ${staleBefore})::text as stale,
          count(*) filter (where latest.price >= 0 and latest.price < 'Infinity'::numeric)::text as priced,
          count(*) filter (where latest.quote_state = 'verified')::text as verified,
          count(*) filter (where latest.quote_state = 'estimated')::text as estimated,
          count(*) filter (where latest.quote_state = 'expired')::text as expired,
          count(*) filter (where latest.quote_state = 'missing')::text as missing,
          count(*) filter (where latest.quote_state in ('verified', 'expired')
            and latest.settlement_verified_at >= ${verificationWindowStart}
            and latest.settlement_verified_at <= ${now})::text as recently_verified
        from (
          select latest.shop_id, latest.captured_at, latest.price, latest.settlement_verified_at, case
            when latest.settlement_price >= 0 and latest.settlement_price < 'Infinity'::numeric
              and latest.settlement_verified_at <= ${now} and latest.captured_at <= ${now}
              and nullif(btrim(latest.settlement_payment_method), '') is not null
            then case
              when latest.settlement_kind = 'estimated' then 'estimated'
              when latest.settlement_kind = 'verified' then case
                when least(latest.captured_at, latest.settlement_verified_at) > ${quoteFreshAfter}
                  then 'verified' else 'expired' end
              else 'missing' end
            else 'missing' end as quote_state
          from catalog_read_offer_prices latest
          join standard_products sp on sp.id = latest.standard_product_id and sp.verification_state = 'verified' and not sp.hidden and sp.merged_into_id is null
          where latest.available offset 0
        ) latest group by latest.shop_id) coverage
        join shops sh on sh.id = coverage.shop_id and sh.enabled and sh.deleted_at is null`.execute(this.database),
      this.database.selectFrom('shops').select(['id', 'platform', 'protocol', 'url', 'last_success_at', 'last_partial_at', 'last_failure_at'])
        .where('enabled', '=', true).where('deleted_at', 'is', null).execute().then(rows => {
          for (const shop of rows) {
            const host = shopHost(shop.url);
            if (!host) continue;
            hostByShop.set(shop.id, host);
            try {
              const adapter = platformForUrl(shop.url, shop.protocol);
              if (adapter.settle && adapter.canVerifySettlement !== false) supportedShops.add(shop.id);
            } catch {
              // 未知或无效来源仍计入公开报价，但不推断其支持核验。
            }
          }
          return rows;
        }),
      sql<{ shop_id: bigint; list_metrics: CrawlMetricsData }>`
        select sh.id as shop_id, latest.crawl_metrics as list_metrics
        from shops sh
        join lateral (select crawl_metrics from fetch_runs
          where shop_id = sh.id and task_type = 'list' and status = 'succeeded' and crawl_metrics is not null
            and (error is null or settlement_report->>'listStatus' is distinct from 'partial')
          order by finished_at desc nulls last, id desc limit 1) latest on true
        where sh.enabled and sh.deleted_at is null`.execute(this.database),
    ]);

    const health = new Map<string, PlatformHealth>();
    const verification = new Map<string, HostVerification>();
    for (const shop of shops) {
      const host = hostByShop.get(shop.id);
      if (!host) continue;
      if (!verification.has(host)) verification.set(host, {
        host, supported: 0, fresh: 0, recentlyVerified: 0, requiredPerMinute: 0,
        observedPerMinute: 0, estimatedCycleMs: null, status: 'no_demand',
      });
      let entry = health.get(host);
      if (!entry) {
        entry = { host, activeShops: 0, lastSuccessAt: null, lastPartialAt: null, lastFailureAt: null, oldestSuccessAt: null, staleShops: 0,
          neverSucceededShops: 0, listSucceeded: 0, listPartial: 0, listFailed: 0, settlementFailed: 0,
          topErrors: [], publicOffers: 0, staleOffers: 0, status: 'fresh' };
        health.set(host, entry);
      }
      entry.activeShops++;
      const partial = shop.last_partial_at && new Date(shop.last_partial_at).toISOString();
      const failure = shop.last_failure_at && new Date(shop.last_failure_at).toISOString();
      if (partial && (!entry.lastPartialAt || partial > entry.lastPartialAt)) entry.lastPartialAt = partial;
      if (failure && (!entry.lastFailureAt || failure > entry.lastFailureAt)) entry.lastFailureAt = failure;
      if (shop.last_success_at) {
        const success = new Date(shop.last_success_at).toISOString();
        if (!entry.lastSuccessAt || success > entry.lastSuccessAt) entry.lastSuccessAt = success;
        if (!entry.oldestSuccessAt || success < entry.oldestSuccessAt) entry.oldestSuccessAt = success;
        if (success < staleBefore.toISOString()) entry.staleShops++;
      } else entry.neverSucceededShops++;
    }
    let listSucceeded = 0, listPartial = 0, listFailed = 0, failedRecent = 0, settlementFailed = 0;
    for (const row of recent.rows) {
      listSucceeded += Number(row.list_succeeded);
      listPartial += Number(row.list_partial);
      listFailed += Number(row.list_failed);
      failedRecent += Number(row.failed_recent);
      settlementFailed += Number(row.settlement_failed);
      const entry = health.get(hostByShop.get(row.shop_id) ?? '');
      if (!entry) continue;
      entry.listSucceeded += Number(row.list_succeeded);
      entry.listPartial += Number(row.list_partial);
      entry.listFailed += Number(row.list_failed);
      entry.settlementFailed += Number(row.settlement_failed);
      if (row.failure_cause) {
        let error = entry.topErrors.find(item => item.cause === row.failure_cause);
        if (!error) {
          error = { cause: row.failure_cause, list: 0, settlement: 0 };
          entry.topErrors.push(error);
        }
        error.list += Number(row.list_failed) + Number(row.list_partial);
        error.settlement += Number(row.settlement_failed);
      }
    }
    const totals: CrawlerDiagnostics['coverage'] = {
      eligible: 0, verified: 0, priced: 0, estimated: 0, expired: 0, missing: 0,
      supported: 0, supportedVerified: 0, unsupported: 0,
    };
    for (const row of coverage.rows) {
      for (const key of ['eligible', 'verified', 'priced', 'estimated', 'expired', 'missing'] as const) {
        totals[key] += Number(row[key]);
      }
      if (supportedShops.has(row.shop_id)) {
        totals.supported += Number(row.eligible);
        totals.supportedVerified += Number(row.verified);
        const host = verification.get(hostByShop.get(row.shop_id)!)!;
        host.supported += Number(row.eligible);
        host.fresh += Number(row.verified);
        host.recentlyVerified += Number(row.recently_verified);
      } else totals.unsupported += Number(row.eligible);
      const entry = health.get(hostByShop.get(row.shop_id) ?? '');
      if (!entry) continue;
      entry.publicOffers += Number(row.eligible);
      entry.staleOffers += Number(row.stale);
    }
    for (const host of verification.values()) {
      host.requiredPerMinute = host.supported * 60_000 / quoteTtlMs;
      host.observedPerMinute = host.recentlyVerified * 60_000 / verificationWindowMs;
      host.estimatedCycleMs = host.recentlyVerified > 0
        ? host.supported * verificationWindowMs / host.recentlyVerified : null;
      host.status = !host.supported ? 'no_demand' : !host.recentlyVerified ? 'no_sample'
        : host.observedPerMinute < host.requiredPerMinute ? 'below_required' : 'meeting_required';
    }
    for (const entry of health.values()) {
      const recentlyPartial = entry.lastPartialAt && entry.lastPartialAt >= staleBefore.toISOString()
        && (!entry.lastSuccessAt || entry.lastPartialAt > entry.lastSuccessAt);
      entry.status = recentlyPartial ? 'partial'
        : !entry.lastSuccessAt && !entry.lastPartialAt ? 'no_history'
        : !entry.lastSuccessAt ? 'no_success'
        : entry.lastSuccessAt < staleBefore.toISOString() ? 'no_success'
        : (entry.staleShops + entry.neverSucceededShops) * 2 > entry.activeShops ? 'majority_stale'
        : entry.staleOffers * 2 > entry.publicOffers ? 'stale_offers' : 'fresh';
      entry.topErrors.sort((a, b) => (b.list + b.settlement) - (a.list + a.settlement) || a.cause.localeCompare(b.cause));
      entry.topErrors = entry.topErrors.slice(0, 3);
    }

    return {
      oldestQueuedMs: queue.rows[0]?.oldest ? Math.max(0, now.getTime() - new Date(queue.rows[0].oldest).getTime()) : null,
      instances: { queued: Number(queue.rows[0]?.queued ?? 0), running: Number(queue.rows[0]?.running ?? 0),
        failedRecent },
      deferred: Number(queue.rows[0]?.deferred ?? 0), windowRuns: listSucceeded + listPartial + listFailed, listSucceeded, listPartial, listFailed,
      coverage: totals,
      verification: { windowMs: verificationWindowMs, ttlMs: quoteTtlMs,
        hosts: [...verification.values()].sort((a, b) => a.host.localeCompare(b.host)) },
      budgets: this.budgets(shops, hostByShop, samples.rows, config.hostMinIntervalMs, Math.min(config.concurrency, config.hostConcurrency)),
      targetIntervalMs: config.targetIntervalMs, staleAfterMs,
      health: [...health.values()].sort((a, b) => a.host.localeCompare(b.host)),
      settlementQueue: {
        queued: Number(queue.rows[0]?.settlement_queued ?? 0), running: Number(queue.rows[0]?.settlement_running ?? 0),
        deferred: Number(queue.rows[0]?.settlement_deferred ?? 0), failedRecent: settlementFailed,
      },
    };
  }

  private budgets(
    shops: readonly { id: bigint; platform: string }[], primaryHostByShop: ReadonlyMap<bigint, string>,
    samples: readonly { shop_id: bigint; list_metrics: CrawlMetricsData }[],
    spacing: ReadonlyMap<string, number>, concurrency: number,
  ): HostBudget[] {
    const budgets = new Map<string, { shops: Set<bigint>; sampled: Set<bigint>; platforms: Set<string>; counts: RequestCounts; networkMs: number }>();
    const entry = (host: string) => {
      let value = budgets.get(host);
      if (!value) {
        value = { shops: new Set(), sampled: new Set(), platforms: new Set(), counts: { requests: 0, retries: 0, list: 0, channel: 0, settlement: 0 }, networkMs: 0 };
        budgets.set(host, value);
      }
      return value;
    };
    for (const [id, host] of primaryHostByShop) entry(host).shops.add(id);
    const platformByShop = new Map(shops.map(shop => [shop.id, shop.platform]));
    for (const sample of samples) {
      const data = sample.list_metrics;
      if (!validMetrics(data)) continue;
      for (const [rawHost, hostMetrics] of Object.entries(data.hosts ?? {})) {
        const host = canonicalPlatformHost(rawHost);
        const budget = entry(host);
        budget.sampled.add(sample.shop_id);
        const platform = platformByShop.get(sample.shop_id);
        if (platform && primaryHostByShop.get(sample.shop_id) !== host) budget.platforms.add(platform);
        for (const key of Object.keys(budget.counts) as Array<keyof RequestCounts>) budget.counts[key] += metric(hostMetrics[key]);
        budget.networkMs += metric(hostMetrics.networkMs);
      }
    }
    for (const budget of budgets.values()) {
      if (!budget.platforms.size) continue;
      for (const shop of shops) if (budget.platforms.has(shop.platform)) budget.shops.add(shop.id);
    }
    return [...budgets].map(([host, budget]) => {
      const shopsCount = budget.shops.size;
      const sampledShops = budget.sampled.size;
      const factor = sampledShops ? shopsCount / sampledShops : 0;
      const spacingMs = budget.counts.requests * factor * (spacing.get(host) ?? 1_000);
      const networkMs = budget.networkMs * factor / Math.max(1, concurrency);
      const estimatedMs = sampledShops ? Math.ceil(Math.max(spacingMs, networkMs) * 1.25) : null;
      return { host, shops: shopsCount, sampledShops, ...budget.counts, estimatedMs, recommendedIntervalMs: estimatedMs };
    }).sort((a, b) => a.host.localeCompare(b.host));
  }
}
