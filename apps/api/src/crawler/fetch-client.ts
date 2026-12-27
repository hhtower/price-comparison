import { fetch as undiciFetch } from 'undici';
import { randomBytes } from 'node:crypto';
import type { HostRateLimiter, PrepareHostSlot } from './rate-limiter.js';
import { ProxyAuthenticationError, type ProxyLease, type ProxyPool } from './proxy-pool.js';
import { classifyResponse, isChallengeHtml } from './response-guard.js';
import { boundedResponse } from './response-body.js';
import { isProxyEndpointFailure, transportDetails, transportError } from '../common/transport-error.js';
import { createQualityFetch, getQualityRequest, resolvePublicAddresses, type QualityLookup } from '../quality/quality-network.js';
import { createRedirectFetch, type RedirectContext, type RedirectOriginStore, type RouteHint } from './redirect-fetch.js';
import { canonicalPlatformHost } from '../platforms/platform-host.js';

export type CrawlerFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;
export type CrawlerRequestEvent =
  | { type: 'request'; host: string; stage: 'list' | 'channel' | 'settlement'; retry: boolean }
  | { type: 'duration'; host: string; phase: 'rate_wait' | 'proxy_wait' | 'network'; ms: number }
  | { type: 'failure'; host: string; reason: 'connection' | 'rate_limited' | 'blocked' | 'timeout' };

export const DEFAULT_CRAWLER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9';
const YUNMAO_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export class CrawlerBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CrawlerBlockedError';
  }
}

export interface RunFetchFactoryOptions {
  readonly redirectOrigins?: RedirectOriginStore;
  readonly limiter: HostRateLimiter;
  readonly pool: ProxyPool;
  readonly metrics?: { incrementCrawlerCounter(key: string): void };
  readonly logger?: { warn?: (...args: unknown[]) => void };
  readonly fetchImpl?: typeof undiciFetch;  // 测试注入
  /** Optional whole-response bound, applied before HTML/challenge inspection. */
  readonly maxResponseBytes?: number;
  readonly requestTimeoutMs?: number;
  readonly publicProxyUrl?: string;
  readonly lookup?: QualityLookup;
}

