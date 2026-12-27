import { sleep as defaultSleep } from '../common/sleep.js';
import { canonicalPlatformHost } from '#source-hosts';

export interface HostRateLimitRedis {
  eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
}

type ClaimHostSlot = (host: string, intervalMs: number) => Promise<unknown>;
export type PrepareHostSlot = () => Promise<void | ClaimHostSlot>;

interface HostRateLimitStore {
  acquire: ClaimHostSlot;
  pause(host: string, delayMs: number): Promise<void>;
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
