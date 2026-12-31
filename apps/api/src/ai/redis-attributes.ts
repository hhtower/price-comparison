import type { AttributeJobType, JsonValue } from '../database/types.js';
import type { ClaimedJob } from '../jobs/jobs.repository.js';
import type { WorkerLogger } from '../workers/worker-runtime.js';
import { createOpenAiModelCall, type StandardizationModelCall } from './ai.worker.js';
import { isCurrentPipeline } from './pipeline-versions.js';
import { needsMembershipFeatureRepair } from './membership-feature-request.js';
import { needsTagRepair, type TagExtractionDecision } from './tag-extraction-result.js';
import { parseWarrantyResponse, type WarrantyLabels } from './tag-warranty-request.js';
import type { TagExtractionResponse } from './tag-extraction-request.js';
import { planReviewWorkflow, type ReviewStage } from './review-workflow.js';

export interface AttributeMember {
  product_id: bigint;
  input_id: bigint;
  payload: Record<string, JsonValue>;
  content_version: bigint;
  fingerprint: string;
  standardization_revision: bigint;
  display_revision: bigint;
}

export interface AttributeTask {
  attribute: AttributeJobType;
  model: string;
  pipeline: Record<string, string>;
  members: AttributeMember[];
  stage: ReviewStage;
  proposals?: TagExtractionResponse;
  previousDecisions?: TagExtractionDecision[];
  warrantyLabels?: WarrantyLabels;
  results: TagExtractionDecision[];
}

export function restoreAttributes(task: AttributeTask) {
  if (!isCurrentPipeline(task.pipeline, task.attribute)) throw new Error('Obsolete attribute task');
  for (const member of task.members) {
    for (const field of ['product_id', 'input_id', 'content_version', 'standardization_revision', 'display_revision'] as const) {
      member[field] = BigInt(member[field]);
    }
  }
  for (const item of [...task.results, ...task.previousDecisions ?? []]) item.productId = BigInt(item.productId);
  return task;
}

export function attributeModel(task: AttributeTask, job: ClaimedJob, options: {
  environment?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; logger?: WorkerLogger;
}): StandardizationModelCall {
  job.row.job_type = task.attribute;
  const pending = new Set(task.members.map(member => member.input_id));
  for (const item of task.results) pending.delete(item.productId);
  const inputs = task.members.flatMap(({ input_id, product_id, payload }) => {
    if (input_id !== product_id || !pending.delete(input_id)) return [];
    if (typeof payload.name !== 'string' || typeof payload.spec !== 'string') throw new Error('Invalid frozen attribute evidence');
    return [{ productId: input_id, name: payload.name, spec: payload.spec, sourceData: payload.sourceData, payload }];
  });
  if (!inputs.length || pending.size) throw new Error('Incomplete attribute inputs');
  return createOpenAiModelCall({ getTagExtractionBatchInputs: async () => ({
    jobId: job.id, inputs, model: task.model, stage: task.stage, proposals: task.proposals,
    previousDecisions: task.previousDecisions, warrantyLabels: task.warrantyLabels,
  }) }, options.environment, options.fetchImpl, options.logger);
}

export function advanceAttributes(task: AttributeTask, items: TagExtractionDecision[]) {
  if (task.stage === 'warranty') {
    if (task.attribute !== 'tag_extraction' || items.length !== 1) throw new Error('Invalid warranty scope');
    task.warrantyLabels = parseWarrantyResponse(JSON.stringify(items[0]!.warrantyLabels));
    task.stage = 'generate';
    return 'request';
  }
  if (task.attribute === 'text_review') {
    task.results = items;
    return 'publish';
  }
  const features = task.attribute === 'membership_features';
  const workflow = planReviewWorkflow(task.stage, items, { reviewRepairRound: task.previousDecisions ? 1 : 0 },
    features ? needsMembershipFeatureRepair : needsTagRepair);
  if (workflow.review.length) {
    task.proposals = { items: workflow.review.map(item => ({ id: String(item.productId),
      ...(features ? { membershipKind: item.membershipKind, refs: item.membershipRefs } : {}),
      tags: [...item.tags, ...item.rejectedTags].map(({ name, value }) => ({ name, value })),
    })) };
    task.stage = 'review';
    return 'request';
  }
  task.results.push(...workflow.publish);
  if (!workflow.repair.length) return 'publish';
  task.previousDecisions = workflow.repair;
  delete task.proposals;
  task.stage = 'repair';
  return 'request';
}