/** Keep run affinity, but lease each request separately so only one recovery probe can run. */
export function createRunFetchFactory(options: RunFetchFactoryOptions) {
  const redirectHints = new Map<string, RouteHint>();
  const pauseTarget = (host: string, lease?: ProxyLease) => lease?.pauseTarget?.(host, 5_000) ?? options.limiter.pause(host, 5_000);
  return (signal: AbortSignal, observe?: (event: CrawlerRequestEvent) => void, platformId?: string): CrawlerFetch => {
    let preferredProxy: string | null | undefined;
    const redirectedFetch = createRedirectFetch((url, init, context) =>
      request(url, init, init.signal!, context), redirectHints, options.redirectOrigins);
    return (url, init = {}) => {
      const quality = getQualityRequest(init);
      return redirectedFetch(url, { ...init, ...(quality ? { redirect: quality.redirect } : {}),
        headers: mergeDefaultHeaders(init.headers, url),
        signal: AbortSignal.any([signal, ...(init.signal ? [init.signal] : [])]) });
    };

    async function request(url: string | URL, init: RequestInit, requestSignal: AbortSignal, context: RedirectContext): Promise<Response> {
      requestSignal.throwIfAborted();
      const target = new URL(url);
      const host = target.host.replace(/\.(?=:|$)/, '');
      const sourceHost = context.sourceUrl.host.replace(/\.(?=:|$)/, '');
      const budgetHosts = canonicalPlatformHost(sourceHost) === canonicalPlatformHost(host) ? [sourceHost] : [sourceHost, host];
      const path = context.sourceUrl.pathname.toLowerCase();
      const stage = /\/payment\/list|\/getuserchannel/.test(path) ? 'channel'
        : /\/quoteprice|\/getgoodsprice/.test(path) ? 'settlement' : 'list';
      const headers = mergeDefaultHeaders(init.headers, target);
      // A public-address-pinned transport must not be replaced by proxy-side DNS.
      const pinnedDispatcher = (init as Parameters<typeof undiciFetch>[1])?.dispatcher;
      const sourceDispatcher = (context.sourceInit as Parameters<typeof undiciFetch>[1])?.dispatcher;
      const quality = getQualityRequest(context.sourceInit);
      const pooledQuality = !!quality && !quality.proxy && !quality.serverProxyUrl
        && !!options.pool && typeof options.pool.acquire === 'function';
      if (context.redirected && sourceDispatcher && !quality) throw new Error('crawler redirect has no verified connection scope');
      // Resolve before leasing a proxy: an unsafe target must not poison proxy health.
      const addresses = context.redirected
        ? await resolvePublicAddresses(target.hostname, quality?.lookup ?? options.lookup, requestSignal) : quality?.addresses;
      const firstAddress = context.redirected ? addresses?.[0] : addresses?.find(item => item.address === quality?.address);
      let retryAddress: string | undefined;
      const send = options.fetchImpl ?? undiciFetch;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        requestSignal.throwIfAborted();
        let current: ProxyLease | undefined;
        try {
          let rateWaitMs = 0;
          const admit = async (prepare?: PrepareHostSlot) => {
            const started = Date.now();
            let resourceMs = 0;
            const beforeClaim = prepare && (async () => {
              const start = Date.now();
              try { return await prepare(); } finally { resourceMs += Date.now() - start; }
            });
            try { for (const budgetHost of budgetHosts) await options.limiter.acquire(budgetHost, requestSignal, beforeClaim); }
            finally {
              const ms = Math.max(0, Date.now() - started - resourceMs);
              rateWaitMs += ms;
              observe?.({ type: 'duration', host, phase: 'rate_wait', ms });
            }
          };
          const acquisitionStarted = Date.now();
          try {
            const bypassPoolForQuality = !!quality && !pooledQuality
              && (quality.proxy || !quality.serverProxyUrl || quality.serverProxyUrl !== options.publicProxyUrl);
            if (bypassPoolForQuality || pinnedDispatcher && !options.publicProxyUrl && !pooledQuality) await admit();
            else {
              const pinned = !!sourceDispatcher && !pooledQuality;
              current = await options.pool.acquire(requestSignal, pinned ? options.publicProxyUrl : preferredProxy, admit,
                pinned ? proxyUrl => proxyUrl === options.publicProxyUrl : undefined, platformId);
              preferredProxy = current.proxyUrl;
            }
          } finally {
            observe?.({ type: 'duration', host, phase: 'proxy_wait', ms: Math.max(0, Date.now() - acquisitionStarted - rateWaitMs) });
          }
          requestSignal.throwIfAborted();
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(Object.assign(new Error('crawler request timed out'),
            { code: 'ETIMEDOUT' })), options.requestTimeoutMs ?? 30_000);
          const networkSignal = AbortSignal.any([requestSignal, controller.signal]);
          const started = Date.now();
          let phase: 'connect' | 'body' = 'connect';
          let checked!: Response;
          observe?.({ type: 'request', host, stage, retry: attempt > 0 });
          const viaProxy = !!(quality?.proxy || quality?.serverProxyUrl || current?.proxyUrl);
          options.metrics?.incrementCrawlerCounter(viaProxy ? 'proxy_request' : 'direct_request');
          let redirectClient: Awaited<ReturnType<typeof createQualityFetch>> | undefined;
          try {
            if (context.redirected || retryAddress || pooledQuality) {
              redirectClient = await createQualityFetch(quality?.proxy, {
                serverProxyUrl: pooledQuality ? current?.proxyUrl ?? undefined : quality ? quality.serverProxyUrl ?? undefined : current?.proxyUrl ?? undefined,
                lookup: async hostname => hostname === target.hostname ? addresses!
                  : resolvePublicAddresses(hostname, quality?.lookup ?? options.lookup, networkSignal),
                targetAddress: retryAddress ?? (!context.redirected && pooledQuality ? quality?.address ?? undefined : undefined),
                signal: networkSignal, reuseConnections: false, redirect: 'manual',
                fetchImpl: send as unknown as typeof fetch,
              });
            }
            const response = redirectClient
              ? await redirectClient.fetch(target, { ...init, headers, signal: networkSignal })
              : await send(url, { ...init, headers, signal: networkSignal,
                dispatcher: pinnedDispatcher ?? current?.dispatcher } as Parameters<typeof undiciFetch>[1]);
            phase = 'body';
            if (response.status === 407 && viaProxy) {
              void response.body?.cancel().catch(() => {});
              current?.reportFailure('authentication');
              options.logger?.warn?.('crawler.proxy_authentication_failed', { host, stage, phase, proxyStatus: 407 });
              throw new ProxyAuthenticationError();
            }
            const bodyLimit = sourceDispatcher ? Math.min(2 * 1024 * 1024, options.maxResponseBytes ?? Infinity) : options.maxResponseBytes;
            checked = await boundedResponse(response as unknown as Response, networkSignal, bodyLimit ?? Infinity);
          } catch (error) {
            if (requestSignal.aborted) throw requestSignal.reason;
            const details = transportDetails(error);
            options.logger?.warn?.('crawler.transport_failed', {
              host, stage, phase, viaProxy, ...details,
            });
            if (controller.signal.aborted) {
              observe?.({ type: 'failure', host, reason: 'timeout' });
              await pauseTarget(host, current);
              throw controller.signal.reason;
            }
            if (error instanceof ProxyAuthenticationError) throw error;
            if (viaProxy && details.proxyStatus === 407) {
              current?.reportFailure('authentication');
              throw Object.assign(new ProxyAuthenticationError(), { cause: error });
            }
            if (phase === 'connect') {
              const proxyFailure = viaProxy && (isProxyEndpointFailure(error) || details.proxyStatus === 429);
              if (proxyFailure) current?.reportFailure('connection');
              else await pauseTarget(host, current);
              observe?.({ type: 'failure', host, reason: 'connection' });
              options.metrics?.incrementCrawlerCounter(proxyFailure ? 'proxy_connection_failure' : 'target_connection_failure');
              preferredProxy = undefined;
              if (attempt === 0) {
                // Keep the validated DNS snapshot; an IPv4 failure must not fall back to IPv6.
                if (!proxyFailure && details.transportStage === 'connect') {
                  retryAddress = addresses?.find(item => item.address !== firstAddress?.address && item.family === 4)?.address
                    ?? (firstAddress?.family === 6 ? addresses?.find(item => item.address !== firstAddress.address)?.address : undefined);
                }
                continue;
              }
              throw transportError('crawler transport connection error', error, 'connect');
            }
            if (error instanceof Error && error.message === '接口响应超过大小限制') throw new Error(error.message);
            throw transportError('crawler transport body error', error, 'body');
          } finally {
            await redirectClient?.close();
            clearTimeout(timeout);
            observe?.({ type: 'duration', host, phase: 'network', ms: Date.now() - started });
          }
          try {
            if (init.redirect !== 'manual' || ![301, 302, 303, 307, 308].includes(checked.status)) {
              await handle(checked, host, budgetHosts, new Headers(headers).get('accept') === 'text/html', current);
            }
          } catch (error) {
            if (error instanceof CrawlerBlockedError && !current?.pauseTarget) current?.reportSuccess(true);
            throw error;
          }
          current?.reportSuccess(false, checked.status);
          return checked;
        } finally { current?.release(); }
      }
      throw new Error('crawler request attempts exhausted');
    }

  async function handle(response: Response, host: string, budgetHosts: readonly string[], expectsHtml: boolean, lease?: ProxyLease): Promise<Response> {
    const headers: Record<string, string | null> = {};
    response.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    const pause = () => {
      const delayMs = retryAfterMs(headers['retry-after']);
      return lease?.pauseTarget?.(host, delayMs) ?? Promise.all(budgetHosts.map(target => options.limiter.pause(target, delayMs)));
    };
    const classification = classifyResponse(response.status, headers);
    if (classification === 'blocked') {
      await pause();
      observe?.({ type: 'failure', host, reason: response.status === 429 ? 'rate_limited' : 'blocked' });
      options.metrics?.incrementCrawlerCounter(response.status === 429 ? 'response_rate_limited' : 'response_blocked');
      throw new CrawlerBlockedError(`target blocked the request (HTTP ${response.status})`);
    }
    const contentType = headers['content-type'] ?? '';
    if (contentType.includes('text/html')) {
      // HTML adapters opt in through Accept; schema validation remains the adapter's responsibility.
      if (expectsHtml && response.ok && headers['cf-mitigated']?.toLowerCase() !== 'challenge'
        && !isChallengeHtml(await response.clone().text())) return response;
      await pause();
      observe?.({ type: 'failure', host, reason: 'blocked' });
      options.metrics?.incrementCrawlerCounter('response_blocked');
      throw new CrawlerBlockedError('unexpected html response from goods API');
    }
    if (response.status >= 400 && headers['retry-after']) await pause();
    else if (response.status >= 500) await lease?.pauseTarget?.(host, 5_000);
    return response;
  }
  };
}

