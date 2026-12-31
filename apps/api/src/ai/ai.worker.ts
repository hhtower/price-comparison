import { randomUUID } from 'node:crypto';
import { WorkerRuntime, type WorkerRuntimeOptions, type WorkerRuntimeService, type WorkerLogger } from '../workers/worker-runtime.js';
import type { AiRepository } from './ai.repository.js';
import { parseStandardizationProtocolResponse, StandardizationValidationError, type ParsedStandardizationResponse } from './ai.schemas.js';
import { createStreamingCall, type StreamingUsage } from './llm-runtime.js';
import { classifyRetryClass } from '../jobs/jobs.repository.js';
import { recordAiTimingSafely, type AiTimingRecorder } from '../observability/ai-metrics.js';
import { validateStandardizationEvidence } from './standardization-evidence.js';
import { classifyProviderRequestFailure } from './standardization-state.js';
import { buildStandardizationRequest, assertStandardizationRequestFits, readStandardizationRequestLimits, type BudgetedRequest, type StandardizationRequest } from './standardization-request.js';
import { buildTagExtractionRequest, parseTagExtractionResponse } from './tag-extraction-request.js';
import { buildTagWarrantyRequest, parseWarrantyResponse, type WarrantyLabels } from './tag-warranty-request.js';
import { buildMembershipFeatureRequest, buildMembershipFeatureReviewRequest,
  parseMembershipFeatureResponse, parseMembershipFeatureReviewResponse, type MembershipFeatureResponse,
  type MembershipFeatureReviewResponse } from './membership-feature-request.js';
import { recordTagRepairAttempt, validateReviewedTagExtractionDecision, type TagExtractionDecision } from './tag-extraction-result.js';
import { alignTagReviewDecisions, buildTagReviewRequest, parseTagReviewResponse, type TagReviewResponse } from './tag-review-request.js';
import { buildProductTextReviewRequest, parseProductTextReviewResponse, type ProductTextReviewResponse } from './product-text-review-request.js';
import { readTextEvidence, validateTextReview } from '../shops/shop-text-review.js';
import { buildExtractionPayload } from './adaptive-batching.js';
import { isAttributeJobType, type JsonValue } from '../database/types.js';
import { buildResponseAudit, type AiBatchResultMetadata } from './response-audit.js';
import { buildStandardizationReviewRequest, parseStandardizationReviewResponse } from './standardization-review-request.js';
import type { ReviewStage } from './review-workflow.js';
import { protocolRepairFeedback, withProtocolRepairFeedback } from './protocol-repair.js';
export { buildStandardizationRequest, estimateStandardizationRequest, assertStandardizationRequestFits, readStandardizationRequestLimits } from './standardization-request.js';

export type StandardizationModelResult = ParsedStandardizationResponse & { reviewStage?: ReviewStage; tagExtractionItems?: TagExtractionDecision[]; metadata?: AiBatchResultMetadata & {
  usage?: StreamingUsage | null; responseModel?: string | null; responseId?: string | null;
} };
export type StandardizationModelCall = ((job: any, signal: AbortSignal) => Promise<StandardizationModelResult>) & {
  /** Prepare the exact immutable request before spending its shared reservation. */
  prepare?: (job: any, signal: AbortSignal) => Promise<() => Promise<StandardizationModelResult>>;
};
type ProviderRequestOutcome = 'confirmed' | 'unknown';
type StructuredWorkerFailure = Error & {
  readonly retryClass: 'provider_transient' | 'provider_unknown' | 'provider_terminal' | 'provider_policy_rejection' | 'invalid_response' | 'result_not_saved';
  readonly retryable: boolean;
  readonly requestOutcome?: ProviderRequestOutcome;
  readonly responseMetadata?: AiBatchResultMetadata;
};
type FactoryOptions = Omit<Partial<WorkerRuntimeOptions>, 'service' | 'kind' | 'handler' | 'beforeExecute' | 'usesAiLease'> & {
  repository?: AiRepository;
  modelCall?: StandardizationModelCall;
  aiMetrics?: AiTimingRecorder;
};

