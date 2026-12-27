import { ProxyAgent, type Dispatcher } from 'undici';
import { socksDispatcher } from 'fetch-socks';
import { sleep } from '../common/sleep.js';
import { proxyClientFactory } from '../common/proxy-client.js';
import type { PrepareHostSlot } from './rate-limiter.js';

export type ProxyFailureKind = 'connection' | 'authentication';

export class ProxyAuthenticationError extends Error {
  readonly retryClass = 'configuration';
  readonly retryable = false;
  constructor() {
    super('crawler proxy authentication failed (HTTP 407); check credentials or whitelist');
    this.name = 'ProxyAuthenticationError';
  }
}

export interface ProxyLease {
  readonly proxyUrl: string | null;      // null = 直连
  readonly dispatcher: Dispatcher | undefined;
  pauseTarget?(host: string, delayMs: number): Promise<void>;
  reportSuccess(blocked?: boolean, status?: number): void;
  reportFailure(kind: ProxyFailureKind): void;
  release(): void;
  isHealthy(): boolean;
}

export const isSocksProxy = (value: string | undefined): boolean => value?.startsWith('socks5://') ?? false;

/**
 * 混合协议派发器工厂：SOCKS5 代理走 fetch-socks，其余走 undici ProxyAgent。
 */
export function createDispatcher(proxyUrl: string, { reuseConnections = true }: { reuseConnections?: boolean } = {}): Dispatcher {
  const connectionOptions = reuseConnections ? {} : { pipelining: 0, allowH2: false };
  if (!isSocksProxy(proxyUrl)) return new ProxyAgent({ uri: proxyUrl, proxyTunnel: true, clientFactory: proxyClientFactory, ...connectionOptions });
  const url = new URL(proxyUrl);
  return socksDispatcher({
    host: url.hostname,
    port: Number(url.port) || 1080,
    type: 5,
    ...(url.username ? { userId: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  }, { ...connectionOptions, connect: { allowH2: reuseConnections } });
}

export interface ProxyPool {
  acquire(signal?: AbortSignal, preferredProxyUrl?: string | null, admit?: (prepare?: PrepareHostSlot) => Promise<void>,
    acceptProxy?: (url: string) => boolean, platformId?: string): Promise<ProxyLease>;
  close(): Promise<void>;
  snapshot(): Readonly<Record<string, number>>;
}

export class FixedProxy implements ProxyPool {
  private readonly dispatcher?: Dispatcher;
  private retryAt = 0;
  private failures = 0;
  private disabled = false;
  private unavailableSince = 0;
  private unavailableMs = 0;

  constructor(private readonly url?: string, private readonly options: {
    now?: () => number;
    sleep?: typeof sleep;
    dispatcherFactory?: (url: string) => Dispatcher;
  } = {}) {
    if (url) this.dispatcher = options.dispatcherFactory?.(url) ?? createDispatcher(url, { reuseConnections: false });
  }

  async close(): Promise<void> { await this.dispatcher?.close(); }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  ready(): boolean { return !this.disabled && this.now() >= this.retryAt; }

  snapshot(): Readonly<Record<string, number>> {
    const elapsed = Math.min(this.now(), this.retryAt) - this.unavailableSince;
    return { proxy_auth_failure: Number(this.disabled), proxy_cooldown_count: this.failures,
      proxy_unavailable_ms: this.unavailableMs + Math.max(0, elapsed) };
  }

  async acquire(signal?: AbortSignal, _preferred?: string | null, admit?: () => Promise<void>,
    acceptProxy?: (url: string) => boolean): Promise<ProxyLease> {
    signal?.throwIfAborted();
    if (acceptProxy && (!this.url || !acceptProxy(this.url))) throw new Error('No matching proxy configured');
    do {
      if (this.disabled) throw new ProxyAuthenticationError();
      const delay = this.retryAt - this.now();
      if (delay > 0) await (this.options.sleep ?? sleep)(delay, signal);
      signal?.throwIfAborted();
      if (this.ready()) await admit?.();
      signal?.throwIfAborted();
    } while (!this.ready());
    let released = false;
    const release = () => { released = true; };
    return {
      proxyUrl: this.url ?? null, dispatcher: this.dispatcher,
      isHealthy: () => !released && !signal?.aborted && this.ready(),
      reportSuccess: release, release,
      reportFailure: kind => {
        if (released || signal?.aborted || !this.url || this.disabled) return;
        release();
        const now = this.now();
        if (this.retryAt <= now) {
          this.unavailableMs += this.retryAt - this.unavailableSince;
          this.unavailableSince = now;
          if (kind === 'connection') this.failures++;
          this.retryAt = now + 5_000;
        }
        if (kind === 'authentication') {
          this.disabled = true;
          this.retryAt = Infinity;
        }
      },
    };
  }
}
