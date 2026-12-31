import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AiRepository } from './ai.repository.js';
import { isCurrentPipeline, taskExecutionVersions } from './pipeline-versions.js';
import type { AiConcurrencyCoordinator } from './ai-concurrency.js';
import type { ParsedStandardizationResponse } from './ai.schemas.js';
import { classifyProviderFailure, createOpenAiModelCall } from './ai.worker.js';
import { RedisTaskQueue } from './redis-task-queue.js';
import { advanceAttributes, attributeModel, restoreAttributes, type AttributeTask } from './redis-attributes.js';
import type { ClaimedJob } from '../jobs/jobs.repository.js';
import type { StandardizationModelCall } from './ai.worker.js';
import { reviewRequestBudget } from './review-workflow.js';
import { validateStandardizationEvidence } from './standardization-evidence.js';
import { needsStandardizationRepair, planStandardizationRepairs } from './standardization-repair.js';
import { readStandardizationRequestLimits, type StandardizationRequest } from './standardization-request.js';
import { isReviewableStandardizationDecision, planStandardizationReviewRequests } from './standardization-review-request.js';
import { WorkerRuntime, type WorkerLogger } from '../workers/worker-runtime.js';

export interface IdentityVersion {
  id: string;
  contentVersion: string;
  fingerprint: string;
  revision: string;
  displayRevision: string;
  retryOf?: string;
}

interface RequestStep {
  stage: 'generate' | 'repair' | 'review';
  request: StandardizationRequest;
  proposals?: ParsedStandardizationResponse;
  reviewRepairRound?: number;
}

export interface IdentityResult {
  request: StandardizationRequest;
  decision: ParsedStandardizationResponse;
}

interface IdentityTask {
  pipeline: Record<string, string>;
  versions: IdentityVersion[];
  pending: RequestStep[];
  results: IdentityResult[];
}

export function encode(task: IdentityTask | AttributeTask) {
  return JSON.stringify(task, (_key, value) => typeof value === 'bigint' ? String(value) : value);
}

function decode(payload: unknown) {
  const task: IdentityTask | AttributeTask = JSON.parse(String(payload));
  if ('attribute' in task) return restoreAttributes(task);
  if (!isCurrentPipeline(task.pipeline, 'incremental')) throw new Error('Obsolete identity task');
  for (const part of [...task.pending, ...task.results]) {
    part.request = { ...part.request, inputs: part.request.inputs.map(input => ({ ...input, productId: BigInt(input.productId) })) };
  }
  return task;
}

export function identityKey(version: IdentityVersion) {
  return `identity:${version.id}:${version.contentVersion}:${version.revision}:${version.displayRevision}:${version.fingerprint}:${version.retryOf ?? ''}`;
}

export function enqueueIdentity(queue: RedisTaskQueue, request: StandardizationRequest, versions: IdentityVersion[], priority = 50, scopeShopId?: string) {
  const ids = new Set(versions.map(version => version.id));
  if (!ids.size || ids.size !== versions.length || request.inputs.length !== ids.size ||
    request.inputs.some(input => !ids.delete(String(input.productId)))) throw new Error('Invalid task version snapshot');
  return queue.enqueue(encode({ pipeline: taskExecutionVersions('incremental'), versions,
    pending: [{ stage: 'generate', request }], results: [] }), { priority, members: versions.map(identityKey),
    metadata: { jobType: 'incremental', model: request.model, productIds: versions.map(version => version.id), scopeShopId } });
}

function validateResult({ request, decision }: IdentityResult) {
  if (decision.missingIds.length) throw new Error('Incomplete identity decisions');
  validateStandardizationEvidence(decision, request.inputs.map(input => ({
    id: String(input.productId), payload: input.payload, candidateStandardProductIds: input.candidateStandardProductIds,
  })), request.candidates);
}

interface Options {
  queue: RedisTaskQueue;
  concurrency: number;
  aiCoordinator: AiConcurrencyCoordinator;
  catalog: () => Promise<Parameters<typeof planStandardizationRepairs>[2]>;
  publish: (versions: IdentityVersion[], results: IdentityResult[], signal: AbortSignal, id: bigint) => Promise<void>;
  publishAttributes?: (task: AttributeTask, signal: AbortSignal, id: bigint) => Promise<void>;
  environment?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  logger?: WorkerLogger;
}