export function createAiWorker(service: WorkerRuntimeService, options: FactoryOptions = {}): WorkerRuntime {
  if (options.modelCall && !options.repository) throw new Error('AI repository is required with modelCall');
  const workerId = options.workerId ?? `ai-${randomUUID()}`;
  const handler = options.modelCall ? async (job: any, signal: AbortSignal, context?: { aiLease?: { queueWaitMs: number } }) => {
    if (job.row.step === 'prepare') return;
    if (job.row.step === 'publish') {
      const claim = {
        workerId: job.claimed_by,
        attempt: job.attempts,
        token: typeof job.row.claim_token === 'string' ? job.row.claim_token : undefined,
      };
      if (isAttributeJobType(job.row.job_type)) await options.repository!.publishTagExtractionBatch(BigInt(job.id), claim);
      else await options.repository!.publishBatch(BigInt(job.id), claim);
      return;
    }
    const startedAt = performance.now();
    let metadata: AiBatchResultMetadata | undefined;
    let modelReturned = false;
    try {
      let execute = options.modelCall!.prepare
        ? await options.modelCall!.prepare(job, signal)
        : () => options.modelCall!(job, signal);
      signal.throwIfAborted();
      while (true) {
        const reservation = await options.repository!.reserveBatchRequest(BigInt(job.id), {
          workerId: job.claimed_by,
          attempt: job.attempts,
          token: typeof job.row.claim_token === 'string' ? job.row.claim_token : undefined,
        });
        if (reservation === 'skipped') return;
        if (reservation !== 'refresh') break;
        if (!options.modelCall!.prepare) throw new Error('model call cannot refresh a changed batch');
        await options.repository!.prepareBatch(BigInt(job.id), signal);
        execute = await options.modelCall!.prepare(job, signal);
        signal.throwIfAborted();
      }
      let result: StandardizationModelResult;
      try {
        result = await execute();
      } catch (error) {
        const failure = classifyProviderFailure(error);
        metadata = failure.responseMetadata;
        await options.repository!.recordBatchRequestOutcome(BigInt(job.id), failure.requestOutcome ?? 'unknown', metadata, {
          workerId: job.claimed_by, attempt: job.attempts, token: typeof job.row.claim_token === 'string' ? job.row.claim_token : undefined,
        }).catch(() => {
          Object.assign(failure, { retryable: false });
          try { options.logger?.warn?.('ai.response_audit_failed', { batchId: String(job.id) }); } catch { /* Keep the original request failure. */ }
        });
        throw failure;
      }
      modelReturned = true;
      metadata = result.metadata;
      const tagItems = result.tagExtractionItems;
      if (tagItems) {
        await options.repository!.checkpointTagExtractionBatchDecision(BigInt(job.row.job_id), BigInt(job.id), tagItems, metadata, {
          workerId: job.claimed_by, attempt: job.attempts, token: typeof job.row.claim_token === 'string' ? job.row.claim_token : undefined,
        }, result.reviewStage);
      } else {
        await options.repository!.persistBatchDecision(BigInt(job.row.job_id), BigInt(job.id), result, metadata, {
          workerId: job.claimed_by, attempt: job.attempts, token: typeof job.row.claim_token === 'string' ? job.row.claim_token : undefined,
        }, result.reviewStage);
      }
      await recordAiTimingSafely(options.aiMetrics, timing(null), options.logger);
    } catch (error) {
      const failure = modelReturned ? workerFailure(error, 'result_not_saved', false) : error;
      const retryClass = structuredFailure(failure)?.retryClass ?? classifyRetryClass(failure instanceof Error ? failure.message : String(failure));
      await recordAiTimingSafely(options.aiMetrics, timing(retryClass), options.logger);
      throw failure;
    }
    function timing(retryClass: string | null) {
      return { stage: 'standardization' as const, workerId, jobId: BigInt(job.row.job_id), taskId: BigInt(job.id), queueWaitMs: context?.aiLease?.queueWaitMs ?? 0, firstContentMs: metadata?.firstContentMs ?? null, responseMs: metadata?.responseMs ?? Math.round(performance.now() - startedAt), inputBytes: Number(job.row.input_bytes ?? 0), outputBytes: metadata?.outputBytes ?? 0, retryClass };
    }
  } : async (_job: any, signal: AbortSignal) => { if (signal.aborted) throw signal.reason ?? new Error('cancelled'); throw new Error('worker model handler is not configured'); };

  return new WorkerRuntime({
    ...options,
    service,
    kind: 'ai_batch',
    workerId,
    beforeExecute: options.repository ? (job, signal) => job.row.step === 'prepare'
      ? options.repository!.prepareTagJob(job.id,{workerId:job.claimed_by,attempt:job.attempts,token:String(job.row.claim_token)},signal)
      : options.repository!.prepareBatch(job.id, signal) : undefined,
    usesAiLease: job => job.row.step === 'request',
    handler,
  });
}

type ModelInputs = Pick<AiRepository, 'getTagExtractionBatchInputs'> | {
  getBatchRequest(id: bigint): Promise<StandardizationRequest & {
    jobId: bigint; stage: Exclude<ReviewStage, 'warranty'>; proposals?: ParsedStandardizationResponse;
  }>;
};