export function retryAfterMs(header: string | null | undefined): number {
  const seconds = header && /^\d+(?:\.\d+)?$/.test(header.trim()) ? Number(header) * 1000 : NaN;
  const date = header ? Date.parse(header) - Date.now() : NaN;
  const delay = Number.isFinite(seconds) ? seconds : date;
  return Number.isFinite(delay) && delay > 0 ? Math.ceil(delay) : 60_000;
}

export function mergeDefaultHeaders(input: RequestInit['headers'], url?: string | URL): Record<string, string> {
  const merged: Record<string, string> = {};
  if (input) {
    if (input instanceof Headers) input.forEach((value, key) => { merged[key] = value; });
    else if (Array.isArray(input)) for (const [key, value] of input) merged[key] = String(value);
    else for (const [key, value] of Object.entries(input)) merged[key] = String(value);
  }
  const has = (name: string) => Object.keys(merged).some(key => key.toLowerCase() === name);
  const yunmao = url !== undefined && new URL(url).hostname.replace(/\.$/, '') === 'catfk.com';
  if (!has('user-agent')) merged['user-agent'] = yunmao ? YUNMAO_UA : DEFAULT_CRAWLER_UA;
  if (!has('accept-language')) merged['accept-language'] = yunmao ? 'zh-CN,zh;q=0.9,en;q=0.6' : DEFAULT_ACCEPT_LANGUAGE;
  if (yunmao && !has('visitorid')) merged.visitorid = randomBytes(12).toString('hex');
  return merged;
}