export function createRedisIdentityWorker(options: Options) {
  const { queue, concurrency, aiCoordinator, logger } = options;
  const limits = readStandardizationRequestLimits(options.environment);
  async function requestModel(model: StandardizationModelCall, job: ClaimedJob, signal: AbortSignal) {
    const execute = await model.prepare!(job, signal);
    signal.throwIfAborted();
    await queue.reserve(job);
    try {
      signal.throwIfAborted();
      return await execute();
    } catch (error) {
      const failure = classifyProviderFailure(error);
      if (failure.requestOutcome === 'confirmed') await queue.confirmedFailure(job, failure.responseMetadata?.responseDiagnostic);
      throw failure;
    }
  }
  return new WorkerRuntime({
    service: queue, kind: 'ai_batch', workerId: `identity-${randomUUID()}`, concurrency, aiCoordinator,
    aiConcurrency: concurrency, aiStage: 'standardization', logger, refillOnCompletion: true,
    usesAiLease: job => job.row.step === 'request',
    handler: async (job, signal) => {
      const task = decode(job.row.payload);
      if ('attribute' in task) {
        if (!options.publishAttributes) throw new Error('Attribute publisher required');
        if (job.row.step === 'publish') {
          signal.throwIfAborted();
          await options.publishAttributes(task, signal, job.id);
          return;
        }
        const response = await requestModel(attributeModel(task, job, options), job, signal);
        if (!response.tagExtractionItems?.length) throw new Error('Missing attribute response');
        const next = advanceAttributes(task, response.tagExtractionItems);
        signal.throwIfAborted();
        await queue.advance(job, next, encode(task), task.previousDecisions ? 1 : 2);
        return 'checkpointed' as const;
      }
      if (job.row.step === 'publish') {
        const ids = new Set(task.versions.map(version => version.id));
        for (const result of task.results) {
          validateResult(result);
          if (result.decision.items.some(item => !ids.delete(item.id) ||
            (isReviewableStandardizationDecision(item) && !item.review))) throw new Error('Unreviewed or duplicate decision');
        }
        if (ids.size || task.pending.length) throw new Error('Incomplete publication');
        signal.throwIfAborted();
        await options.publish(task.versions, task.results, signal, job.id);
        return;
      }
      const current = task.pending.shift();
      if (!current) throw new Error('Missing identity step');
      const { request, stage, proposals } = current;
      const model = createOpenAiModelCall({ getBatchRequest: async () => ({ ...request, stage, jobId: job.id, proposals }) },
        options.environment, options.fetchImpl, logger);
      const response = await requestModel(model, job, signal);
      const decision = { items: response.items, missingIds: response.missingIds };
      validateResult({ request, decision });
      if (stage !== 'review' && decision.items.some(isReviewableStandardizationDecision)) {
        const groups = planStandardizationReviewRequests(request, decision, limits);
        task.pending.unshift(...groups.map(group => ({ stage: 'review' as const, request: group.request,
          proposals: group.proposals, reviewRepairRound: current.reviewRepairRound })));
      } else {
        const repairs = stage === 'review' && !current.reviewRepairRound && decision.items.some(needsStandardizationRepair)
          ? planStandardizationRepairs(request, decision.items, await options.catalog(), limits) : [];
        const retryIds = new Set(repairs.flatMap(group => group.request.inputs.map(input => String(input.productId))));
        task.pending.unshift(...repairs.map(group => ({ stage: 'repair' as const, request: group.request, reviewRepairRound: 1 })));
        const items = decision.items.filter(item => !retryIds.has(item.id));
        if (items.length) task.results.push({ decision: { items, missingIds: [] }, request: {
          ...request, inputs: request.inputs.filter(input => !retryIds.has(String(input.productId))),
        } });
      }
      signal.throwIfAborted();
      const next = task.pending[0];
      await queue.advance(job, next ? 'request' : 'publish', encode(task), next ? reviewRequestBudget(next) : 1);
      return 'checkpointed' as const;
    },
  });
}

export async function runIdentityBackfill(repository: AiRepository, options: Omit<Options, 'catalog' | 'publish'>, signal: AbortSignal) {
  const model = (options.environment ?? process.env).AI_MODEL?.trim();
  if (!model) throw new Error('AI_MODEL is required');
  const worker = createRedisIdentityWorker({ ...options,
    catalog: async () => (await repository.loadCandidateCatalog()).index,
    publish: async (versions, results, abort, id) => {
      await repository.publishMissingIdentities(versions, results, abort, id);
      await repository.planAttributes(options.queue, model, versions.map(version => BigInt(version.id)));
    },
    publishAttributes: (task, abort, id) => repository.publishAttributes(task, abort, id),
  });
  const pending = new Set<bigint>();
  const counts = { products: 0, excluded: 0, oversized: 0, succeeded: 0, failed: 0 };
  async function drain(limit: number) {
    while (pending.size >= limit) {
      await sleep(250, undefined, { signal });
      await Promise.all([...pending].map(async id => {
        const task = await options.queue.status(id);
        if (!task) throw new Error('Task queue lost; regenerate from missing results');
        if (!['failed', 'succeeded', 'cancelled'].includes(task.status)) return;
        if (task.status === 'succeeded') counts.succeeded++;
        else counts.failed++;
        pending.delete(id);
      }));
    }
  }
  try {
    signal.throwIfAborted();
    for await (const batch of repository.planMissingIdentities(model, { queue: options.queue })) {
      signal.throwIfAborted();
      if (batch.excluded !== undefined) { counts.excluded += batch.excluded; continue; }
      if (batch.oversized !== undefined) { counts.oversized += batch.oversized; continue; }
      const { request, versions } = batch;
      await drain(options.concurrency * 2);
      pending.add(await enqueueIdentity(options.queue, request, versions));
      counts.products += versions.length;
      worker.start();
    }
    await drain(1);
    return counts;
  } finally {
    await worker.stop();
  }
}