export function createOpenAiModelCall(repository: ModelInputs, environment: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch, logger?: WorkerLogger): StandardizationModelCall {
  const baseUrl = environment.AI_BASE_URL?.trim();
  const apiKey = environment.AI_API_KEY?.trim();
  const model = environment.AI_MODEL?.trim();
  const timeoutMs = Number(environment.AI_TIMEOUT_MS ?? 30_000);
  if (!baseUrl || !apiKey || !model || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('AI worker configuration is incomplete');
  const streamCall = createStreamingCall(environment, fetchImpl, logger);
  const limits = readStandardizationRequestLimits(environment);
  const prepare: NonNullable<StandardizationModelCall['prepare']> = async (claimed, signal) => {
    signal.throwIfAborted();
    // Offline callers have no queue claim; missing accounting cannot authorize a retry.
    const batch = claimed.row ?? {};
    // Feature classification shares batched transport and checkpoints with tag extraction.
    if (isAttributeJobType(claimed.row?.job_type)) {
      if (!('getTagExtractionBatchInputs' in repository)) throw new Error('Missing attribute inputs');
      const membershipFeatures = claimed.row.job_type === 'membership_features';
      const textReview = claimed.row.job_type === 'text_review';
      const { jobId, model, inputs, stage, proposals, previousDecisions, warrantyLabels } = await repository.getTagExtractionBatchInputs(BigInt(claimed.id));
      const payloads = inputs.map(i => ({ ...(i.payload && typeof i.payload === 'object' && !Array.isArray(i.payload) ? i.payload : {}),
        id: i.productId.toString(), name: i.name, spec: i.spec as string | null, sourceData: i.sourceData }));
      if (stage === 'review' && !proposals) throw new Error('tag review proposals are missing');
      // Reservation records unavailable members as skipped before this closure can run.
      if (stage === 'warranty' && !inputs.length) return async () => { throw new Error('No active warranty inputs'); };
      if (stage === 'warranty' && (inputs.length !== 1 || !inputs.every(input =>
        input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload) && input.payload.warrantyEligible === true))) {
        throw new Error('Warranty requests require one eligible AI membership');
      }
      const built: BudgetedRequest = withProtocolRepairFeedback(textReview ? buildProductTextReviewRequest(payloads, model)
        : stage === 'warranty' ? buildTagWarrantyRequest(payloads, model)
        : stage === 'review' ? membershipFeatures ? buildMembershipFeatureReviewRequest(payloads, proposals!, model)
          : buildTagReviewRequest(payloads, proposals!, model)
        : membershipFeatures ? buildMembershipFeatureRequest(payloads, model, previousDecisions) : buildTagExtractionRequest(payloads, model, previousDecisions), batch);
      assertStandardizationRequestFits(built, limits);
      signal.throwIfAborted();
      const context = { parentJobId: String(jobId), batchId: String(claimed.id), jobType: claimed.row.job_type,
        model, inputCount: inputs.length, reviewStage: stage };
      return async () => {
        const response = await streamCall({
          model: built.model, messages: built.messages, responseFormat: built.responseFormat,
          includeUsage: true, signal, context,
          temperature: built.temperature,
          maxOutputTokens: Math.min(limits.outputReserveTokens, built.maxOutputTokens ?? limits.outputReserveTokens),
        });
        signal.throwIfAborted();
        let phase: 'json' | 'schema' | 'evidence' = 'json';
        try {
          if (response.finishReason !== 'stop') throw new Error('AI response has invalid completion reason');
          phase = 'schema';
          const parsed = textReview ? parseProductTextReviewResponse(response.content)
            : stage === 'warranty' ? { items: [{ id: String(inputs[0]!.productId), warrantyLabels: parseWarrantyResponse(response.content) }] }
            : stage === 'review' ? membershipFeatures ? parseMembershipFeatureReviewResponse(response.content, payloads) : parseTagReviewResponse(response.content)
            : membershipFeatures ? parseMembershipFeatureResponse(response.content, payloads) : parseTagExtractionResponse(response.content);
          if (parsed.items.length !== inputs.length || new Set(parsed.items.map(item => item.id)).size !== parsed.items.length
            || parsed.items.some(item => !inputs.some(input => String(input.productId) === item.id)))
            throw new Error('Tag extraction response IDs do not match inputs');
          if (stage === 'review' && !membershipFeatures && !textReview) {
            for (const proposed of proposals!.items) {
              const reviewed = (parsed as TagReviewResponse).items.find(item => item.id === proposed.id);
              if (!reviewed) throw new Error('Tag review is missing a proposed product');
              alignTagReviewDecisions(reviewed, proposed);
            }
          }
          phase = 'evidence';
          const items: TagExtractionDecision[] = parsed.items.map(item => {
            const input = inputs.find(i => i.productId.toString() === item.id);
            if (stage === 'warranty') {
              return { productId: input!.productId, tags: [], rejectedTags: [],
                warrantyLabels: (item as { warrantyLabels: WarrantyLabels }).warrantyLabels };
            }
            if (textReview) {
              try {
                const reviewed = validateTextReview((item as ProductTextReviewResponse['items'][number]).textReview, readTextEvidence(input!.payload));
                return { productId: input!.productId, tags: [], rejectedTags: [], textReview: reviewed };
              } catch {
                throw new StandardizationValidationError('Product text review is invalid', 'evidence_invalid',
                  { stage: 'attribute', code: 'text_review_invalid', fieldPath: 'items.textReview' });
              }
            }
            if (membershipFeatures) {
              if (stage === 'review') {
                const proposed = proposals!.items.find(candidate => candidate.id === item.id)!;
                const { id: _id, ...membershipReview } = item as MembershipFeatureReviewResponse['items'][number];
                return { productId: input!.productId, tags: [], rejectedTags: [], reviewed: true,
                  membershipKind: (proposed as typeof proposed & MembershipFeatureResponse['items'][number]).membershipKind,
                  membershipRefs: (proposed as typeof proposed & MembershipFeatureResponse['items'][number]).refs,
                  classificationReviewed: membershipReview.classificationDecision, membershipReview };
              }
              return { productId: input!.productId, tags: [], rejectedTags: [],
                membershipKind: (item as MembershipFeatureResponse['items'][number]).membershipKind,
                membershipRefs: (item as MembershipFeatureResponse['items'][number]).refs };
            }
            const payload = input!.payload ?? buildExtractionPayload({ id: item.id, name: input!.name, spec: input!.spec, sourceData: input!.sourceData as JsonValue });
            if (stage === 'review') {
              const reviewed = item as TagReviewResponse['items'][number];
              const proposed = proposals!.items.find(candidate => candidate.id === item.id)!;
              const decisions = alignTagReviewDecisions(reviewed, proposed);
              const original = proposed.tags.map((tag, proposalIndex) => ({ proposalIndex, name: tag.name, value: tag.value, evidence: [] }));
              const decision = validateReviewedTagExtractionDecision(input!.productId,
                original.filter((_tag, index) => decisions[index]),
                original.filter((_tag, index) => !decisions[index]).map(tag =>
                  ({ ...tag, reasonCode: 'review_rejected', reason: 'LLM 对该标签判定为否' })), payload, decisions, reviewed.complete, reviewed.feedback);
              const previous = previousDecisions?.find(item => item.productId === input!.productId);
              const result = previous ? recordTagRepairAttempt(previous, decision) : decision;
              return { ...result, ...(warrantyLabels ? { warrantyLabels } : {}) };
            }
            const tags = (item as ReturnType<typeof parseTagExtractionResponse>['items'][number]).tags
              .map((t, proposalIndex) => ({ name: t.name, value: t.value, evidence: [], proposalIndex }));
            return { productId: input!.productId, tags, rejectedTags: [] };
          });
          const metadata = { ...buildResponseAudit(response, inputs.length, phase), retryClass: null };
          metadata.responseDiagnostic.returnedItemCount = items.length;
          metadata.responseDiagnostic.missingItemCount = inputs.length - items.length;
          metadata.responseDiagnostic.rejectedItemCount = items.filter(item => membershipFeatures
            ? item.classificationReviewed === false : item.rejectedTags.length > 0).length;
          metadata.responseDiagnostic.code = metadata.responseDiagnostic.rejectedItemCount ? 'items_rejected'
            : items.length < inputs.length ? 'items_missing' : 'accepted';
          return { items: [], missingIds: [], metadata, tagExtractionItems: items, reviewStage: stage };
        } catch (error) {
          // The tag parser uses generic errors; classify JSON only on failure to avoid parsing successes twice.
          if (phase === 'schema') {
            try { JSON.parse(response.content); } catch { phase = 'json'; }
          }
          const responseMetadata = buildResponseAudit(response, inputs.length, phase, undefined, error);
          const failure = protocolFailure(error, responseMetadata, batch);
          Object.assign(failure, { responseMetadata });
          try { logger?.log?.('ai.validation_failed', { ...context, ...responseMetadata }); } catch { /* Preserve the original validation failure. */ }
          throw failure;
        }
      };
    }
    if (!('getBatchRequest' in repository)) throw new Error('Missing identity inputs');
    const request = structuredClone(await repository.getBatchRequest(BigInt(claimed.id)));
    const stage = request.stage;
    if (stage === 'review' && !request.proposals) throw new Error('standardization review proposals are missing');
    const generation = stage !== 'review' ? buildStandardizationRequest(request) : undefined;
    const built = withProtocolRepairFeedback(generation ?? buildStandardizationReviewRequest(request, request.proposals!), batch);
    assertStandardizationRequestFits(built, limits);
    signal.throwIfAborted();
    const context = { parentJobId: String(request.jobId), batchId: String(claimed.id), model: request.model, inputCount: request.inputs.length, reviewStage: stage };
    return async () => {
      const response = await streamCall({
        model: built.model, messages: built.messages, responseFormat: built.responseFormat,
        includeUsage: true, maxOutputTokens: limits.outputReserveTokens, signal, context,
      });
      signal.throwIfAborted();
      let result: StandardizationModelResult;
      let phase: 'json' | 'schema' | 'evidence' = 'json';
      try {
        if (response.finishReason !== 'stop') throw new Error('AI response has invalid completion reason');
        const parsed = generation?.parseResponse(response.content);
        phase = 'schema';
        const decisions = stage === 'review'
          ? parseStandardizationReviewResponse(response.content, request.proposals!, request)
          : parseStandardizationProtocolResponse(parsed, generation!.protocolInputs);
        phase = 'evidence';
        result = stage === 'review' ? decisions : validateStandardizationEvidence(
          decisions,
          request.inputs.map(input => ({ id: input.productId.toString(), payload: input.payload, candidateStandardProductIds: input.candidateStandardProductIds })), request.candidates,
        ) as StandardizationModelResult;
      } catch (error) {
        if (stage === 'review' && phase === 'schema') {
          try { JSON.parse(response.content); } catch { phase = 'json'; }
        }
        const responseMetadata = buildResponseAudit(response, request.inputs.length, phase, undefined, error);
        const failure = protocolFailure(error, responseMetadata, batch);
        Object.assign(failure, { responseMetadata });
        try { logger?.log?.('ai.validation_failed', { ...context, ...responseMetadata }); } catch { /* Preserve the original validation failure. */ }
        throw failure;
      }
      result.metadata = { ...buildResponseAudit(response, request.inputs.length, 'evidence', result), retryClass: null };
      result.reviewStage = stage;
      return result;
    };
  };
  return Object.assign(async (claimed: any, signal: AbortSignal) => (await prepare(claimed, signal))(), { prepare });
}

