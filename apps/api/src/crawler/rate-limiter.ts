import { sleep as defaultSleep } from '../common/sleep.js';
import { canonicalPlatformHost } from '../platforms/platform-host.js';

export interface HostRateLimitRedis {
  eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
}

type ClaimHostSlot = (host: string, intervalMs: number) => Promise<unknown>;
export type PrepareHostSlot = () => Promise<void | ClaimHostSlot>;

interface HostRateLimitStore {
  acquire: ClaimHostSlot;
  pause(host: string, delayMs: number): Promise<void>;
}

const CLAIM_HOST_SLOT = `local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local interval = tonumber(ARGV[1])
local next_start = tonumber(redis.call('GET', KEYS[1])) or 0
if next_start > now then return next_start - now end
redis.call('SET', KEYS[1], now + interval, 'PX', math.max(interval, 60000))
return 0`;

const PAUSE_HOST = `local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local until_at = math.max(tonumber(redis.call('GET', KEYS[1])) or 0, now + tonumber(ARGV[1]))
redis.call('SET', KEYS[1], until_at, 'PX', math.max(until_at - now, 60000))
redis.call('ZADD', KEYS[2], until_at, ARGV[2])
redis.call('PEXPIRE', KEYS[2], math.max(redis.call('PTTL', KEYS[2]), until_at - now + 60000))
return until_at`;

const HOST_PAUSES_KEY = 'crawler:host-pauses:v1';
const READ_HOST_PAUSES = `local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
return redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')`;

export async function readBlockedCrawlerHosts(redis?: HostRateLimitRedis): Promise<ReadonlyMap<string, number>> {
  if (!redis) return new Map();
  const rows = await redis.eval(READ_HOST_PAUSES, 1, HOST_PAUSES_KEY);
  if (!Array.isArray(rows) || rows.length % 2 !== 0) {
    throw new Error('invalid shared crawler pause state');
  }
  const hosts = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 2) {
    const host = rows[index], until = Number(rows[index + 1]);
    if (typeof host !== 'string' || !host || !Number.isSafeInteger(until) || until < 1) {
      throw new Error('invalid shared crawler pause state');
    }
    const canonical = canonicalPlatformHost(host);
    hosts.set(canonical, Math.max(until, hosts.get(canonical) ?? 0));
  }
  return hosts;
}

export function createSharedHostRateLimiter(
  intervals: ReadonlyMap<string, number>,
  redis?: HostRateLimitRedis,
  wait: typeof defaultSleep = defaultSleep,
): HostRateLimiter {
  const store = redis ? {
    acquire(host: string, intervalMs: number) {
      return redis.eval(CLAIM_HOST_SLOT, 1, `crawler:host-rate:v1:${host}`, String(intervalMs));
    },
    async pause(host: string, delayMs: number): Promise<void> {
      await redis.eval(PAUSE_HOST, 2, `crawler:host-rate:v1:${host}`, HOST_PAUSES_KEY, String(delayMs), host);
    },
  } : undefined;
  return new HostRateLimiter(intervals, Date.now, wait, store);
}

/** Serialize request starts per host with a minimum spacing (the hard anti-ban budget). */
export class HostRateLimiter {
  private readonly lastStartAt = new Map<string, number>();
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly pausedUntil = new Map<string, number>();

  constructor(
    private readonly minIntervalMs: ReadonlyMap<string, number>,
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: typeof defaultSleep = defaultSleep,
    private readonly store?: HostRateLimitStore,
  ) {}

  acquire(host: string, signal?: AbortSignal, prepare?: PrepareHostSlot): Promise<void> {
    host = canonicalPlatformHost(host);
    if (prepare) return this.wait(host, signal, prepare);
    const previous = this.tails.get(host) ?? Promise.resolve();
    const task = this.waitFor(previous, signal).then(() => this.wait(host, signal));
    this.tails.set(host, task.catch(() => {}));
    return task;
  }

  async pause(host: string, delayMs: number): Promise<void> {
    if (!Number.isSafeInteger(delayMs) || delayMs < 1) throw new Error('host pause must be a positive integer');
    host = canonicalPlatformHost(host);
    if (this.store) await this.store.pause(host, delayMs);
    else this.pausedUntil.set(host, Math.max(this.pausedUntil.get(host) ?? 0, this.now() + delayMs));
  }

  private async waitFor(previous: Promise<unknown>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!signal) { await previous; return; }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(signal.reason); };
      signal.addEventListener('abort', onAbort, { once: true });
      previous.then(() => { signal.removeEventListener('abort', onAbort); resolve(); }, reject);
      if (signal.aborted) onAbort();
    });
  }

  private async wait(host: string, signal?: AbortSignal, prepare?: PrepareHostSlot): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const claim = prepare && await prepare();
      signal?.throwIfAborted();
      const interval = this.minIntervalMs.get(host) ?? 1_000;
      if (claim && !this.store) {
        const pause = (this.pausedUntil.get(host) ?? 0) - this.now();
        if (pause > 0) { await this.sleep(pause, signal); continue; }
      }
      const acquire = claim || this.store?.acquire;
      if (acquire) {
        const delay = await acquire(host, interval);
        signal?.throwIfAborted();
        if (typeof delay !== 'number' || !Number.isSafeInteger(delay) || delay < 0) throw new Error('invalid shared crawler rate delay');
        if (delay === 0) return;
        await this.sleep(delay, signal);
        continue;
      }
      const last = this.lastStartAt.get(host);
      const next = Math.max(last === undefined ? 0 : last + interval, this.pausedUntil.get(host) ?? 0);
      const delay = Math.max(0, next - this.now());
      if (delay === 0) break;
      await this.sleep(delay, signal);
    }
    this.lastStartAt.set(host, this.now());
  }
}
