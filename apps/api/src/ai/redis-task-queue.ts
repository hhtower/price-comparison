import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { ClaimedJob, FailOptions, QueueKind, QueueName } from '../jobs/jobs.repository.js';
import type { WorkerRuntimeService } from '../workers/worker-runtime.js';

export async function connectTaskRedis(environment: NodeJS.ProcessEnv = process.env) {
  const url = environment.AI_TASK_REDIS_URL?.trim();
  if (!url || !/^rediss?:\/\//iu.test(url) || url === environment.REDIS_URL?.trim()) throw new Error('Dedicated AI_TASK_REDIS_URL required');
  const client = new Redis(url, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
  try {
    await client.connect();
    for (const [name, expected] of [['appendonly', 'no'], ['save', ''], ['maxmemory-policy', 'noeviction']] as const) {
      const config = await client.config('GET', name) as string[];
      if (config[1] !== expected) throw new Error(`Unsafe AI task Redis configuration: ${name}`);
    }
    return client;
  } catch (error) {
    client.disconnect();
    throw error;
  }
}

const common = `
local base = KEYS[1]
local ready, timed = base..'ready', base..'timed'
local clock = redis.call('TIME')
local now = clock[1]*1000 + math.floor(clock[2]/1000)
local function task(id) return base..'task:'..id end
local function schedule(id, delay)
  local key = task(id)
  redis.call('ZREM', timed, id)
  redis.call('HDEL', key, 'worker', 'token')
  if delay > 0 then
    redis.call('HSET', key, 'status', 'delayed')
    redis.call('ZADD', timed, now+delay, id)
  else
    redis.call('HSET', key, 'status', 'queued')
    redis.call('ZADD', ready, -tonumber(redis.call('HGET', key, 'priority')), id)
  end
end
local function finish(id, status, reason)
  local key = task(id)
  redis.call('ZREM', ready, id)
  redis.call('ZREM', timed, id)
  redis.call('DEL', base..'active:'..redis.call('HGET', key, 'digest'))
  redis.call('HDEL', key, 'worker', 'token', 'reserved', 'confirmed', 'payload', 'diagnostic')
  redis.call('HSET', key, 'status', status, 'finished', now, 'reason', reason)
  redis.call('EXPIRE', key, 7*86400)
end`;

const enqueue = common + `
local id, digest, priority, delay, payload, budget = unpack(ARGV)
local active = base..'active:'..digest
local existing = redis.call('GET', active)
if existing then return existing end
local key = task(id)
if redis.call('EXISTS', key) == 1 then return redis.error_reply('Task ID collision') end
redis.call('HSET', key, 'digest', digest, 'priority', priority, 'payload', payload, 'created', now,
  'step', 'request', 'attempts', 0, 'used', 0, 'budget', budget, 'requests', 0)
redis.call('SET', active, id)
schedule(id, tonumber(delay))
return id`;

const claim = common + `
local worker, token, lease, limit = unpack(ARGV)
for _, id in ipairs(redis.call('ZRANGEBYSCORE', timed, '-inf', now, 'LIMIT', 0, 128)) do
  if redis.call('HEXISTS', task(id), 'reserved') == 1 then
    finish(id, 'failed', 'request_outcome_unknown')
  elseif redis.call('HEXISTS', task(id), 'confirmed') == 1 then
    finish(id, 'failed', 'result_not_saved')
  else
    schedule(id, 0)
  end
end
local result = {}
for _, id in ipairs(redis.call('ZRANGE', ready, 0, tonumber(limit)-1)) do
  local key = task(id)
  local expiry = now + tonumber(lease)
  redis.call('ZREM', ready, id)
  redis.call('ZADD', timed, expiry, id)
  redis.call('HSET', key, 'status', 'running', 'worker', worker, 'token', token..id)
  local attempts = redis.call('HINCRBY', key, 'attempts', 1)
  local fields = redis.call('HMGET', key, 'step', 'payload', 'used', 'budget', 'diagnostic')
  table.insert(result, {id, attempts, expiry, unpack(fields)})
end
return result`;

const change = common + `
local id, action, worker, token, value, extra, detail = unpack(ARGV)
local key = task(id)
local status = redis.call('HGET', key, 'status')
if not status or redis.call('HEXISTS', key, 'finished') == 1 then return 0 end
if action == 'cancel' then
  finish(id, 'cancelled', '')
  return 1
elseif action == 'pause' then
  if status ~= 'queued' and status ~= 'delayed' then return 0 end
  redis.call('HSET', key, 'status', 'paused', 'due', redis.call('ZSCORE', timed, id) or now)
  redis.call('ZREM', ready, id)
  redis.call('ZREM', timed, id)
  return 1
elseif action == 'resume' then
  if status ~= 'paused' then return 0 end
  schedule(id, tonumber(redis.call('HGET', key, 'due'))-now)
  return 1
end
if status ~= 'running' or redis.call('HGET', key, 'worker') ~= worker or redis.call('HGET', key, 'token') ~= token
    or tonumber(redis.call('ZSCORE', timed, id) or 0) <= now then return 0 end
local reserved = redis.call('HEXISTS', key, 'reserved') == 1
local used = tonumber(redis.call('HGET', key, 'used'))
local budget = tonumber(redis.call('HGET', key, 'budget'))
local step = redis.call('HGET', key, 'step')
if action == 'heartbeat' then
  redis.call('ZADD', timed, now+tonumber(value), id)
elseif action == 'reserve' then
  if reserved or step ~= 'request' or used >= budget then return 0 end
  redis.call('HINCRBY', key, 'used', 1)
  redis.call('HINCRBY', key, 'requests', 1)
  redis.call('HSET', key, 'reserved', 1)
elseif action == 'confirmed' then
  if not reserved then return 0 end
  redis.call('HDEL', key, 'reserved')
  redis.call('HSET', key, 'diagnostic', value, 'confirmed', 1)
elseif action == 'advance' then
  if not reserved or step ~= 'request' then return 0 end
  redis.call('HDEL', key, 'reserved', 'diagnostic')
  redis.call('HSET', key, 'step', extra, 'payload', value, 'used', 0, 'attempts', 0, 'budget', detail)
  schedule(id, 0)
elseif action == 'complete' then
  if step ~= 'publish' then return 0 end
  finish(id, 'succeeded', '')
elseif action == 'fail' or action == 'requeue' then
  local confirmed = redis.call('HDEL', key, 'confirmed') == 1
  if reserved then finish(id, 'failed', 'request_outcome_unknown')
  elseif confirmed and action == 'requeue' then finish(id, 'failed', 'result_not_saved')
  elseif (action == 'requeue' or extra == 'retry') and (step == 'publish' or used < budget) then
    schedule(id, tonumber(value))
  else finish(id, 'failed', detail) end
else return 0 end
return 1`;

function integer(value: number, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error('Invalid task parameter');
  return String(value);
}

export class RedisTaskQueue implements WorkerRuntimeService {
  constructor(private readonly redis: Redis, private readonly prefix = 'ai:tasks:') {}

  async enqueue(payload: string, options: { priority?: number; delayMs?: number; budget?: number } = {}) {
    const id = (randomBytes(8).readBigUInt64BE() & 0x7fffffffffffffffn) || 1n;
    const digest = createHash('sha256').update(payload).digest('hex');
    return BigInt(await this.redis.eval(enqueue, 1, this.prefix, String(id), digest, integer(options.priority ?? 0),
      integer(options.delayMs ?? 0), payload, integer(options.budget ?? 2, 1)) as string);
  }

  async claimAvailable(queue: QueueName, worker: string, limit: number, lease = 30_000): Promise<ClaimedJob[]> {
    if (queue !== 'ai_standardization' || !worker.trim()) throw new Error('Invalid AI consumer');
    const token = randomUUID();
    const rows = await this.redis.eval(claim, 1, this.prefix, worker, token, integer(lease, 1), integer(Math.min(limit, 128), 1)) as
      Array<[string, number, number, string, string, string, string, string | null]>;
    return rows.map(([id, attempts, expiry, step, payload, used, budget, diagnostic]) => ({
      kind: 'ai_batch', id: BigInt(id), attempts: BigInt(attempts), claimed_by: worker, lease_until: new Date(expiry),
      row: { job_id: id, step, payload, claim_token: token + id, request_budget_used: Number(used),
        request_budget_limit: Number(budget), confirmed_requests: Number(used), unknown_requests: 0,
        response_diagnostic: diagnostic ? JSON.parse(diagnostic) : null },
    }));
  }

  async claimNext(kind: QueueKind, worker: string, lease: number) {
    if (kind !== 'ai_batch') throw new Error('Invalid AI consumer');
    return (await this.claimAvailable('ai_standardization', worker, 1, lease))[0] ?? null;
  }

  queueDepth() { return this.redis.zcard(this.prefix + 'ready'); }

  async status(id: bigint) {
    const [status, reason, requests] = await this.redis.hmget(`${this.prefix}task:${id}`, 'status', 'reason', 'requests');
    return status ? { status, reason, requests: Number(requests) } : null;
  }

  async control(id: bigint, action: 'cancel' | 'pause' | 'resume') {
    return await this.redis.eval(change, 1, this.prefix, String(id), action) === 1;
  }

  private async update(id: bigint, action: string, worker: string, token?: string, ...args: string[]) {
    if (!token || await this.redis.eval(change, 1, this.prefix, String(id), action, worker, token, ...args) !== 1) {
      throw new Error('AI task lease expired or invalid transition');
    }
  }

  reserve(job: ClaimedJob) {
    return this.update(job.id, 'reserve', job.claimed_by, String(job.row.claim_token));
  }

  confirmedFailure(job: ClaimedJob, diagnostic: unknown) {
    return this.update(job.id, 'confirmed', job.claimed_by, String(job.row.claim_token), JSON.stringify(diagnostic ?? null));
  }

  advance(job: ClaimedJob, step: 'request' | 'publish', payload: string, budget = 2) {
    return this.update(job.id, 'advance', job.claimed_by, String(job.row.claim_token), payload, step, integer(budget, 1));
  }

  heartbeat(_kind: QueueKind, id: bigint, worker: string, lease = 30_000, token?: string) {
    return this.update(id, 'heartbeat', worker, token, integer(lease, 1));
  }

  complete(_kind: QueueKind, id: bigint, worker: string, token?: string) {
    return this.update(id, 'complete', worker, token);
  }

  fail(_kind: QueueKind, id: bigint, worker: string, message: string, options: FailOptions = {}) {
    return this.update(id, 'fail', worker, options.claimToken, integer(options.backoffMs ?? 0),
      options.retry ? 'retry' : '', options.retryClass ?? message.slice(0, 256));
  }

  requeue(_kind: QueueKind, id: bigint, worker: string, delay = 0, token?: string) {
    return this.update(id, 'requeue', worker, token, integer(delay), '', 'request_budget_exhausted');
  }
}