function protocolFailure(error: unknown, metadata: AiBatchResultMetadata, batch: Record<string, unknown>): StructuredWorkerFailure {
  const feedback = protocolRepairFeedback({
    ...batch, response_diagnostic: metadata.responseDiagnostic,
    request_budget_used: typeof batch.request_budget_used === 'number' ? batch.request_budget_used + 1 : undefined,
    confirmed_requests: typeof batch.confirmed_requests === 'number' ? batch.confirmed_requests + 1 : undefined,
  });
  return workerFailure(error instanceof SyntaxError ? new Error('AI response JSON is invalid') : error,
    'invalid_response', feedback !== undefined, 'confirmed');
}

export function classifyProviderFailure(error: unknown): StructuredWorkerFailure {
  const classification = classifyProviderRequestFailure(error);
  if (classification.retryClass === 'provider_policy_rejection') return workerFailure(error, classification.retryClass, classification.retryable, classification.requestOutcome);
  const marked = structuredFailure(error);
  if (marked) return marked;
  return workerFailure(error, classification.retryClass, classification.retryable, classification.requestOutcome);
}

function structuredFailure(error: unknown): StructuredWorkerFailure | undefined {
  if (!error || typeof error !== 'object') return undefined;
  return typeof Reflect.get(error, 'retryClass') === 'string' && typeof Reflect.get(error, 'retryable') === 'boolean'
    ? error as StructuredWorkerFailure
    : undefined;
}

function workerFailure(
  error: unknown,
  retryClass: StructuredWorkerFailure['retryClass'],
  retryable: boolean,
  requestOutcome?: ProviderRequestOutcome,
): StructuredWorkerFailure {
  const failure = new Error(error instanceof Error ? error.message : String(error)) as StructuredWorkerFailure;
  Object.assign(failure, { retryClass, retryable, ...(requestOutcome ? { requestOutcome } : {}) });
  return failure;
}
