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

interface Capacity {
  available: number;
  readonly label?: string;
}

export interface ProxyPoolOptions {
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly dispatcherFactory?: (proxyUrl: string) => Dispatcher;
  readonly cooldownMs?: number;
  readonly capacity?: ReadonlyMap<string, Capacity>;
  readonly onEvent?: (event: { type: string; label?: string; endpoint: string; delayMs?: number }) => void;
}

export const isSocksProxy = (value: string | undefined): boolean => value?.startsWith('socks5://') ?? false;

interface PoolEntry {
  readonly capacity: Capacity;
  readonly proxyUrl: string;
  readonly dispatcher: Dispatcher;
  cooldownUntil: number;
  version: number;
  disabled: boolean;
}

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

export class ProxyPool {
  private readonly entries: PoolEntry[];
  private readonly directLease: ProxyLease = {
    proxyUrl: null, dispatcher: undefined,
    reportSuccess() {},
    reportFailure() {},
    release() {},
    isHealthy: () => true,
  };
  private cursor = -1; // 初始 -1：首个 acquire 从 entries[0] 开始轮转
  private readonly waiters = new Set<() => void>();
  private unavailableSince = 0;
  private unavailableUntil = 0;
  private unavailableMs = 0;
  private readonly counters = { proxy_cooldown_count: 0, proxy_auth_failure: 0 };

  constructor(
    proxyUrls: readonly string[],
    private readonly options: ProxyPoolOptions = {},
  ) {
    // Reuse entry health and dispatchers, but never a crawler's proxy tunnel.
    const factory = options.dispatcherFactory ?? (url => createDispatcher(url, { reuseConnections: false }));
    this.entries = proxyUrls.map(url => ({
      proxyUrl: url, dispatcher: factory(url), capacity: options.capacity?.get(url) ?? { available: Infinity },
      cooldownUntil: 0, version: 0, disabled: false,
    }));
  }

  async close(): Promise<void> {
    await Promise.all(this.entries.map(entry => entry.dispatcher.close()));
  }

  async acquire(signal?: AbortSignal, preferredProxyUrl?: string | null, admit?: (prepare?: PrepareHostSlot) => Promise<void>,
    acceptProxy?: (url: string) => boolean, _platformId?: string): Promise<ProxyLease> {
    signal?.throwIfAborted();
    const eligible = this.entries.filter(entry => !acceptProxy || acceptProxy(entry.proxyUrl));
    if (acceptProxy && !eligible.length) throw new Error('未配置符合出口策略的代理');
    if (this.entries.length === 0) {
      await admit?.();
      signal?.throwIfAborted();
      return this.directLease;
    }
    acquisition: for (;;) {
      signal?.throwIfAborted();
      const preferred = this.entries.findIndex(entry => entry.proxyUrl === preferredProxyUrl);
      const start = preferred >= 0 ? preferred : (this.cursor + 1) % this.entries.length;
      for (let index = 0; index < this.entries.length; index += 1) {
        const position = (start + index) % this.entries.length;
        const entry = this.entries[position]!;
        if (acceptProxy && !acceptProxy(entry.proxyUrl)) continue;
        if (!this.ready(entry)) continue;
        if (admit) {
          await admit();
          signal?.throwIfAborted();
          if (!this.ready(entry)) continue acquisition;
        }
        this.cursor = position;
        return this.leaseFor(entry, signal);
      }
      if (eligible.every(entry => entry.disabled)) throw new ProxyAuthenticationError();
      const wakeAt = Math.min(...eligible.filter(entry => !entry.disabled && entry.capacity.available > 0)
        .map(entry => entry.cooldownUntil));
      await this.waitForChange(Number.isFinite(wakeAt) ? Math.max(1, wakeAt - this.now()) : undefined, signal);
    }
  }

  private ready(entry: PoolEntry): boolean {
    return entry.capacity.available > 0 && !entry.disabled && entry.cooldownUntil <= this.now();
  }

  hasReadyEndpoint(proxyUrl?: string, _platformId?: string): boolean {
    return this.entries.length === 0
      || this.entries.some(entry => (!proxyUrl || entry.proxyUrl === proxyUrl) && this.ready(entry));
  }

  snapshot(): Readonly<Record<string, number>> {
    const current = Math.max(0, Math.min(this.unavailableUntil, this.now()) - this.unavailableSince);
    return { ...this.counters, proxy_unavailable_ms: this.unavailableMs + current };
  }

  private leaseFor(entry: PoolEntry, signal?: AbortSignal): ProxyLease {
    entry.capacity.available--;
    const version = entry.version;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', release);
      entry.capacity.available++;
      for (const wake of [...this.waiters]) wake();
    };
    signal?.addEventListener('abort', release, { once: true });
    return {
      proxyUrl: entry.proxyUrl,
      dispatcher: entry.dispatcher,
      reportSuccess: release,
      reportFailure: (kind) => {
        if (released || entry.version !== version) return release();
        entry.version += 1;
        if (kind === 'authentication') {
          entry.disabled = true;
          this.counters.proxy_auth_failure++;
          this.emit(entry, 'authentication_failed');
        } else {
          const delayMs = this.options.cooldownMs ?? 5_000;
          entry.cooldownUntil = this.now() + delayMs;
          this.counters.proxy_cooldown_count++;
          this.emit(entry, 'cooldown', delayMs);
        }
        const until = Math.min(...this.entries.filter(item => !item.disabled).map(item => item.cooldownUntil));
        const now = this.now();
        if (until > now) {
          if (now >= this.unavailableUntil) {
            this.unavailableMs += this.unavailableUntil - this.unavailableSince;
            this.unavailableSince = now;
          }
          this.unavailableUntil = until;
        }
        release();
      },
      release,
      isHealthy: () => !released && !entry.disabled && entry.version === version && entry.cooldownUntil <= this.now(),
    };
  }

  private emit(entry: PoolEntry, type: string, delayMs?: number): void {
    const url = new URL(entry.proxyUrl);
    this.options.onEvent?.({ type, endpoint: `${url.protocol}//${url.host}`,
      ...(entry.capacity.label && { label: entry.capacity.label }), ...(delayMs === undefined ? {} : { delayMs }) });
  }

  private waitForChange(delayMs: number | undefined, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const timer = new AbortController();
      const finish = (error?: unknown) => {
        this.waiters.delete(wake);
        signal?.removeEventListener('abort', abort);
        timer.abort();
        if (error !== undefined) reject(error); else resolve();
      };
      const wake = () => finish();
      const abort = () => finish(signal!.reason);
      this.waiters.add(wake);
      signal?.addEventListener('abort', abort, { once: true });
      if (delayMs !== undefined) void (this.options.sleep ?? sleep)(delayMs, timer.signal).then(wake, error => {
        if (!timer.signal.aborted) finish(error);
      });
      if (signal?.aborted) abort();
    });
  }

  private now(): number {
    return (this.options.now ?? (() => Date.now()))();
  }
}
