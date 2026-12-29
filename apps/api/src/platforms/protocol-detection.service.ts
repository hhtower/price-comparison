import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { DomainValidationError } from '../common/errors.js';
import { isProxyEndpointFailure, transportDetails } from '../common/transport-error.js';
import type { ProxyPool } from '../crawler/proxy-pool.js';
import { createQualityFetch, type QualityLookup } from '../quality/quality-network.js';
import type { HostRateLimiter, PrepareHostSlot } from '../crawler/rate-limiter.js';
import { boundedResponse } from '../crawler/response-body.js';
import { mergeDefaultHeaders, retryAfterMs } from '../crawler/fetch-client.js';
import { platforms, probePlatforms, FX_URL, type CrawlProduct, type PlatformAdapter } from './index.js';
import { createRedirectFetch, type RedirectOriginStore } from '../crawler/redirect-fetch.js';
import { canonicalPlatformHost, retryProbe } from '#source-hosts';
import { validateCrawlKey } from '../shops/crawl-key.js';
import { catalogPath } from './catalog-json-v1.js';

export const PROTOCOL_DETECTION_OPTIONS = Symbol('PROTOCOL_DETECTION_OPTIONS');
/** Deployment-owned proxy exits; destinations are validated and pinned to public addresses. */
export interface DetectionEgress { proxyUrl?: string; proxyDns?: boolean }
interface DetectionOptions {
  fetchImpl?: typeof fetch; lookup?: QualityLookup; timeoutMs?: number; maxResponseBytes?: number;
  egresses?: readonly DetectionEgress[]; pool?: Pick<ProxyPool, 'acquire' | 'close'>;
  limiter?: HostRateLimiter; redirectOrigins?: RedirectOriginStore;
}
export interface ProtocolDetection {
  status: 'matched' | 'unknown' | 'failed' | 'ambiguous';
  protocol: string | null;
  products: CrawlProduct[];
  candidates: Array<{ protocol: string; name: string; products: CrawlProduct[] }>;
  attempts: Array<{ protocol: string; status: 'matched' | 'unknown' | 'failed'; reason?: string }>;
}
class NotThisProtocol extends Error {}

@Injectable()
export class ProtocolDetectionService {
  constructor(@Optional() @Inject(PROTOCOL_DETECTION_OPTIONS) private readonly options: DetectionOptions = {}) {}

  async onModuleDestroy(): Promise<void> { await this.options.pool?.close(); }

  list(): Array<{ id: string; name: string }> {
    return platforms.map(({ id, name }) => ({ id, name }));
  }

  /** Egresses are tried in order; the first one that yields a non-network verdict wins, matching crawler egress rotation. */
  async detect(value: string, protocol?: string, externalSignal?: AbortSignal, apiKey?: string): Promise<ProtocolDetection> {
    let url: URL;
    try {
      url = new URL(value);
      if (url.protocol !== 'https:' || url.hostname.endsWith('.') || url.username || url.password || url.port || url.hash) throw new Error();
    } catch { throw new DomainValidationError('INVALID_SHOP_URL', '商铺地址必须是域名不带末尾点、无账号密码、端口和片段的 HTTPS 地址'); }
    if (protocol !== undefined && !platforms.some(item => item.id === protocol)) throw new DomainValidationError('INVALID_SHOP_PROTOCOL', '不支持此采集协议');
    if (apiKey) {
      validateCrawlKey(apiKey);
      if (protocol && protocol !== 'catalog-json-v1') throw new DomainValidationError('INVALID_CRAWL_KEY_PROTOCOL', '采集密钥仅适用于拾价标准 JSON 协议');
      protocol = 'catalog-json-v1';
    }
    const egresses = this.options.egresses ?? [{}];
    if (!egresses.length) throw new ServiceUnavailableException('未配置可用的商铺协议探测出口');
    let last: ProtocolDetection | undefined;
    for (const egress of egresses) {
      externalSignal?.throwIfAborted();
      const outcome = await this.probeViaEgress(url, protocol, egress, externalSignal, apiKey);
      last = outcome.result;
      if (last.status !== 'failed' || !outcome.retryEgress) return last;
    }
    return last!;
  }

