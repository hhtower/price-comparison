import fs from 'node:fs';
import path from 'node:path';
import { readProxySettings } from '../crawler/proxy-settings.js';
import type { CrawlerRedisClient } from '../crawler/crawler-redis.module.js';
import type { ProxyPool } from '../crawler/proxy-pool.js';
import { canonicalPlatformHost } from '../platforms/platform-host.js';

function findProjectEnvFile(startDirectory: string = process.cwd()): string | undefined {
  let directory = path.resolve(startDirectory);
  for (;;) {
    const candidate = path.join(directory, '.env');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

export const loadedEnvFile = findProjectEnvFile();

function positiveEnv(name: string, fallback: number, environment: NodeJS.ProcessEnv): number {
  const raw = environment[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

export function readAccountPasswordMinLength(environment: NodeJS.ProcessEnv = process.env): number {
  const minimum = positiveEnv('ACCOUNT_PASSWORD_MIN_LENGTH', 8, environment);
  if (minimum < 8 || minimum > 128) throw new Error('ACCOUNT_PASSWORD_MIN_LENGTH must be between 8 and 128');
  return minimum;
}

export function readAiBatchLimits(environment: NodeJS.ProcessEnv = process.env) {
  return {
    maxItems: positiveEnv('AI_BATCH_MAX_ITEMS', 32, environment),
    maxInputBytes: positiveEnv('AI_BATCH_MAX_INPUT_BYTES', 24_576, environment),
    maxInputTokens: positiveEnv('AI_BATCH_MAX_INPUT_TOKENS', 6_000, environment),
  };
}

export const DEFAULT_CRAWLER_TARGET_INTERVAL_MS = 3_600_000;

const DEFAULT_CRAWLER_HOST_MIN_INTERVAL_MS: Readonly<Record<string, number>> = {
  'wzyp.cn': 500,
  'www.16688.store': 1_000,
  'catfk.com': 10_000,
  'ldxp.cn': 1_000,
  'www.ldxp.cn': 1_000,
  'pay.ldxp.cn': 1_000,
  'pay.qxvx.cn': 1_000,
};

export interface CrawlerConfig {
  readonly proxies: readonly string[];
  readonly requireDetectionProxy?: boolean;
  readonly createDetectionPool?: (redis?: CrawlerRedisClient) => Pick<ProxyPool, 'acquire' | 'close'>;
  readonly publicProxyUrl?: string;
  readonly selfHostedProxyUrl?: string;
  readonly targetIntervalMs: number;
  readonly hostMinIntervalMs: ReadonlyMap<string, number>;
  readonly concurrency: number;
  readonly hostConcurrency: number;
}

function assertProxyUrl(name: string, value: string): void {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error(`${name} contains invalid URL`); }
  if (!['http:', 'https:', 'socks5:'].includes(parsed.protocol)) {
    throw new Error(`${name} unsupported protocol`);
  }
}

export function readCrawlerConfig(environment: NodeJS.ProcessEnv = process.env): CrawlerConfig {
  const targetIntervalMs = positiveEnv('CRAWLER_TARGET_INTERVAL_MS', DEFAULT_CRAWLER_TARGET_INTERVAL_MS, environment);
  const settings = readProxySettings(environment);
  for (const proxy of settings.proxies) assertProxyUrl('CRAWLER_PROXIES', proxy);
  const selfHostedProxyUrl = environment.CRAWLER_SELFHOSTED_PROXY_URL?.trim() || undefined;
  if (selfHostedProxyUrl !== undefined) assertProxyUrl('CRAWLER_SELFHOSTED_PROXY_URL', selfHostedProxyUrl);
  const hostMinIntervalMs = new Map<string, number>(Object.entries(DEFAULT_CRAWLER_HOST_MIN_INTERVAL_MS));
  const rawHosts = environment.CRAWLER_HOST_MIN_INTERVAL_MS?.trim() ?? '';
  if (rawHosts) {
    const overrides = new Map<string, number>();
    for (const entry of rawHosts.split(',').map(item => item.trim()).filter(Boolean)) {
      const match = /^(.+):(\d+)$/.exec(entry);
      if (!match) throw new Error(`CRAWLER_HOST_MIN_INTERVAL_MS invalid entry: ${entry}`);
      const interval = Number(match[2]);
      if (!Number.isSafeInteger(interval) || interval < 1) throw new Error('CRAWLER_HOST_MIN_INTERVAL_MS must contain positive integer intervals');
      const host = canonicalPlatformHost(match[1]!);
      overrides.set(host, Math.max(interval, overrides.get(host) ?? 0));
    }
    for (const [host, interval] of overrides) hostMinIntervalMs.set(host, interval);
  }
  return {
    ...settings,
    selfHostedProxyUrl,
    targetIntervalMs,
    hostMinIntervalMs,
    concurrency: positiveEnv('CRAWLER_CONCURRENCY', 2, environment),
    hostConcurrency: positiveEnv('CRAWLER_HOST_CONCURRENCY', 2, environment),
  };
}

export function loadEnvironment(): void {
  if (process.env.NODE_ENV === 'test' || !loadedEnvFile) return;
  process.loadEnvFile(loadedEnvFile);
}

loadEnvironment();
