import { DomainValidationError } from '../common/errors.js';
import { encodeIdCursor, normalizePageRequest, type PageRequest } from '../common/pagination.js';
import { isAttributeJobType } from '../database/types.js';
import type { RedisTaskQueue } from './redis-task-queue.js';

export interface TaskQueueFilter extends PageRequest { status?: string; jobType?: string; scopeShopId?: bigint; totalOnly?: boolean }
type Task = NonNullable<Awaited<ReturnType<RedisTaskQueue['describe']>>>;

export function taskProgress(task: Task) {
  const total = task.productIds.length;
  const succeeded = Number(task.status === 'succeeded');
  const failed = Number(task.status === 'failed');
  const queued = Number(task.status === 'queued');
  const running = Number(task.status === 'running');
  const cancelled = Number(task.status === 'cancelled');
  const processed = task.finishedAt ? total : 0;
  const unknown = Number(task.reason === 'request_outcome_unknown');
  return { jobId: task.id, jobType: task.jobType, version: task.version, status: task.status,
    phase: task.finishedAt ? 'completed' : 'standardizing', total, processed, remaining: total - processed,
    percent: processed ? 100 : 0, rawProductCount: total, productCount: total, uniqueInputCount: total,
    error: task.reason || null, updatedAt: task.finishedAt ?? task.createdAt,
    batches: { total: 1, queued, running, succeeded, failed, cancelled },
    requests: { totalBatches: 1, queuedBatches: queued, runningBatches: running, succeededBatches: succeeded,
      failedBatches: failed, cancelledBatches: cancelled, confirmed: task.requests - unknown, unknown, budgetUsed: task.requests },
    publication: { totalUnits: 1, succeededUnits: succeeded, failedUnits: failed, cancelledUnits: cancelled,
      queuedUnits: queued, runningUnits: running, blockedUnits: 0, pendingMembers: total - processed, publishedMembers: succeeded * total },
  };
}

export async function readAiTaskQueue(queue: RedisTaskQueue | null, input: TaskQueueFilter) {
  const filter = input.status ?? 'unfinished';
  if (!['unfinished', 'attention', 'all'].includes(filter)) throw new DomainValidationError('INVALID_TASK_FILTER', '任务筛选无效');
  if (input.jobType && !isAttributeJobType(input.jobType) && !['identity','incremental','manual_full'].includes(input.jobType)) {
    throw new DomainValidationError('INVALID_TASK_TYPE','任务类型无效');
  }
  const { limit, afterId } = normalizePageRequest(input);
  const summary = { total: 0, unfinished: 0, attention: 0, queued: 0, running: 0, paused: 0, pendingProducts: 0, coveredProducts: 0, failedProducts: 0 };
  if (!queue) return { items: [], summary, nextCursor: null };
  const items = [];
  let past = afterId === undefined;
  let more = false;
  for await (const task of queue.tasks(filter === 'all')) {
    const identity = !isAttributeJobType(task.jobType);
    if (input.jobType === 'identity' ? !identity : input.jobType && input.jobType !== task.jobType) continue;
    if (input.scopeShopId && task.scopeShopId !== String(input.scopeShopId)) continue;
    const total = task.productIds.length;
    if (!task.finishedAt) { summary.unfinished++; summary.pendingProducts += total; }
    if (task.status === 'queued' || task.status === 'running' || task.status === 'paused') summary[task.status]++;
    if (task.status === 'failed') { summary.attention++; summary.failedProducts += total; }
    if (filter === 'unfinished' && task.finishedAt || filter === 'attention' && task.status !== 'failed') continue;
    summary.total++;
    summary.coveredProducts += total;
    if (!past) { past = String(afterId) === task.id; continue; }
    if (input.totalOnly) continue;
    if (items.length === limit) { more = true; continue; }
    const processed = task.finishedAt ? total : 0;
    items.push({ id: task.id, jobType: task.jobType, model: task.model, status: task.status, total, processed,
      remaining: total - processed, unclassified: 0, scopeShopId: task.scopeShopId ?? null, shopName: null,
      sourceFetchRunId: null, createdAt: task.createdAt, finishedAt: task.finishedAt });
  }
  return { items, summary, nextCursor: more ? encodeIdCursor(BigInt(items.at(-1)!.id)) : null };
}