  async resolveShopUrl(value: string): Promise<string> {
    const url = new URL(value);
    const adapter = platforms.find(item => item.hosts.includes(url.hostname));
    if (!adapter?.resolveShopUrl) return value;
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) {
      throw new DomainValidationError('INVALID_SHOP_URL', '商铺地址无效');
    }
    for (const egress of this.options.egresses ?? [{}]) {
      const outcome = await this.probeViaEgress(url, adapter.id, egress, undefined, undefined, adapter.resolveShopUrl);
      if (outcome.shopUrl) return outcome.shopUrl;
      if (!outcome.retryEgress) break;
    }
    throw new DomainValidationError('SHOP_IDENTITY_UNVERIFIED', '无法核实店铺身份，请稍后重试');
  }

  private async probeViaEgress(url: URL, protocol: string | undefined, egress: DetectionEgress, externalSignal?: AbortSignal,
    apiKey?: string, resolve?: PlatformAdapter['resolveShopUrl']): Promise<{ result: ProtocolDetection; retryEgress: boolean; shopUrl?: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('协议探测超时')), this.options.timeoutMs ?? 30_000);
    const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
    const result: ProtocolDetection = { status: 'unknown', protocol: null, products: [], candidates: [], attempts: [] };
    let merchantDenied = false;
    const createClient = (serverProxyUrl?: string, proxyDns?: boolean) => createQualityFetch(undefined, {
      serverProxyUrl, proxyDns, signal, reuseConnections: false, redirect: 'manual',
      fetchImpl: this.options.fetchImpl, lookup: this.options.lookup,
    });
    const fixed = this.options.pool ? undefined : await createClient(egress.proxyUrl, egress.proxyDns);
    const redirected = this.options.pool ? undefined : await createClient(egress.proxyUrl);
    const requestBudget = (protocol === undefined ? platforms.length : 1) * 12;
    let requests = 0, expectsHtml = false, mixedFormat = false, activeProtocol = '';
    const follow = createRedirectFetch(async (input, init, context) => {
      signal.throwIfAborted();
      const target = new URL(input);
      const requestSignal = init.signal ?? signal;
      const hosts = [context.sourceUrl.host];
      if (canonicalPlatformHost(target.host) !== canonicalPlatformHost(context.sourceUrl.host)) hosts.push(target.host);
      const admit = async (prepare?: PrepareHostSlot) => {
        for (const host of hosts) await this.options.limiter?.acquire(host, requestSignal, prepare);
      };
      for (let attempt = 0; ; attempt++) {
        if (++requests > requestBudget) throw new Error('协议探测请求超出范围');
        const lease = await this.options.pool?.acquire(requestSignal, undefined, admit);
        let client: Awaited<ReturnType<typeof createClient>> | undefined;
        try {
          if (!lease) await admit();
          requestSignal.throwIfAborted();
          client = lease?.proxyUrl ? await createClient(lease.proxyUrl) : context.redirected ? redirected : fixed;
          if (!client) throw new Error('未配置可用的商铺协议探测出口');
          let response: Response;
          try {
            response = await client.fetch(target, {
              ...init, redirect: 'manual', headers: mergeDefaultHeaders(init.headers, target),
            });
          } catch (error) {
            requestSignal.throwIfAborted();
            if (error instanceof Error && error.message === '检测请求不允许重定向') throw error;
            const status = transportDetails(error).proxyStatus;
            const proxyFailure = lease && (status === 407 || status === 429 || isProxyEndpointFailure(error));
            if (proxyFailure) lease.reportFailure(status === 407 ? 'authentication' : 'connection');
            if (attempt === 0 && (proxyFailure || retryProbe(url.hostname, error))) continue;
            throw new Error('接口连接失败，请检查代理出口或稍后重试', { cause: error });
          }
          const checked = await boundedResponse(response, requestSignal, this.options.maxResponseBytes);
          const retry = response.headers.get('retry-after');
          if (response.status === 429 || response.status >= 400 && retry) {
            merchantDenied = true;
            await Promise.all(hosts.map(host => this.options.limiter?.pause(host, retryAfterMs(retry))));
          }
          if (lease && response.status === 407) {
            lease.reportFailure('authentication');
            if (attempt === 0) continue;
          } else lease?.reportSuccess(response.status === 429);
          return checked;
        } finally {
          lease?.release();
          if (lease) await client?.close();
        }
      }
    }, undefined, this.options.redirectOrigins);
    const fetchImpl: typeof fetch = async (input, init) => {
      const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (target.origin !== url.origin && !(activeProtocol === 'catalog-json-v1' && target.href === FX_URL
        && !new Headers(init?.headers).has('authorization'))) throw new Error('协议探测请求超出范围');
      const response = await follow(target, { ...init, headers: mergeDefaultHeaders(init?.headers, target), signal });
      if (target.pathname === catalogPath && [401, 403, 429].includes(response.status)) {
        merchantDenied = true;
        await response.body?.cancel();
        throw new Error(response.status === 429 ? '商家限制采集频率，请稍后重试' : '商家拒绝采集，请确认密钥或授权');
      }
      const contentType = response.headers.get('content-type') ?? '';
      const html = expectsHtml || mixedFormat && new Headers(init?.headers).get('accept') === 'text/html';
      if ([404, 405].includes(response.status) || (response.ok && !contentType.includes(html ? 'html' : 'json'))) {
        await response.body?.cancel();
        throw new NotThisProtocol();
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error('接口请求失败'); }
      return response;
    };
    try {
      if (resolve) {
        try {
          const canonical = new URL(await resolve(new URL(url), fetchImpl));
          if (canonical.origin === url.origin && !canonical.username && !canonical.password && !canonical.hash) {
            return { result, retryEgress: false, shopUrl: canonical.href };
          }
        } catch { return { result, retryEgress: !merchantDenied }; }
        return { result, retryEgress: false };
      }
      const status = await probePlatforms(url, protocol, async adapter => {
        try {
          expectsHtml = adapter.responseFormat === 'html';
          mixedFormat = adapter.responseFormat === 'mixed';
          activeProtocol = adapter.id;
          signal.throwIfAborted();
          const products = await adapter.probe({ url: url.href, ...(apiKey ? { apiKey } : {}) }, fetchImpl);
          result.candidates.push({ protocol: adapter.id, name: adapter.name, products });
          result.attempts.push({ protocol: adapter.id, status: 'matched' });
          return 'matched';
        } catch (error) {
          externalSignal?.throwIfAborted();
          const message = error instanceof Error ? error.message : '';
          const reason = signal.aborted ? '接口请求超时，请稍后重试'
            : /redirect|重定向/i.test(message) ? '接口跳转校验失败'
            : ['接口响应超过大小限制', '接口请求失败', '接口连接失败，请检查代理出口或稍后重试',
              '商家限制采集频率，请稍后重试', '商家拒绝采集，请确认密钥或授权'].includes(message)
              ? message : '接口返回内容不符合协议';
          const outcome = error instanceof NotThisProtocol ? 'unknown' : 'failed';
          result.attempts.push({ protocol: adapter.id, status: outcome, reason });
          return merchantDenied ? 'denied' : outcome;
        }
      });
      result.status = status === 'denied' ? 'failed' : status;
      if (result.status === 'matched') {
        result.protocol = result.candidates[0]!.protocol;
        result.products = result.candidates[0]!.products;
      }
      return { result, retryEgress: !merchantDenied };
    } finally {
      clearTimeout(timeout);
      await Promise.allSettled([fixed?.close(), redirected?.close()]);
    }
  }

  async requireMatch(url: string, protocol?: string, apiKey?: string): Promise<string> {
    const result = await this.detect(url, protocol, undefined, apiKey);
    if (result.status !== 'matched' || !result.protocol) throw new DomainValidationError('SHOP_PROTOCOL_UNVERIFIED',
      result.status === 'ambiguous' ? '匹配多个采集协议，请手动选择并验证' : result.status === 'unknown' ? '未识别到支持的采集协议' : result.attempts.find(attempt => attempt.status === 'failed')?.reason ?? '协议验证失败，请稍后重新探测');
    return result.protocol;
  }
}
