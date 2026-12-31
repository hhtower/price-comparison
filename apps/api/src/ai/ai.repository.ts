import { isAttributeJobType } from '../database/types.js';
import type { IdentityResult, IdentityVersion } from './redis-identity-worker.js';
import { displayRevision } from '../products/display-revision.js';
import { normalizePageRequest, buildCursorPage } from '../common/pagination.js';
import { previewTagJob, createManualTagJob, prepareAllPendingTagJob, previewMembershipFeatureJob,
  createManualMembershipFeatureJob, previewProductTextReviewJob, createManualProductTextReviewJob,
  type TagJobScope, type TagJobRequest } from './tag-extraction-jobs.js';
import { sanitizeTagAuditText, buildTagExtractionOutcome, needsTagRepair, resolveTagExtractionFacts, tagExtractionVersions, validateReviewedTagExtractionDecision, type TagExtractionDecision } from './tag-extraction-result.js';
import { projectShopText, readTextEvidence, TEXT_REVIEW_VERSION, validateTextReview } from '../shops/shop-text-review.js';
import type { StandardizationTag } from './ai.schemas.js';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { MEMBERSHIP_KINDS, isAiMembership } from '@price-comparison/catalog/membership-policy';
import { buildMembershipFeatures, readCurrentMembershipFeatures } from '../standardization/membership-classification.js';
import { isDeepStrictEqual } from 'node:util';
import { sql, type Kysely, type RawBuilder, type Selectable, type Transaction } from 'kysely';
import { Pool } from 'pg';
import { PgNotifications } from '../database/pg-notifications.js';
import { DATABASE, PG_POOL } from '../database/database.providers.js';
import { bumpCatalogVersion, recordCandidateCatalogChanges } from '../catalog/catalog-version.repository.js';
import { DomainConflictError, DomainNotFoundError, DomainValidationError } from '../common/errors.js';
import { jsonb, type DatabaseSchema, type JsonValue, type AiJobTable } from '../database/types.js';
import { assertStandardizationCheckpoint, type ParsedStandardizationResponse, type StandardizationDecision } from './ai.schemas.js';
import { buildCandidateSearchQuery, buildExtractionPayload, estimateInputSize } from './adaptive-batching.js';
import { planIndependentStandardizationBatches } from './standardization-batch-planner.js';
import { readAiBatchLimits } from '../config/env.js';
import { extractionProgressDelta, getJobProgress, incrementJobProgress, type ProgressSnapshot } from './ai-progress.repository.js';
import { readLatestManualDecisions, isManualDecisionForCurrentEvidence, suppressManualDecisionTrigger, readSourceChangeReusedProducts } from '../standardization/decision-history.js';
import { loadCatalogAliases } from '../standardization/catalog-aliases.js';
import { memberCounts } from '../standardization/member-counts.js';
import { normalizedProductName } from '../products/product-name-deletion.js';
import { IDENTITY_POLICY_VERSION, explicitIdentityConflict, identityEvidenceByPriority } from '../standardization/identity-policy.js';
import { API_RELAY_EXCLUSION_CODE, API_RELAY_EXCLUSION_REASON, isExcludedApiRelay } from '../standardization/catalog-exclusion.js';
import { assertCurrentPipeline, currentExecutionPipeline, pipelineVersionSnapshot, STANDARDIZATION_POLICY_VERSION, taskResultVersions } from './pipeline-versions.js';
import { STANDARDIZATION_PROMPT_VERSION, buildStandardizationRequest, readStandardizationRequestLimits, assertStandardizationRequestFits, type StandardizationRequest } from './standardization-request.js';
import { withProtocolRepairFeedback } from './protocol-repair.js';
import { needsStandardizationRepair, planStandardizationRepairs } from './standardization-repair.js';
import { buildTagExtractionRequest, type TagExtractionInput, type TagExtractionResponse } from './tag-extraction-request.js';
import { buildMembershipFeatureRequest, buildMembershipFeatureReviewRequest, assertMembershipFeatureRefs,
  assertMembershipFeatureKind, membershipFeatureIdentity,
  assertMembershipFeatureReviewFeedback, needsMembershipFeatureRepair, type MembershipFeatureReviewFeedback } from './membership-feature-request.js';
import { planReviewWorkflow, readReviewStage, type ReviewStage } from './review-workflow.js';
import { completeReviewPublication, executeReviewCheckpoint, lockReviewPublication, type NextReviewBatch } from './review-executor.js';
import { resultRequestError, standardizationResultSource } from './standardization-result-source.js';
import { buildTagReviewRequest } from './tag-review-request.js';
import { buildTagWarrantyRequest, parseWarrantyResponse, type WarrantyLabels } from './tag-warranty-request.js';
import { buildProductTextReviewRequest } from './product-text-review-request.js';
import { planTagReviewRequests } from './tag-review-planner.js';
import { buildStandardizationReviewRequest, isReviewableStandardizationDecision, parseStandardizationReviewResponse, planStandardizationReviewRequests } from './standardization-review-request.js';
import { validateStandardizationEvidence } from './standardization-evidence.js';
import { planStandardizationRequests } from './standardization-request-planner.js';
import type { CandidateDocument } from '../standardization/candidate-index.js';
import {
  VersionedCandidateIndex,
  type CatalogIndexChange,
} from '../standardization/versioned-candidate-index.js';
import { planPublicationUnits, type PublicationMember } from './publication-planner.js';
import { finalizeAiJob } from './standardization-finalizer.js';
import { readAiStandardizationRuntimeStatus } from './ai-standardization-features.js';
import { hasUncertainMemberRequest, unknownRequestReason } from './request-outcome.js';
import { readAiConcurrency } from './ai-concurrency.js';
import { currentManualDecision, readRetryPool, retryPoolQuery } from './ai-retry-pool.js';
import { hasActiveStandardizationWork, hasCurrentStandardizationResult, hasCurrentRelayExclusion, hasManualIsolation, hasPublishedAssignment, productProcessingDisposition } from './product-standardization-state.js';
import { readAiTaskQueue, type TaskQueueFilter } from './ai-task-queue.js';
import { projectSemanticEvidence } from './evidence-projection.js';
import type { AiBatchResultMetadata } from './response-audit.js';
export interface CreateJobInput { model: string; batchSize?: number; scopeShopId?: bigint | null; sourceFetchRunId?: bigint | null; productIds?: readonly bigint[]; jobType?: 'incremental' | 'manual_full'; triggerEventId?: bigint | null; sourceEvents?: readonly { productId: bigint; eventId: bigint }[]; priority?: number; }
export interface CreatedJob extends Selectable<AiJobTable> { inputs: Array<{ productId: bigint; fingerprint: string }>; batches: Array<{ id: bigint; productIds: bigint[] }>; }
export interface JobProgressEvent { id: string; type: 'progress' | 'keepalive'; data: ProgressSnapshot | null; }
export interface KeysetPage<T> { items: T[]; nextCursor: string | null; total?: number; }
export interface StandardProductSummary extends Record<string, unknown> { standardProductKey: string | null; }
export interface ReviewProduct extends Record<string, unknown> { productId: string; }
export interface FrozenBatchReference {
  readonly reviewStage: ReviewStage;
  readonly proposalBatchId?: string;
  readonly repairReviewBatchId?: string;
  readonly reviewRepairRound?: number;
  readonly strategyVersion: 'approved-candidate-20261119-v1';
  readonly catalogVersion: string;
  readonly inputs: ReadonlyArray<{
    readonly id: string;
    readonly candidateStandardProductIds: readonly string[];
    readonly stats: { readonly scanned: number; readonly compared: number; readonly truncated: boolean };
  }>;
  readonly candidates: readonly CandidateDocument[];
}

export function productFingerprint(product: { content_fingerprint: string }): string {
  return product.content_fingerprint;
}

async function publishedNameTargets(db: Kysely<DatabaseSchema>, jobId: bigint, names: string[]) {
  const keys = [...new Set(names.filter(Boolean))];
  const name = normalizedProductName('p.name');
  const rows = keys.length ? await db.selectFrom('products as p')
    .innerJoin('shops as s', 's.id', 'p.shop_id')
    .innerJoin('standard_product_members as m', 'm.product_id', 'p.id')
    .innerJoin('standard_products as sp', 'sp.id', 'm.standard_product_id')
    .select([name.as('name_key'), 'm.standard_product_id', 'm.product_id', 'm.decision_version', 'sp.name', 'sp.catalog_definition',
      'sp.canonical_family', 'sp.canonical_product', 'sp.canonical_tier'])
    .distinctOn([name, 'm.standard_product_id']).orderBy(name).orderBy('m.standard_product_id').orderBy('m.product_id')
    .where('p.deleted_at', 'is', null).where('s.deleted_at', 'is', null).where('s.enabled', '=', true)
    .where('m.publication_state', '=', 'published').where('sp.verification_state', '=', 'verified')
    .where('sp.merged_into_id', 'is', null).where('sp.catalog_definition', 'is not', null)
    .where(sql<boolean>`${name} = any(${keys}::text[])`)
    .where(sql<boolean>`(p.standardization_locked or ${currentManualDecision} or not exists (
      select 1 from ai_job_input_members pending where pending.job_id = ${jobId} and pending.product_id = p.id
        and pending.status not in ('classified', 'unclassified', 'cancelled')
        and pending.content_version = p.content_version and pending.fingerprint = p.content_fingerprint
        and pending.standardization_revision = p.standardization_revision and pending.display_revision = sp.display_revision
    ))`).execute() : [];
  const byName = new Map<string, { candidate: CandidateDocument; sourceProductId: string; sourceDecisionVersion: string } | null>();
  for (const row of rows) {
    if (!row.canonical_family || !row.canonical_product || !row.canonical_tier || !row.catalog_definition) continue;
    byName.set(row.name_key, byName.has(row.name_key) ? null : {
      sourceProductId: String(row.product_id), sourceDecisionVersion: String(row.decision_version),
      candidate: { id: String(row.standard_product_id), displayName: row.name, definition: row.catalog_definition,
        family: row.canonical_family, product: row.canonical_product, tier: row.canonical_tier, aliases: [] },
    });
  }
  return byName;
}

const DATABASE_BATCH_SIZE = 500;

function readFrozenReference(value: JsonValue | null): FrozenBatchReference {
  const reference = value as unknown as FrozenBatchReference | null;
  if (!reference || reference.strategyVersion !== 'approved-candidate-20261119-v1'
    || !Array.isArray(reference.inputs) || !Array.isArray(reference.candidates)) {
    throw new Error('standardization candidate snapshot is stale or invalid');
  }
  readReviewStage(reference);
  if (reference.repairReviewBatchId !== undefined
    && (typeof reference.repairReviewBatchId !== 'string' || !/^[1-9]\d*$/u.test(reference.repairReviewBatchId))) {
    throw new Error('standardization repair source is invalid');
  }
  const candidates = new Set(reference.candidates.map(candidate => candidate.id));
  const inputs = new Set(reference.inputs.map(input => input.id));
  if (candidates.size !== reference.candidates.length || inputs.size !== reference.inputs.length
    || reference.candidates.some(candidate => !/^[1-9]\d*$/u.test(candidate.id)
      || typeof candidate.definition !== 'string' || !candidate.definition.trim()
      || typeof candidate.displayName !== 'string' || !candidate.displayName.trim())
    || reference.inputs.some(input => !Array.isArray(input.candidateStandardProductIds)
      || new Set(input.candidateStandardProductIds).size !== input.candidateStandardProductIds.length
      || input.candidateStandardProductIds.some((id: unknown) => typeof id !== 'string' || !candidates.has(id)))) {
    throw new Error('standardization candidate snapshot has invalid references');
  }
  return reference;
}

function chunks<T>(items: readonly T[], size = DATABASE_BATCH_SIZE): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    result.push(items.slice(offset, offset + size));
  }
  return result;
}

function candidateDocument(value: JsonValue | null): CandidateDocument {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('candidate catalog upsert document is invalid');
  const document = value as Record<string, JsonValue>;
  if (typeof document.id !== 'string'
    || typeof document.family !== 'string'
    || typeof document.product !== 'string'
    || typeof document.tier !== 'string'
    || typeof document.definition !== 'string' || !document.definition.trim()
    || !Array.isArray(document.aliases)
    || !document.aliases.every(alias => typeof alias === 'string')) {
    throw new Error('candidate catalog upsert document is invalid');
  }
  return {
    id: document.id,
    family: document.family,
    product: document.product,
    tier: document.tier,
    definition: document.definition,
    ...(typeof document.displayName === 'string' ? { displayName: document.displayName } : {}),
    aliases: document.aliases,
  };
}

function publicationMembers(
  members: readonly { product_id: bigint; input_id: bigint }[],
  decision: ParsedStandardizationResponse,
): PublicationMember[] {
  const decisions = new Map(decision.items.map(item => [item.id, item]));
  return members.map(member => {
    const item = decisions.get(member.input_id.toString());
    if (!item) throw new Error('standardization publication is missing an input decision');
    return {
      productId: member.product_id,
      inputId: member.input_id,
      tags: [],
      payload: { productId: member.product_id.toString(), inputId: member.input_id.toString(), decision: item },
    };
  });
}

@Injectable()
export class AiRepository {
  unclassifiedSource?: RawBuilder<unknown>;
  publishedCountsSource?: RawBuilder<unknown>;
  private candidateCatalog?: {
    readonly version: bigint;
    readonly aliasPolicyVersion: string;
    readonly index: VersionedCandidateIndex;
  };

  constructor(@Inject(DATABASE) private readonly database: Kysely<DatabaseSchema>, @Optional() @Inject(PG_POOL) private readonly pool?: Pool) {}

  private missingProducts(db: Kysely<DatabaseSchema>) {
    return db.selectFrom('products as p').innerJoin('shops as s', 's.id', 'p.shop_id')
        .where('p.deleted_at', 'is', null).where('s.deleted_at', 'is', null).where('s.enabled', '=', true)
        .where('p.standardization_locked', '=', false)
        .where(sql<boolean>`not ${currentManualDecision}`)
        .where(sql<boolean>`not ${hasPublishedAssignment()}`)
        .where(sql<boolean>`not ${hasCurrentStandardizationResult()}`)
        .where(sql<boolean>`not ${hasActiveStandardizationWork}`)
        .where(sql<boolean>`not exists (select 1 from standardization_outbox o
          join product_change_events e on e.id = o.event_id where o.product_id = p.id
            and e.content_version = p.content_version and e.fingerprint = p.content_fingerprint
            and o.fingerprint = p.content_fingerprint and o.status in ('queued', 'running'))`)
        .orderBy('p.id');
  }

  async missingIdentityIds() {
    const rows = await this.missingProducts(this.database).select('p.id').execute();
    return rows.map(row => String(row.id));
  }

  async *planMissingIdentities(model: string) {
    if (!model.trim()) throw new Error('model is required');
    const limits = readAiBatchLimits();
    let cursor = 0n;
    for (;;) {
      const products = await this.missingProducts(this.database).where('p.id', '>', cursor).limit(128)
        .select(['p.id', 'p.name', 'p.source_name', 'p.source_description', 'p.spec', 'p.source_category', 'p.source_data',
          'p.content_version', 'p.content_fingerprint', 'p.standardization_revision', displayRevision('p').as('display_revision')]).execute();
      if (!products.length) return;
      cursor = products.at(-1)!.id;
      const versions = new Map<bigint, IdentityVersion>();
      const inputs = products.flatMap(product => {
        const payload = buildExtractionPayload({ id: String(product.id), name: product.name, sourceName: product.source_name,
          description: product.source_description || undefined, spec: product.spec, category: product.source_category, sourceData: product.source_data });
        if (isExcludedApiRelay(identityEvidenceByPriority(payload, 'text'), 'text')) return [];
        versions.set(product.id, { id: String(product.id), contentVersion: String(product.content_version),
          fingerprint: product.content_fingerprint, revision: String(product.standardization_revision), displayRevision: String(product.display_revision) });
        return [{ productId: product.id, payload, ...estimateInputSize(projectSemanticEvidence(payload)) }];
      });
      if (products.length > inputs.length) yield { excluded: products.length - inputs.length };
      if (!inputs.length) continue;
      const { index } = await this.loadCandidateCatalog();
      if (!index.documentCount) throw new DomainConflictError('STANDARD_CATALOG_EMPTY', '已准入标准目录为空，请先完成目录维护');
      const byId = new Map(inputs.map(input => [input.productId, input]));
      const batches = planIndependentStandardizationBatches(inputs, limits);
      const omitted = inputs.length - batches.reduce((count, batch) => count + batch.productIds.length, 0);
      if (omitted) yield { oversized: omitted };
      for (const batch of batches) {
        const selected = batch.productIds.map(productId => {
          const { payload } = byId.get(productId)!;
          const found = index.search(buildCandidateSearchQuery(payload));
          return { productId, payload, candidateStandardProductIds: found.candidates.map(candidate => candidate.id) };
        });
        const ids = new Set(selected.flatMap(input => input.candidateStandardProductIds));
        const candidates = [...ids].sort().map(id => index.getDocument(id)!);
        for (const { request, oversized } of planStandardizationRequests({ model, candidates, inputs: selected }, readStandardizationRequestLimits())) {
          if (oversized) yield { oversized: request.inputs.length };
          else yield { request, versions: request.inputs.map(input => versions.get(input.productId)!) };
        }
      }
    }
  }

  async publishMissingIdentities(versions: IdentityVersion[], results: IdentityResult[], signal: AbortSignal) {
    const snapshot = new Map(versions.map(version => [version.id, version]));
    await this.database.transaction().execute(async tx => {
      signal.throwIfAborted();
      const { id } = (await sql<{ id: bigint }>`select nextval(pg_get_serial_sequence('ai_jobs','id')) as id`.execute(tx)).rows[0]!;
      for (const { request, decision } of results) {
        const inputs = request.inputs.map(input => ({ id: String(input.productId), payload: input.payload,
          candidateStandardProductIds: input.candidateStandardProductIds }));
        validateStandardizationEvidence(decision, inputs, request.candidates);
        if (decision.missingIds.length || decision.items.some(item => isReviewableStandardizationDecision(item) && !item.review)) {
          throw new Error('Missing review');
        }
        const members = request.inputs.map(input => {
          const version = snapshot.get(String(input.productId));
          if (!version) throw new Error('Missing or duplicate input');
          snapshot.delete(version.id);
          return { product_id: input.productId, input_id: input.productId, payload: input.payload, status: 'queued',
            fingerprint: version.fingerprint, content_version: BigInt(version.contentVersion),
            standardization_revision: BigInt(version.revision), display_revision: BigInt(version.displayRevision) };
        });
        await this.publishIdentities(tx, id, members.map(member => member.product_id), {
          reference: { inputs, candidates: request.candidates }, document: decision, batchId: null,
        }, { members, model: request.model });
      }
      if (snapshot.size) throw new Error('Incomplete identity batch');
      signal.throwIfAborted();
    });
  }

  async createJob(input: CreateJobInput, transaction?: Transaction<DatabaseSchema>): Promise<CreatedJob> {
    if (!input.model?.trim()) throw new Error('model is required');
    const batchSize = input.batchSize ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('batchSize must be positive');
    const create = async (tx: Transaction<DatabaseSchema>): Promise<CreatedJob> => {
      const selectedProducts = await tx.selectFrom('products').innerJoin('shops', 'shops.id', 'products.shop_id').select([
        normalizedProductName('products.name').as('name_key'),
        displayRevision('products').as('display_revision'),
        'products.id', 'products.name', 'products.source_name', 'products.source_description', 'products.spec', 'products.source_category', 'products.source_data', 'products.standardization_revision', 'products.content_version', 'products.content_fingerprint', 'products.standardization_locked', 'products.membership_features',
        'shops.url as shop_url', 'shops.protocol as shop_protocol', 'shops.platform as shop_platform',
      ]).where('products.deleted_at', 'is', null)
        .where('shops.deleted_at', 'is', null).where('shops.enabled', '=', true)
        .$if(input.productIds !== undefined, q => input.productIds!.length ? q.where('products.id', 'in', input.productIds!) : q.where(sql<boolean>`false`))
        .$if(input.scopeShopId != null, (q) => q.where('products.shop_id', '=', input.scopeShopId!)).orderBy('products.id').forKeyShare('products').execute();
      let products = selectedProducts;
      if ((input.jobType ?? 'manual_full') === 'incremental' && products.length) {
        // Compatible FK locks do not serialize execution registration across transactions.
        await sql`select pg_advisory_xact_lock(hashtextextended('ai-registration:' || product_id::text, 0))
          from (select unnest(array[${sql.join(products.map(product => product.id))}]::bigint[]) as product_id order by product_id) locked`.execute(tx);
        const previous = await tx.selectFrom('ai_standardization_executions as e').innerJoin('ai_jobs as j', 'j.id', 'e.job_id')
          .innerJoin('ai_job_input_members as m', join => join.onRef('m.job_id', '=', 'e.job_id').onRef('m.product_id', '=', 'e.product_id'))
          .innerJoin('products as p', 'p.id', 'e.product_id')
          .select(['e.product_id', 'e.content_version', 'e.fingerprint'])
          .where('e.product_id', 'in', products.map(product => product.id))
          .whereRef('m.standardization_revision', '=', 'p.standardization_revision')
          .where(sql<boolean>`m.reason_code is distinct from 'offer_unavailable'`)
          .where(sql<boolean>`(m.reason_code = 'request_outcome_unknown' or ${hasUncertainMemberRequest()}
            or (e.status = 'completed' and j.pipeline_versions @> ${jsonb(taskResultVersions('standardization'))})
            or ${currentExecutionPipeline('j')})`)
          .unionAll(sql<{ product_id: bigint; content_version: bigint; fingerprint: string }>`
            select m.product_id,m.content_version,m.fingerprint from product_ai_evidence m
            join ai_job_report_profiles j using(identity_hash) join products p on p.id=m.product_id
            where m.product_id=any(${products.map(product => String(product.id))}::bigint[])
              and j.job_type not in ('membership_features','tag_extraction','text_review')
              and m.standardization_revision=p.standardization_revision and m.reason_code is distinct from 'offer_unavailable'
              and (m.uncertain or m.reason_code='request_outcome_unknown' or (m.execution_status is not null and (
                (m.execution_status='completed' and j.pipeline_versions @> ${jsonb(taskResultVersions('standardization'))})
                or ${currentExecutionPipeline('j')})))`)
          .execute();
        const registered = new Set(previous.map(row => `${row.product_id}:${row.content_version}:${row.fingerprint}`));
        products = products.filter(product => !registered.has(`${product.id}:${product.content_version}:${productFingerprint(product)}`));
      }
      const manualDecisions = await readLatestManualDecisions(tx, products.map(product => product.id));
      products = products.filter(product => {
        const decision = manualDecisions.get(product.id);
        return decision?.action !== 'exclude' || !isManualDecisionForCurrentEvidence(decision, { content_version: product.content_version, content_fingerprint: productFingerprint(product) });
      });
      const relayIds = new Set<bigint>();
      const groups = new Map<string | bigint, Array<{ product: typeof products[number]; payload: Record<string, JsonValue> }>>();
      for (const product of products) {
        const payload = buildExtractionPayload({ id: String(product.id), name: product.name, sourceName: product.source_name,
          description: product.source_description || undefined, spec: product.spec,
          category: product.source_category, sourceData: product.source_data });
        if (isExcludedApiRelay(identityEvidenceByPriority(payload, 'text'), 'text')) relayIds.add(product.id);
        const key = relayIds.has(product.id) || !product.name_key ? product.id : product.name_key;
        const group = groups.get(key) ?? [];
        group.push({ product, payload });
        groups.set(key, group);
      }
      const unique = [...groups.values()].map(members => {
        const { product, payload: first } = members[0]!;
        const payload = { ...first };
        for (const key of Object.keys(first)) {
          if (key !== 'id' && members.some(member => !isDeepStrictEqual(member.payload[key], first[key]))) delete payload[key];
        }
        payload.name ??= buildExtractionPayload({ id: String(product.id), name: product.name, spec: '' }).name!;
        payload.spec ??= '';
        return { product, members, fingerprint: productFingerprint(product), payload };
      });
      const excludedCount = relayIds.size;
      const needsModel = unique.some(item => !relayIds.has(item.product.id));
      const sourceEventByProduct = new Map(input.sourceEvents?.map(event => [event.productId, event.eventId]) ?? []);
      const job = await tx.insertInto('ai_jobs').values({
        status: needsModel ? 'queued' : 'succeeded', total: BigInt(products.length), model: input.model.trim(), auto_apply: true,
        processed: BigInt(excludedCount), unclassified: BigInt(excludedCount),
        job_type: input.jobType ?? 'manual_full', trigger_event_id: input.triggerEventId ?? null, priority: input.priority ?? 0,
        source_fetch_run_id: input.sourceFetchRunId ?? null,
        scope_shop_id: input.scopeShopId ?? null, prompt_version: STANDARDIZATION_PROMPT_VERSION, rule_version: STANDARDIZATION_POLICY_VERSION,
        pipeline_versions: jsonb(pipelineVersionSnapshot(input.model.trim())),
        request_window_size: readAiConcurrency(), phase: needsModel ? 'standardizing' : 'completed', finished_at: needsModel ? null : sql`now()`,
      }).returningAll().executeTakeFirstOrThrow();
      await incrementJobProgress(tx, { jobId: job.id, ...extractionProgressDelta('initialize', products.length) });
      if (excludedCount) await incrementJobProgress(tx, { jobId: job.id, queued: -excludedCount, processed: excludedCount, succeeded: excludedCount });
      if (unique.length) {
        const sized = unique.map(item => ({ ...item, ...estimateInputSize(projectSemanticEvidence(item.payload)) }));
        await tx.updateTable('ai_jobs').set({
          input_bytes: BigInt(sized.reduce((sum, item) => sum + item.inputBytes, 0)),
          estimated_tokens: BigInt(sized.reduce((sum, item) => sum + item.estimatedTokens, 0)),
        }).where('id', '=', job.id).execute();
        for (const chunk of chunks(sized)) {
          await tx.insertInto('ai_job_inputs').values(chunk.map(({ product: p, fingerprint, payload, inputBytes, estimatedTokens }) => ({
            job_id: job.id, input_id: p.id, fingerprint, payload: jsonb(payload), input_bytes: BigInt(inputBytes),
            manual_decision_id: manualDecisions.get(p.id)?.id ?? null,
            estimated_tokens: BigInt(estimatedTokens), status: relayIds.has(p.id) ? 'succeeded' as const : 'queued' as const,
            reason_code: relayIds.has(p.id) ? API_RELAY_EXCLUSION_CODE : null, round: 0, content_version: p.content_version,
          }))).execute();
        }
        const inputMembers = unique.flatMap(({ product: p, members }) => members.map(({ product: member, payload }) => {
          return {
            job_id: job.id, input_id: p.id, product_id: member.id, standardization_revision: member.standardization_revision,
            display_revision: member.display_revision,
            content_version: member.content_version, fingerprint: productFingerprint(member), payload: jsonb(payload),
            status: relayIds.has(member.id) ? 'unclassified' as const : 'queued' as const,
            reason_code: relayIds.has(member.id) ? API_RELAY_EXCLUSION_CODE : null,
          };
        }));
        for (const chunk of chunks(inputMembers)) await tx.insertInto('ai_job_input_members').values(chunk).execute();
        for (const chunk of chunks(inputMembers)) {
          const currentVersions = sql.join(chunk.map(member => sql`(${member.product_id}::bigint, ${member.content_version}::bigint)`));
          await sql`
            update ai_standardization_executions as execution
            set status = ${'superseded'}, completed_at = now()
            from (values ${currentVersions}) as current(product_id, content_version)
            where execution.product_id = current.product_id
              and execution.content_version < current.content_version
              and execution.status in ('registered', 'processing')
          `.execute(tx);
        }
        for (const chunk of chunks(inputMembers)) {
          await tx.insertInto('ai_standardization_executions').values(chunk.map(member => ({
            product_id: member.product_id, content_version: member.content_version, fingerprint: member.fingerprint,
            snapshot: member.payload, event_id: sourceEventByProduct.get(member.product_id) ?? null,
            job_id: job.id, input_id: member.input_id, status: relayIds.has(member.product_id) ? 'completed' as const : 'registered' as const,
            completed_at: relayIds.has(member.product_id) ? sql<Date>`now()` : null,
          }))).onConflict(conflict => conflict.columns(['product_id', 'content_version', 'fingerprint']).doUpdateSet(eb => ({
            job_id: eb.ref('excluded.job_id'), input_id: eb.ref('excluded.input_id'), event_id: eb.ref('excluded.event_id'),
            snapshot: eb.ref('excluded.snapshot'), status: eb.ref('excluded.status'), completed_at: eb.ref('excluded.completed_at'),
          })).where(sql<boolean>`not exists (select 1 from ai_jobs previous_job
            join ai_job_input_members previous_member on previous_member.job_id = previous_job.id
              and previous_member.product_id = ai_standardization_executions.product_id
            join products current_product on current_product.id = previous_member.product_id
            where previous_job.id = ai_standardization_executions.job_id
              and previous_member.standardization_revision = current_product.standardization_revision
              and previous_member.reason_code is distinct from 'offer_unavailable'
              and (previous_member.reason_code = 'request_outcome_unknown' or ${hasUncertainMemberRequest('previous_member')}
                or (ai_standardization_executions.status = 'completed'
                  and previous_job.pipeline_versions @> ${jsonb(taskResultVersions('standardization'))})
                or ${currentExecutionPipeline('previous_job')}))`)).execute();
        }
        for (const chunk of chunks(inputMembers.filter(member => relayIds.has(member.product_id)))) {
          await tx.insertInto('ai_standardization_results').values(chunk.map(member => ({
            job_id: job.id, product_id: member.product_id, batch_id: null, input_id: member.input_id,
            content_version: member.content_version, fingerprint: member.fingerprint, status: 'unclassified' as const,
            standard_product_id: null, tags: jsonb([]), evidence: jsonb([]),
            reason_code: API_RELAY_EXCLUSION_CODE, reason: API_RELAY_EXCLUSION_REASON,
            decision: jsonb({ id: String(member.input_id), status: 'unclassified', ruleIds: ['catalog_model_relay_excluded'],
              evidence: [], reasonCode: API_RELAY_EXCLUSION_CODE, reason: API_RELAY_EXCLUSION_REASON }),
            current_assignment_preserved: true, published_at: sql`now()`,
          }))).execute();
        }
        const limits = readAiBatchLimits();
        const maxItems = Math.min(limits.maxItems, batchSize);
        const pending = sized.filter(item => !relayIds.has(item.product.id));
        const reused = await this.reusePublishedNames(tx, job.id, pending.flatMap(item => item.members.map(({ product }) =>
          ({ product_id: product.id, name_key: product.name_key }))), 'queued');
        const modelInputs = pending.filter(item => !reused.has(item.product.id));
        const planned = planIndependentStandardizationBatches(modelInputs.map(x => ({ productId: x.product.id, payload: x.payload, inputBytes: x.inputBytes, estimatedTokens: x.estimatedTokens })), { ...limits, maxItems });
        const plannedIds = new Set(planned.flatMap((b) => b.productIds));
        const oversized = modelInputs.filter((x) => !plannedIds.has(x.product.id));
        if (oversized.length) {
          const oversizedProductCount = oversized.reduce((count, item) => count + item.members.length, 0);
          const oversizedInputIds = oversized.map(item => item.product.id);
          for (const chunk of chunks(oversizedInputIds)) {
            await tx.updateTable('ai_job_inputs').set({ status: 'failed', error: 'input_too_large', reason_code: 'input_too_large' }).where('job_id', '=', job.id).where('input_id', 'in', chunk).execute();
            await tx.updateTable('ai_job_input_members').set({ status: 'unclassified', reason_code: 'input_too_large' }).where('job_id', '=', job.id).where('input_id', 'in', chunk).execute();
          }
          const oversizedInputIdSet = new Set(oversizedInputIds.map(String));
          const oversizedMembers = inputMembers.filter(member => oversizedInputIdSet.has(member.input_id.toString()));
          const oversizedReason = '商品输入超过单次标准化安全预算';
          for (const chunk of chunks(oversizedMembers)) {
            await tx.insertInto('ai_standardization_results').values(chunk.map(member => ({
              job_id: job.id,
              product_id: member.product_id,
              batch_id: null,
              input_id: member.input_id,
              content_version: member.content_version,
              fingerprint: member.fingerprint,
              status: 'unclassified' as const,
              standard_product_id: null,
              tags: jsonb([]),
              evidence: jsonb([]),
              reason_code: 'input_too_large',
              reason: oversizedReason,
              decision: jsonb({
                id: member.input_id.toString(), status: 'unclassified', ruleIds: [], evidence: [],
                reasonCode: 'input_too_large', reason: oversizedReason,
              }),
              current_assignment_preserved: true,
              published_at: sql`now()`,
            }))).onConflict(conflict => conflict.columns(['job_id', 'product_id']).doNothing()).execute();
          }
          await tx.updateTable('ai_standardization_executions').set({ status: 'completed', completed_at: sql`now()` }).where('job_id', '=', job.id).where('input_id', 'in', oversizedInputIds).execute();
          await tx.updateTable('ai_jobs').set({ unclassified: sql`unclassified + ${oversizedProductCount}` }).where('id', '=', job.id).execute();
          await incrementJobProgress(tx, { jobId: job.id, ...extractionProgressDelta('oversized', oversizedProductCount) });
        }
        const memberCounts = new Map(unique.map((item) => [item.product.id, item.members.length]));
        const batches: Array<{ job_id: bigint; batch_index: bigint; product_ids: ReturnType<typeof jsonb>; product_count: bigint; input_bytes: bigint; estimated_tokens: bigint; status: 'queued'; round: number; step: 'request'; request_budget_limit: number }> = planned.map((batch, index) => ({ job_id: job.id, batch_index: BigInt(index), product_ids: jsonb(batch.productIds.map(String)), product_count: BigInt(batch.productIds.reduce((count, id) => count + (memberCounts.get(id) ?? 0), 0)), input_bytes: BigInt(batch.inputBytes), estimated_tokens: BigInt(batch.estimatedTokens), status: 'queued', round: 0, step: 'request', request_budget_limit: 2 }));
        const inserted: Array<{ id: bigint; product_ids: JsonValue }> = [];
        for (const chunk of chunks(batches)) inserted.push(...await tx.insertInto('ai_job_batches').values(chunk).returning(['id', 'product_ids']).execute());
        if (!planned.length) await finalizeAiJob(tx, job.id);
        let currentJob = await tx.selectFrom('ai_jobs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
        return { ...currentJob, inputs: unique.map((x) => ({ productId: x.product.id, fingerprint: x.fingerprint })), batches: inserted.map((b) => ({ id: b.id, productIds: (b.product_ids as unknown as string[]).map(BigInt) })) };
      }
      const empty = await tx.selectFrom('ai_jobs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
      return { ...empty, inputs: [], batches: [] };
    };
    return transaction ? create(transaction) : this.database.transaction().execute(create);
  }

  /** Build candidate references outside the queue transaction, then freeze them once. */
  async prepareBatch(batchId: bigint, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const batch = await this.database.selectFrom('ai_job_batches as b')
      .innerJoin('ai_jobs as j', 'j.id', 'b.job_id')
      .select(['b.job_id', 'b.product_ids', 'b.step', 'b.reference_snapshot', 'j.prompt_version', 'j.rule_version', 'j.pipeline_versions', 'j.model', 'j.job_type'])
      .select(['b.request_budget_used', 'b.request_budget_limit', 'b.confirmed_requests', 'b.unknown_requests',
        'b.response_diagnostic', 'b.error_source', 'b.retry_class'])
      .where('b.id', '=', batchId)
      .executeTakeFirstOrThrow();
    assertCurrentPipeline(batch);
    if (batch.step !== 'request') return;
    if (batch.request_budget_used > 0 && batch.reference_snapshot === null) throw new Error('cannot replan a reserved request');

    // Tag requests have no candidate catalog; budget the exact frozen evidence and prompt.
    if (isAttributeJobType(batch.job_type)) {
      const { model, stage, proposals, inputs, previousDecisions } = await this.getTagExtractionBatchInputs(batchId);
      const payloads = inputs.map(input => ({
        ...(input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload) ? input.payload : {}),
        id: String(input.productId), name: input.name, spec: input.spec, sourceData: input.sourceData,
      }));
      if (stage === 'review' && !proposals) throw new Error('tag review proposals are missing');
      const limits = readStandardizationRequestLimits();
      const membershipFeatures = batch.job_type === 'membership_features';
      const textReview = batch.job_type === 'text_review';
      if (stage === 'warranty' && !payloads.length) return;
      const buildReview = textReview
        ? (items: TagExtractionInput[], _candidates: TagExtractionResponse, selectedModel: string) => buildProductTextReviewRequest(items, selectedModel)
        : membershipFeatures ? buildMembershipFeatureReviewRequest
        : (items: TagExtractionInput[], candidates: TagExtractionResponse, selectedModel: string) =>
          buildTagReviewRequest(items, candidates, selectedModel);
      const request = withProtocolRepairFeedback(batch.job_type === 'text_review' ? buildProductTextReviewRequest(payloads, model)
        : stage === 'warranty' ? buildTagWarrantyRequest(payloads, model)
        : stage === 'review' ? buildReview(payloads, proposals!, model)
          : membershipFeatures ? buildMembershipFeatureRequest(payloads, model, previousDecisions)
            : buildTagExtractionRequest(payloads, model, previousDecisions), batch);
      if ((stage === 'review' || textReview) && batch.request_budget_used === 0) {
        const groups = planTagReviewRequests({ model, inputs: payloads, proposals: proposals ?? { items: [] }, membershipFeatures, textReview }, limits);
        const activeIds = new Set(payloads.map(input => input.id));
        if (groups[0]?.oversized && (batch.product_ids as string[]).some(id => !activeIds.has(id))) {
          // Unavailable inputs must reach reservation's skip guards before any oversized group fails.
          const fitting = groups.findIndex(group => !group.oversized);
          if (fitting >= 0) groups.unshift(groups.splice(fitting, 1)[0]!);
          else {
            const empty = { model, inputs: [], proposals: { items: [] } };
            groups.unshift({ request: empty,
              estimate: assertStandardizationRequestFits(buildReview(empty.inputs, empty.proposals, model), limits),
              oversized: false });
          }
        }
        if (groups.length > 1) {
          const outcome = await this.database.transaction().execute(async tx => {
            const job = await tx.selectFrom('ai_jobs').select(['status', 'pause_requested', 'cancel_requested'])
              .where('id', '=', batch.job_id).forUpdate().executeTakeFirstOrThrow();
            const current = await tx.selectFrom('ai_job_batches').selectAll().where('id', '=', batchId).forUpdate().executeTakeFirstOrThrow();
            if (job.pause_requested || job.cancel_requested || ['paused', 'cancelled', 'failed', 'succeeded'].includes(job.status)
              || current.step !== 'request' || !['queued', 'running'].includes(current.status)
              || JSON.stringify(current.product_ids) !== JSON.stringify(batch.product_ids)
              || JSON.stringify(current.reference_snapshot) !== JSON.stringify(batch.reference_snapshot)) return 'changed';
            if (current.request_budget_used !== 0) return 'reserved';
            signal?.throwIfAborted();
            const reference = current.reference_snapshot as unknown as FrozenBatchReference | null ?? {
              reviewStage: 'generate', strategyVersion: 'approved-candidate-20261119-v1', catalogVersion: '0',
              inputs: (current.product_ids as string[]).map(id => ({ id, candidateStandardProductIds: [], stats: { scanned: 0, compared: 0, truncated: false } })),
              candidates: [],
            };
            const members = await tx.selectFrom('ai_job_input_members').select(['input_id', 'payload'])
              .where('job_id', '=', batch.job_id).where('input_id', 'in', (current.product_ids as string[]).map(BigInt)).execute();
            const sizes = new Map(members.map(member => [String(member.input_id), estimateInputSize(member.payload)]));
            for (const input of payloads) sizes.set(input.id, estimateInputSize(input as unknown as JsonValue));
            const plannedIds = new Set(groups.flatMap(group => group.request.inputs.map(input => input.id)));
            const maximum = await tx.selectFrom('ai_job_batches').select(sql<bigint>`coalesce(max(batch_index), -1)`.as('index'))
              .where('job_id', '=', batch.job_id).executeTakeFirstOrThrow();
            let nextIndex = maximum.index;
            for (const [index, group] of groups.entries()) {
              const ids = new Set(group.request.inputs.map(input => input.id));
              // Keep unavailable inputs on the root so reservation can materialize their skips.
              if (index === 0) for (const id of current.product_ids as string[]) if (!plannedIds.has(id)) ids.add(id);
              const references = reference.inputs.filter(input => ids.has(input.id));
              const candidates = new Set(references.flatMap(input => input.candidateStandardProductIds));
              const fields = {
                product_ids: jsonb([...ids]), product_count: BigInt(members.filter(member => ids.has(String(member.input_id))).length),
                input_bytes: BigInt([...ids].reduce((sum, id) => sum + (sizes.get(id)?.inputBytes ?? 0), 0)),
                estimated_tokens: BigInt([...ids].reduce((sum, id) => sum + (sizes.get(id)?.estimatedTokens ?? 0), 0)),
                reference_snapshot: jsonb({ ...reference, inputs: references, candidates: reference.candidates.filter(candidate => candidates.has(candidate.id)) } as unknown as JsonValue),
                reference_version: current.reference_version, planned_at: sql<Date>`now()`,
                request_estimate: jsonb({ ...group.estimate, oversized: group.oversized }),
              };
              if (index === 0) await tx.updateTable('ai_job_batches').set(fields).where('id', '=', batchId).execute();
              else await tx.insertInto('ai_job_batches').values({ ...fields, job_id: batch.job_id, batch_index: ++nextIndex,
                round: current.round, status: 'queued', step: 'request', request_budget_limit: current.request_budget_limit }).execute();
            }
            return 'split';
          });
          if (outcome === 'changed') return;
          const first = groups[0]!.request;
          assertStandardizationRequestFits(outcome === 'split' ? buildReview(first.inputs, first.proposals, first.model) : request, limits);
          return;
        }
      }
      const estimate = assertStandardizationRequestFits(request, limits);
      signal?.throwIfAborted();
      const trivialSnapshot: FrozenBatchReference = {
        reviewStage: 'generate', strategyVersion: 'approved-candidate-20261119-v1',
        catalogVersion: '0',
        inputs: (batch.product_ids as unknown as string[]).map(id => ({ id, candidateStandardProductIds: [], stats: { scanned: 0, compared: 0, truncated: false } })),
        candidates: [],
      };
      await this.database.updateTable('ai_job_batches')
        .set({
          ...(batch.reference_snapshot === null ? { reference_snapshot: jsonb(trivialSnapshot as unknown as JsonValue) } : {}),
          planned_at: sql`now()`, request_estimate: jsonb(estimate),
        })
        .where('id', '=', batchId)
        .execute();
      return;
    }
    if ((batch.reference_snapshot as unknown as FrozenBatchReference | null)?.reviewStage === 'review') {
      const request = await this.getBatchRequest(batchId);
      if (!request.proposals) throw new Error('standardization review proposals are missing');
      const estimate = assertStandardizationRequestFits(withProtocolRepairFeedback(buildStandardizationReviewRequest(request, request.proposals), batch));
      await this.database.updateTable('ai_job_batches').set({ planned_at: sql`now()`, request_estimate: jsonb(estimate) })
        .where('id', '=', batchId).execute();
      return;
    }
    if (batch.reference_snapshot !== null) {
      readFrozenReference(batch.reference_snapshot);
      if (batch.request_budget_used > 0) {
        const request = await this.getBatchRequest(batchId);
        const estimate = assertStandardizationRequestFits(withProtocolRepairFeedback(buildStandardizationRequest(request), batch));
        signal?.throwIfAborted();
        await this.database.updateTable('ai_job_batches').set({ planned_at: sql`now()`, request_estimate: jsonb(estimate) })
          .where('id', '=', batchId).execute();
      }
      return;
    }

    const ids = (batch.product_ids as unknown as string[]).map(BigInt);
    const inputRows = ids.length ? await this.database.selectFrom('ai_job_inputs as i')
      .innerJoin('ai_job_input_members as m', join => join.onRef('m.job_id', '=', 'i.job_id').onRef('m.input_id', '=', 'i.input_id'))
      .innerJoin('products as p', 'p.id', 'm.product_id')
      .innerJoin('shops as s', 's.id', 'p.shop_id')
      .select(['i.input_id', 'i.payload', 'i.input_bytes', 'i.estimated_tokens'])
      .where('i.job_id', '=', batch.job_id)
      .where('i.input_id', 'in', ids)
      .where('p.deleted_at', 'is', null)
      .where('s.deleted_at', 'is', null)
      .where('s.enabled', '=', true)
      .orderBy('i.input_id').orderBy('m.product_id')
      .execute() : [];
    const inputs = [...new Map(inputRows.map(row => [row.input_id.toString(), row])).values()];
    signal?.throwIfAborted();

    const catalog = await this.loadCandidateCatalog();
    if (catalog.index.documentCount === 0) throw new DomainConflictError('STANDARD_CATALOG_EMPTY', '已准入标准目录为空，请先完成目录维护');
    const candidateIds = new Set<string>();
    const plannedInputs = inputs.map(input => {
      const result = catalog.index.search(buildCandidateSearchQuery(input.payload));
      const candidateStandardProductIds = result.candidates.map(candidate => candidate.id);
      for (const id of candidateStandardProductIds) candidateIds.add(id);
      return {
        id: input.input_id.toString(),
        candidateStandardProductIds,
        stats: { scanned: result.stats.scanned, compared: result.stats.compared, truncated: result.stats.truncated },
      };
    });
    const reference: FrozenBatchReference = {
      reviewStage: 'generate', strategyVersion: 'approved-candidate-20261119-v1',
      catalogVersion: catalog.version.toString(),
      inputs: plannedInputs,
      candidates: [...candidateIds]
        .sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
        .flatMap(id => {
          const document = catalog.index.getDocument(id);
          return document ? [document] : [];
        }),
    };
    signal?.throwIfAborted();
    const references = new Map(reference.inputs.map(input => [input.id, input]));
    const requestPlan = planStandardizationRequests({ model: batch.model, candidates: reference.candidates, inputs: inputs.map(input => ({
      productId: input.input_id, payload: input.payload, candidateStandardProductIds: references.get(String(input.input_id))!.candidateStandardProductIds,
    })) }, readStandardizationRequestLimits());

    if (!requestPlan.length && inputs.length) throw new Error('batch has no request inputs');
    await this.database.transaction().execute(async tx => {
      const job = await tx.selectFrom('ai_jobs').select(['id', 'job_type', 'status', 'prompt_version', 'rule_version', 'pipeline_versions', 'pause_requested', 'cancel_requested'])
        .where('id', '=', batch.job_id).forUpdate().executeTakeFirstOrThrow();
      assertCurrentPipeline(job);
      if (job.pause_requested || job.cancel_requested || ['paused', 'cancelled', 'failed', 'succeeded'].includes(job.status)) throw new Error(`job status ${job.status} cannot prepare a batch`);
      const current = await tx.selectFrom('ai_job_batches').select(['step', 'reference_snapshot', 'round', 'request_budget_used', 'request_budget_limit'])
        .where('id', '=', batchId).where('job_id', '=', batch.job_id).forUpdate().executeTakeFirstOrThrow();
      if (current.step !== 'request' || current.reference_snapshot !== null) return;
      if (current.request_budget_used !== 0) throw new Error('cannot replan a reserved request');
      if (!requestPlan.length) {
        const emptyReference: FrozenBatchReference = { ...reference, inputs: [], candidates: [] };
        await tx.updateTable('ai_job_batches').set({
          input_bytes: 0n, estimated_tokens: 0n,
          reference_snapshot: jsonb(emptyReference as unknown as JsonValue), reference_version: catalog.version,
          planned_at: sql<Date>`now()`, request_estimate: jsonb({}),
        }).where('id', '=', batchId).execute();
        return;
      }
      const maximum = await tx.selectFrom('ai_job_batches').select(sql<bigint>`coalesce(max(batch_index), -1)`.as('index')).where('job_id', '=', batch.job_id).executeTakeFirstOrThrow();
      let nextIndex = maximum.index;
      const members = await tx.selectFrom('ai_job_input_members').select('input_id').where('job_id', '=', batch.job_id).where('input_id', 'in', ids).execute();
      const sizes = new Map(inputs.map(input => [input.input_id, input]));
      for (let index = 0; index < requestPlan.length; index++) {
        const group = requestPlan[index]!;
        const groupIds = new Set(group.request.inputs.map(input => input.productId));
        const frozen: FrozenBatchReference = { ...reference, inputs: reference.inputs.filter(input => groupIds.has(BigInt(input.id))), candidates: group.request.candidates };
        const fields = {
          product_ids: jsonb([...groupIds].map(String)), product_count: BigInt(members.filter(member => groupIds.has(member.input_id)).length),
          input_bytes: [...groupIds].reduce((sum, id) => sum + sizes.get(id)!.input_bytes, 0n),
          estimated_tokens: [...groupIds].reduce((sum, id) => sum + sizes.get(id)!.estimated_tokens, 0n),
          reference_snapshot: jsonb(frozen as unknown as JsonValue), reference_version: catalog.version, planned_at: sql<Date>`now()`,
          request_estimate: jsonb({ ...group.estimate, oversized: group.oversized }),
        };
        if (index === 0) await tx.updateTable('ai_job_batches').set(fields).where('id', '=', batchId).execute();
        else await tx.insertInto('ai_job_batches').values({ ...fields, job_id: batch.job_id, batch_index: ++nextIndex,
          status: 'queued', step: 'request', round: current.round, request_budget_limit: current.request_budget_limit }).execute();
      }
    });
  }

  /** Reserve a real provider attempt. Queue claims and local preparation do not consume this budget. */
  async reserveBatchRequest(batchId: bigint, claim?: { workerId?: string; attempt?: bigint; token?: string }): Promise<'reserved' | 'refresh' | 'skipped'> {
    const outcome = await this.database.transaction().execute(async tx => {
      const located = await tx.selectFrom('ai_job_batches').select('job_id').where('id', '=', batchId).executeTakeFirstOrThrow();
      const job = await tx.selectFrom('ai_jobs').select(['status', 'prompt_version', 'rule_version', 'pipeline_versions', 'pause_requested', 'cancel_requested', 'job_type', 'parent_identity_job_id'])
        .select(currentExecutionPipeline('ai_jobs').as('pipeline_current'))
        .where('id', '=', located.job_id).forUpdate().executeTakeFirstOrThrow();
      const batch = await tx.selectFrom('ai_job_batches').selectAll().where('id', '=', batchId).forUpdate().executeTakeFirstOrThrow();
      if (!job.pipeline_current) return 'stale_policy' as const;
      if (job.pause_requested || job.cancel_requested || ['paused', 'cancelled', 'failed', 'succeeded'].includes(job.status)) return 'inactive_job' as const;
      if (batch.step !== 'request' || batch.reference_snapshot === null) return 'reference_not_frozen' as const;
      if (claim?.workerId && (batch.status !== 'running' || batch.claimed_by !== claim.workerId || batch.lease_until === null || batch.lease_until <= new Date())) return 'stale_lease' as const;
      if (claim?.attempt !== undefined && batch.attempts !== claim.attempt) return 'stale_lease' as const;
      if (claim?.token !== undefined && batch.claim_token !== claim.token) return 'stale_lease' as const;

      // 资格变化不能抹除结果未知的请求，否则会导致重复计费。
      const unresolved = batch.request_budget_used - batch.confirmed_requests - batch.unknown_requests;
      if (batch.unknown_requests > 0) return 'request_outcome_unknown' as const;
      if (unresolved > 0) {
        await tx.updateTable('ai_job_batches').set({
          unknown_requests: batch.unknown_requests + unresolved, status: 'failed', error_source: 'request_outcome_unknown',
          error: 'request_outcome_unknown', claimed_by: null, claim_token: null, lease_until: null, finished_at: sql`now()`,
        }).where('id', '=', batchId).execute();
        return 'request_outcome_unknown' as const;
      }
      const inputIds = (batch.product_ids as unknown as string[]).map(BigInt);
      if (isAttributeJobType(job.job_type) && inputIds.length) {
        const snapshots = await tx.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', located.job_id).where('input_id', 'in', inputIds).where('output', 'is', null).execute();
        const productIds = snapshots.map(member => member.product_id);
        const sources = productIds.length ? await tx.selectFrom('products as p').innerJoin('shops as s', 's.id', 'p.shop_id').selectAll('p').where('p.id', 'in', productIds).where('p.deleted_at', 'is', null).where('s.deleted_at', 'is', null).where('s.enabled', '=', true).orderBy('p.id').forUpdate('p').execute() : [];
        const assignments = productIds.length ? await tx.selectFrom('standard_product_members as m')
          .innerJoin('standard_products as s', 's.id', 'm.standard_product_id')
          .select(['m.product_id', 'm.assignment_source', 's.display_revision', 's.canonical_family', 's.canonical_product', 's.canonical_tier'])
          .where('m.product_id', 'in', productIds).where('m.publication_state', '=', 'published')
          .$if(job.job_type === 'membership_features' || job.job_type === 'tag_extraction',
            q => q.where('s.verification_state', '=', 'verified').where('s.merged_into_id', 'is', null)).execute() : [];
        const manual = await readLatestManualDecisions(tx, productIds);
        const reused = new Set(await readSourceChangeReusedProducts(tx, assignments.filter(row => row.assignment_source === 'human').map(row => row.product_id)));
        for (const member of snapshots) {
          const product = sources.find(source => source.id === member.product_id);
          const assignment = assignments.find(row => row.product_id === member.product_id);
          const warrantyEligible = member.payload && typeof member.payload === 'object' && !Array.isArray(member.payload)
            && member.payload.warrantyEligible === true;
          const reasonCode = !product ? 'source_unavailable' : !assignment ? 'not_published' : assignment.assignment_source === 'human' && !reused.has(member.product_id) ? 'human_assignment'
            : job.job_type === 'membership_features' && !isAiMembership({ family: assignment.canonical_family ?? '', product: assignment.canonical_product ?? '', tier: assignment.canonical_tier ?? '' }) ? 'not_ai_membership'
            : job.job_type === 'membership_features' && !isDeepStrictEqual(
              membershipFeatureIdentity(member.payload as unknown as TagExtractionInput),
              { family: assignment.canonical_family, product: assignment.canonical_product, tier: assignment.canonical_tier }) ? 'revision_changed'
            : job.job_type === 'tag_extraction' && warrantyEligible !== isAiMembership({
              family: assignment.canonical_family ?? '', product: assignment.canonical_product ?? '', tier: assignment.canonical_tier ?? '',
            }) ? 'revision_changed'
            : product.standardization_locked ? 'product_locked' : product.content_version !== member.content_version || productFingerprint(product) !== member.fingerprint ? 'source_changed'
            : product.standardization_revision !== member.standardization_revision || assignment.display_revision !== member.display_revision ? 'revision_changed'
            : isManualDecisionForCurrentEvidence(manual.get(member.product_id), { content_version: product.content_version, content_fingerprint: productFingerprint(product) }) ? 'manual_decision' : null;
          if (!reasonCode) continue;
          const before = job.job_type === 'tag_extraction'
            ? await tx.selectFrom('product_tags').select(['name', 'value']).where('product_id', '=', member.product_id).execute() : [];
          const result = buildTagExtractionOutcome({ productId: member.input_id, tags: [], rejectedTags: [] }, before, { outcome: 'skipped', reasonCode });
          result.versions = tagExtractionVersions(member, job.pipeline_versions);
          await tx.updateTable('ai_job_input_members').set({ status: 'classified', reason_code: reasonCode, output: jsonb(result as unknown as JsonValue) }).where('job_id', '=', located.job_id).where('product_id', '=', member.product_id).execute();
        }
      }
      const currentReference = readFrozenReference(batch.reference_snapshot);
      const available = inputIds.length ? await tx.selectFrom('ai_job_input_members as m')
        .innerJoin('products as p', 'p.id', 'm.product_id')
        .innerJoin('shops as s', 's.id', 'p.shop_id')
        .select(['m.input_id', 'm.product_id', normalizedProductName('p.name').as('name_key')])
        .where('m.job_id', '=', located.job_id).where('m.input_id', 'in', inputIds)
        .where(sql<boolean>`m.reason_code is distinct from 'offer_unavailable'`)
        .where(q => isAttributeJobType(job.job_type) ? q('m.output', 'is', null) : q.val(true))
        .where('p.deleted_at', 'is', null).where('s.deleted_at', 'is', null).where('s.enabled', '=', true)
        .$if(!isAttributeJobType(job.job_type) && !!currentReference.repairReviewBatchId, query => query
          .whereRef('p.content_version', '=', 'm.content_version')
          .whereRef('p.content_fingerprint', '=', 'm.fingerprint')
          .whereRef('p.standardization_revision', '=', 'm.standardization_revision')
          .where('m.display_revision', '=', displayRevision('p'))
          .where('p.standardization_locked', '=', false).where(sql<boolean>`not ${currentManualDecision}`)
          .where('m.status', 'not in', ['classified', 'unclassified', 'cancelled']))
        .execute() : [];
      const reused = !isAttributeJobType(job.job_type) && currentReference.reviewStage === 'generate' && !batch.request_budget_used
        ? await this.reusePublishedNames(tx, located.job_id, available, 'running') : new Set<bigint>();
      const activeMembers = available.filter(member => !reused.has(member.input_id));
      const activeInputIds = [...new Set(activeMembers.map(member => member.input_id.toString()))].map(BigInt);
      const activeProductCount = activeMembers.length;
      const referenceInputSet = new Set(currentReference.inputs.map(input => input.id));
      const activeInputSet = new Set(activeInputIds.map(String));
      const referenceNeedsRefresh = activeInputIds.length !== inputIds.length
        || activeProductCount !== Number(batch.product_count)
        || activeInputIds.some(id => !referenceInputSet.has(id.toString()));
      if (!activeInputIds.length || referenceNeedsRefresh) {
        const inactiveInputIds = inputIds.filter(id => !activeInputSet.has(id.toString()) && !reused.has(id));
        const inactiveMembers = inputIds.length ? await tx.selectFrom('ai_job_input_members')
          .select(['input_id', 'product_id', 'content_version', 'fingerprint', 'standardization_revision'])
          .where('job_id', '=', located.job_id)
          .where('input_id', 'in', inputIds)
          .$if(activeMembers.length > 0, query => query.where('product_id', 'not in', activeMembers.map(member => member.product_id)))
          .where('status', 'not in', ['classified', 'unclassified', 'cancelled'])
          .execute() : [];
        if (inactiveMembers.length && isAttributeJobType(job.job_type)) {
          for (const member of inactiveMembers) {
            const reasonCode = 'source_unavailable';
            await tx.updateTable('ai_job_input_members').set({ status: 'classified', reason_code: reasonCode,
              output: jsonb({ ...buildTagExtractionOutcome({ productId: member.input_id, tags: [], rejectedTags: [] }, [], { outcome: 'skipped', reasonCode }),
                versions: tagExtractionVersions(member, job.pipeline_versions) } as unknown as JsonValue) })
              .where('job_id', '=', located.job_id).where('product_id', '=', member.product_id).where('output', 'is', null).execute();
          }
          if (inactiveInputIds.length) await tx.updateTable('ai_job_inputs').set({ status: 'succeeded', reason_code: 'source_unavailable' }).where('job_id', '=', located.job_id).where('input_id', 'in', inactiveInputIds).execute();
        }
        if (inactiveMembers.length && !isAttributeJobType(job.job_type)) {
          for (const member of inactiveMembers) {
            const reason = '商品资料、人工决定或商铺状态已变化，跳过模型判断';
            const reasonCode = 'source_changed';
            await tx.insertInto('ai_standardization_results').values({
              job_id: located.job_id, product_id: member.product_id, batch_id: batchId, input_id: member.input_id,
              content_version: member.content_version, fingerprint: member.fingerprint, status: 'unclassified',
              standard_product_id: null, tags: jsonb([]), evidence: jsonb([]), reason_code: reasonCode, reason,
              decision: jsonb({ id: member.input_id.toString(), status: 'unclassified', ruleIds: [], evidence: [], reasonCode, reason }),
              current_assignment_preserved: true, published_at: sql`now()`,
            }).onConflict(conflict => conflict.columns(['job_id', 'product_id']).doUpdateSet({
              batch_id: batchId, input_id: member.input_id, content_version: member.content_version, fingerprint: member.fingerprint,
              status: 'unclassified', standard_product_id: null, tags: jsonb([]), evidence: jsonb([]), reason_code: reasonCode, reason,
              current_assignment_preserved: true, published_at: sql`now()`,
            })).execute();
            await tx.updateTable('ai_job_input_members').set({ status: 'unclassified', reason_code: reasonCode })
              .where('job_id', '=', located.job_id).where('product_id', '=', member.product_id).execute();
            await tx.updateTable('ai_standardization_executions').set({ status: 'completed', completed_at: sql`now()` })
              .where('job_id', '=', located.job_id).where('product_id', '=', member.product_id).execute();
          }
          if (inactiveInputIds.length) await tx.updateTable('ai_job_inputs').set({ status: 'succeeded', reason_code: 'source_changed' })
            .where('job_id', '=', located.job_id).where('input_id', 'in', inactiveInputIds).execute();
        }
        if (!activeInputIds.length) {
          await tx.updateTable('ai_job_batches').set({
            product_ids: jsonb([]), product_count: 0n, input_bytes: 0n, estimated_tokens: 0n,
            step: 'done', status: 'succeeded', claimed_by: null, claim_token: null, lease_until: null, finished_at: sql`now()`,
          }).where('id', '=', batchId).execute();
          await finalizeAiJob(tx, located.job_id);
          await incrementJobProgress(tx, { jobId: located.job_id });
          return 'skipped' as const;
        }
        const referenceInputs = currentReference.inputs.filter(input => activeInputSet.has(input.id));
        const missingReferenceInput = activeInputIds.some(id => !referenceInputSet.has(id.toString()));
        const candidateIds = new Set(referenceInputs.flatMap(input => input.candidateStandardProductIds));
        const refreshedReference: FrozenBatchReference = {
          ...currentReference,
          inputs: referenceInputs,
          candidates: currentReference.candidates.filter(candidate => candidateIds.has(candidate.id)),
        };
        await tx.updateTable('ai_job_batches').set({
          product_ids: jsonb(activeInputIds.map(String)),
          product_count: BigInt(activeProductCount),
          reference_snapshot: missingReferenceInput ? null : jsonb(refreshedReference as unknown as JsonValue),
          reference_version: missingReferenceInput ? null : batch.reference_version,
          planned_at: missingReferenceInput ? null : batch.planned_at,
          request_estimate: missingReferenceInput || batch.request_estimate === null ? null : jsonb(batch.request_estimate as JsonValue),
        }).where('id', '=', batchId).execute();
        return 'refresh' as const;
      }
      if (batch.request_budget_used >= batch.request_budget_limit) {
        await tx.updateTable('ai_job_batches').set({ status: 'failed', error_source: 'request_budget_exhausted', error: 'request_budget_exhausted', claimed_by: null, claim_token: null, lease_until: null, finished_at: sql`now()` }).where('id', '=', batchId).execute();
        return 'request_budget_exhausted' as const;
      }
      await tx.updateTable('ai_job_batches').set({ request_budget_used: batch.request_budget_used + 1, error_source: null }).where('id', '=', batchId).execute();
      return 'reserved' as const;
    });
    if (outcome !== 'reserved' && outcome !== 'refresh' && outcome !== 'skipped') throw new Error(outcome);
    return outcome;
  }

  async recordBatchRequestOutcome(batchId: bigint, outcome: 'confirmed' | 'unknown' | 'local_failure',
    metadata?: AiBatchResultMetadata, claim?: { workerId?: string; attempt?: bigint; token?: string }): Promise<void> {
    await this.database.transaction().execute(async tx => {
      const batch = await tx.selectFrom('ai_job_batches').select(['request_budget_used', 'confirmed_requests', 'unknown_requests',
        'status', 'step', 'claimed_by', 'attempts', 'claim_token', 'lease_until'])
        .where('id', '=', batchId).forUpdate().executeTakeFirstOrThrow();
      const unresolved = batch.request_budget_used - batch.confirmed_requests - batch.unknown_requests;
      if (metadata && (!claim?.workerId || claim.attempt === undefined || !claim.token || batch.status !== 'running'
        || batch.step !== 'request' || batch.claimed_by !== claim.workerId || batch.attempts !== claim.attempt
        || batch.claim_token !== claim.token || !batch.lease_until || batch.lease_until <= new Date()
        || batch.request_budget_used < 1 || outcome !== 'confirmed' || batch.unknown_requests > 0)) throw new Error('stale batch response audit');
      if (unresolved < 1 && !metadata) return;
      await tx.updateTable('ai_job_batches').set({ ...(unresolved < 1 ? {} : outcome === 'confirmed'
        ? { confirmed_requests: batch.confirmed_requests + 1 }
        : outcome === 'unknown'
          ? { unknown_requests: batch.unknown_requests + 1, error_source: 'request_outcome_unknown' }
          : { request_budget_used: batch.request_budget_used - 1, error_source: 'local_failure' }),
        ...(metadata ? {
          response_diagnostic: metadata.responseDiagnostic ? jsonb(metadata.responseDiagnostic as unknown as JsonValue) : null,
          response_usage: metadata.usage ? jsonb(metadata.usage) : null,
          response_model: metadata.responseModel ?? null, response_id: metadata.responseId ?? null,
          response_ms: metadata.responseMs == null ? null : Math.max(0, Math.round(metadata.responseMs)),
        } : {}),
      })
        .where('id', '=', batchId).execute();
    });
  }

  async loadCandidateCatalog(): Promise<{ readonly version: bigint; readonly aliasPolicyVersion: string; readonly index: VersionedCandidateIndex }> {
    const target = await this.database.selectFrom('standardization_catalog_versions')
      .select(['version', 'alias_policy_version'])
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();
    if (this.candidateCatalog?.version === target.version
      && this.candidateCatalog.aliasPolicyVersion === target.alias_policy_version) return this.candidateCatalog;
    if (!this.candidateCatalog) return this.loadFullCandidateCatalog();

    const rows = await this.database.selectFrom('catalog_index_changes')
      .select(['version', 'standard_product_id', 'operation', 'document'])
      .where('version', '>', this.candidateCatalog.version)
      .where('version', '<=', target.version)
      .orderBy('version')
      .orderBy('id')
      .execute();
    const changes: CatalogIndexChange[] = rows.map(row => ({
      version: row.version,
      standardProductId: row.standard_product_id.toString(),
      operation: row.operation,
      ...(row.operation === 'upsert' ? { document: candidateDocument(row.document) } : {}),
    }));
    const applied = this.candidateCatalog.index.applyChanges(changes, target.version, {
      aliasPolicyVersion: target.alias_policy_version,
    });
    if (!applied.targetVersionReady) return this.loadFullCandidateCatalog();
    this.candidateCatalog = {
      version: applied.version,
      aliasPolicyVersion: target.alias_policy_version,
      index: this.candidateCatalog.index,
    };
    if (applied.compaction.required) {
      try {
        return await this.loadFullCandidateCatalog();
      } catch (error) {
        if (applied.compaction.blocksReady) throw error;
      }
    }
    return this.candidateCatalog;
  }

  private async loadFullCandidateCatalog(): Promise<{ readonly version: bigint; readonly aliasPolicyVersion: string; readonly index: VersionedCandidateIndex }> {
    const catalog = await this.database.transaction().execute(async tx => {
      const version = await tx.selectFrom('standardization_catalog_versions')
        .select(['version', 'alias_policy_version'])
        .where('id', '=', 1)
        .forShare()
        .executeTakeFirstOrThrow();
      const standards = await tx.selectFrom('standard_products as sp')
      .select(['sp.id', 'sp.name', 'sp.catalog_definition', 'sp.canonical_family', 'sp.canonical_product', 'sp.canonical_tier'])
      .where('sp.verification_state', '=', 'verified')
      .where('sp.merged_into_id', 'is', null)
      .where('sp.catalog_definition', 'is not', null)
      .orderBy('sp.id')
      .execute();
      const ids = standards.map(row => row.id);
      const aliases = ids.length ? await loadCatalogAliases(tx, ids) : [];
      const aliasOwners = new Map<string, Set<string>>();
      for (const alias of aliases) {
        const owners = aliasOwners.get(alias.normalized_alias) ?? new Set<string>();
        owners.add(alias.standard_product_id.toString());
        aliasOwners.set(alias.normalized_alias, owners);
      }
      const byStandard = new Map<string, string[]>();
      for (const alias of aliases) {
        if (aliasOwners.get(alias.normalized_alias)?.size !== 1) continue;
        const key = alias.standard_product_id.toString();
        const values = byStandard.get(key) ?? [];
        values.push(alias.alias);
        byStandard.set(key, values);
      }
      const documents: CandidateDocument[] = standards.flatMap(row => {
        if (!row.canonical_family || !row.canonical_product || !row.canonical_tier) return [];
        return [{ id: row.id.toString(), displayName: row.name, definition: row.catalog_definition!, family: row.canonical_family, product: row.canonical_product, tier: row.canonical_tier,
          aliases: byStandard.get(row.id.toString()) ?? [] }];
      });
      return {
        version: version.version,
        aliasPolicyVersion: version.alias_policy_version,
        index: VersionedCandidateIndex.build({
          version: version.version,
          aliasPolicyVersion: version.alias_policy_version,
          documents,
        }),
      };
    });
    this.candidateCatalog = catalog;
    return catalog;
  }

  /** Fetch product evidence for a tag_extraction batch (no candidate catalog needed). */
  async getTagExtractionBatchInputs(batchId: bigint): Promise<{ jobId: bigint; model: string; stage: 'warranty' | 'generate' | 'review' | 'repair'; proposals?: TagExtractionResponse; previousDecisions?: TagExtractionDecision[]; warrantyLabels?: WarrantyLabels; inputs: Array<{ productId: bigint; name: string; spec: string; sourceData: unknown; payload: JsonValue }> }> {
    const batch = await this.database.selectFrom('ai_job_batches as b')
      .innerJoin('ai_jobs as j', 'j.id', 'b.job_id')
      .select(['b.job_id', 'b.product_ids', 'b.reference_snapshot', 'j.model', 'j.job_type', 'j.prompt_version', 'j.rule_version', 'j.pipeline_versions'])
      .where('b.id', '=', batchId)
      .executeTakeFirstOrThrow();
    if (!isAttributeJobType(batch.job_type)) throw new Error('getTagExtractionBatchInputs called on non-tag_extraction batch');
    assertCurrentPipeline(batch);
    const productIds = (batch.product_ids as unknown as string[]).map(BigInt);
    const products = productIds.length ? await this.database.selectFrom('ai_job_input_members as m')
      .innerJoin('products as p', 'p.id', 'm.product_id')
      .innerJoin('shops as s', 's.id', 'p.shop_id')
      .select(['m.input_id', 'm.payload'])
      .where('m.job_id', '=', batch.job_id)
      .where('m.input_id', 'in', productIds)
      .where(sql<boolean>`m.reason_code is distinct from 'offer_unavailable'`)
      .where('p.deleted_at', 'is', null)
      .where('s.deleted_at', 'is', null)
      .where('s.enabled', '=', true)
      .orderBy('p.id')
      .execute() : [];
    const reference = batch.reference_snapshot as { reviewStage?: string; proposalBatchId?: string; repairReviewBatchId?: string; warrantyBatchId?: string } | null;
    const stage = readReviewStage(batch.reference_snapshot);
    if (stage === 'warranty' && batch.job_type !== 'tag_extraction') throw new Error('warranty requires a tag_extraction job');
    const activeInputs = new Set(products.map(product => String(product.input_id)));
    let warrantyLabels: WarrantyLabels | undefined;
    if (reference && Object.hasOwn(reference, 'warrantyBatchId')) {
      if (batch.job_type !== 'tag_extraction' || stage === 'warranty' || typeof reference.warrantyBatchId !== 'string'
        || !/^[1-9]\d*$/u.test(reference.warrantyBatchId)) throw new Error('warranty source is invalid');
      const checkpoint = await this.database.selectFrom('ai_job_batches').select(['validated_decision', 'step', 'status', 'reference_snapshot'])
        .where('id', '=', BigInt(reference.warrantyBatchId)).where('job_id', '=', batch.job_id).executeTakeFirstOrThrow();
      const document = checkpoint.validated_decision as unknown as { items?: Array<{ productId: string; warrantyLabels?: unknown }> } | null;
      if (checkpoint.step !== 'done' || checkpoint.status !== 'succeeded'
        || (checkpoint.reference_snapshot as Record<string, JsonValue> | null)?.reviewStage !== 'warranty'
        || document?.items?.length !== 1 || productIds.length !== 1 || document.items[0]!.productId !== String(productIds[0])) {
        throw new Error('warranty checkpoint is unavailable');
      }
      warrantyLabels = parseWarrantyResponse(JSON.stringify(document.items[0]!.warrantyLabels));
    }
    let proposals: import('./tag-extraction-request.js').TagExtractionResponse | undefined;
    if (stage === 'review') {
      if (!reference?.proposalBatchId || !/^[1-9]\d*$/u.test(reference.proposalBatchId)) throw new Error('tag review source is invalid');
      const extraction = await this.database.selectFrom('ai_job_batches').select(['validated_decision', 'step', 'status'])
        .where('id', '=', BigInt(reference.proposalBatchId)).where('job_id', '=', batch.job_id).executeTakeFirstOrThrow();
      const document = extraction.validated_decision as unknown as { items?: Array<{ productId: string; tags: StandardizationTag[]; rejectedTags: StandardizationTag[]; membershipKind?: import('@price-comparison/catalog/membership-policy').MembershipKind; membershipRefs?: number[] }> } | null;
      if (extraction.step !== 'done' || extraction.status !== 'succeeded' || !document || !Array.isArray(document.items)) throw new Error('tag extraction checkpoint is unavailable');
      proposals = { items: document.items.filter(item => activeInputs.has(item.productId)).map(item => ({
        id: item.productId, ...(batch.job_type === 'membership_features' ? { membershipKind: item.membershipKind, refs: item.membershipRefs } : {}), tags: [...item.tags, ...item.rejectedTags].map(tag => ({
          name: tag.name, value: tag.value,
        })),
      })) };
    }
    let previousDecisions: TagExtractionDecision[] | undefined;
    if (reference?.repairReviewBatchId) {
      if (!/^[1-9]\d*$/u.test(reference.repairReviewBatchId)) throw new Error('tag repair source is invalid');
      const previous = await this.database.selectFrom('ai_job_batches').select(['validated_decision', 'step', 'status', 'reference_snapshot'])
        .where('id', '=', BigInt(reference.repairReviewBatchId)).where('job_id', '=', batch.job_id).executeTakeFirstOrThrow();
      const document = previous.validated_decision as unknown as { items?: Array<Omit<TagExtractionDecision, 'productId'> & { productId: string }> } | null;
      const priorReference = previous.reference_snapshot as Record<string, JsonValue> | null;
      if (previous.step !== 'done' || previous.status !== 'succeeded' || !Array.isArray(document?.items)
        || priorReference?.reviewStage !== 'review' || priorReference.repairReviewBatchId !== undefined) {
        throw new Error('tag repair review checkpoint is unavailable');
      }
      previousDecisions = document.items.filter(item => activeInputs.has(item.productId))
        .map(item => ({ ...item, productId: BigInt(item.productId) }));
      if (previousDecisions.length !== activeInputs.size || new Set(previousDecisions.map(item => String(item.productId))).size !== activeInputs.size) {
        throw new Error('repair feedback does not match active inputs');
      }
    }
    return { jobId: batch.job_id, model: batch.model, stage, ...(proposals ? { proposals } : {}),
      ...(warrantyLabels ? { warrantyLabels } : {}),
      ...(previousDecisions ? { previousDecisions } : {}), inputs: [...new Map(products.map(p => [String(p.input_id), p])).values()].map(p => {
      const payload = p.payload as Record<string, JsonValue>;
      if (typeof payload.name !== 'string' || typeof payload.spec !== 'string') throw new Error('tag extraction evidence is not frozen');
      return { productId: p.input_id, name: payload.name, spec: payload.spec, sourceData: payload.sourceData, payload: p.payload };
    }) };
  }

  async getBatchRequest(batchId: bigint, includeInactive = false): Promise<Omit<StandardizationRequest, 'inputs'> & {
    jobId: bigint; stage: Exclude<ReviewStage, 'warranty'>; proposals?: ParsedStandardizationResponse; repairReviewBatchId?: string; reviewRepairRound?: number;
    inputs: Array<StandardizationRequest['inputs'][number] & { fingerprint: string }>;
  }> {
    const batch = await this.database.selectFrom('ai_job_batches as b').innerJoin('ai_jobs as j', 'j.id', 'b.job_id').select(['b.job_id', 'b.product_ids', 'b.reference_snapshot', 'j.job_type', 'j.model', 'j.prompt_version', 'j.rule_version', 'j.pipeline_versions']).where('b.id', '=', batchId).executeTakeFirstOrThrow();
    assertCurrentPipeline(batch);
    if (batch.reference_snapshot === null) throw new Error('batch reference snapshot is not frozen');
    const reference = readFrozenReference(batch.reference_snapshot);
    const stage = readReviewStage(reference);
    if (stage === 'warranty' || (stage === 'repair' && !reference.repairReviewBatchId)
      || (stage === 'generate' && reference.repairReviewBatchId)) throw new Error('Invalid identity review stage lineage');
    const ids = (batch.product_ids as unknown as string[]).map(BigInt);
    const inputRows = await this.database.selectFrom('ai_job_inputs as i')
      .innerJoin('ai_job_input_members as m', join => join.onRef('m.job_id', '=', 'i.job_id').onRef('m.input_id', '=', 'i.input_id'))
      .innerJoin('products as p', 'p.id', 'm.product_id')
      .innerJoin('shops as s', 's.id', 'p.shop_id')
      .select(['i.input_id', 'i.fingerprint', 'i.payload'])
      .where('i.job_id', '=', batch.job_id).where('i.input_id', 'in', ids)
      .where(sql<boolean>`m.reason_code is distinct from 'offer_unavailable'`)
      .where(eb => includeInactive ? eb.val(true) : eb.and([eb('p.deleted_at', 'is', null), eb('s.deleted_at', 'is', null), eb('s.enabled', '=', true)]))
      .orderBy('i.input_id').orderBy('m.product_id').execute();
    const inputs = [...new Map(inputRows.map(row => [row.input_id.toString(), row])).values()];
    const references = new Map(reference.inputs.map(input => [input.id, input.candidateStandardProductIds]));
    let proposals: ParsedStandardizationResponse | undefined;
    if (reference.reviewStage === 'review') {
      if (!reference.proposalBatchId || !/^[1-9]\d*$/u.test(reference.proposalBatchId)) throw new Error('standardization review source is invalid');
      const generation = await this.database.selectFrom('ai_job_batches').select(['validated_decision', 'step', 'status'])
        .where('id', '=', BigInt(reference.proposalBatchId)).where('job_id', '=', batch.job_id).executeTakeFirstOrThrow();
      if (generation.step !== 'done' || generation.status !== 'succeeded' || !generation.validated_decision) throw new Error('standardization generation checkpoint is unavailable');
      const document = generation.validated_decision;
      assertStandardizationCheckpoint(document);
      const active = new Set(inputs.map(input => String(input.input_id)));
      const items = document.items.filter(item => active.has(item.id));
      proposals = { items, missingIds: document.missingIds.filter(id => active.has(id)) };
    }
    let repairFeedback: StandardizationDecision[] | undefined;
    if (stage === 'repair') {
      const source = await this.database.selectFrom('ai_job_batches').select(['validated_decision', 'reference_snapshot', 'decision_saved_at', 'step'])
        .where('id', '=', BigInt(reference.repairReviewBatchId!)).where('job_id', '=', batch.job_id).executeTakeFirstOrThrow();
      const sourceReference = readFrozenReference(source.reference_snapshot);
      if (!source.decision_saved_at || !['publish', 'done'].includes(source.step)
        || sourceReference.reviewStage !== 'review' || sourceReference.repairReviewBatchId) {
        throw new Error('standardization repair checkpoint is unavailable');
      }
      assertStandardizationCheckpoint(source.validated_decision);
      const active = new Set(inputs.map(input => String(input.input_id)));
      repairFeedback = source.validated_decision.items.filter(item => active.has(item.id));
      if (repairFeedback.length !== active.size || repairFeedback.some(item => !needsStandardizationRepair(item))) {
        throw new Error('standardization repair feedback does not match inputs');
      }
    }
    return { jobId: batch.job_id, model: batch.model, stage, ...(proposals ? { proposals } : {}),
      ...(reference.repairReviewBatchId ? { repairReviewBatchId: reference.repairReviewBatchId } : {}),
      ...(reference.reviewRepairRound !== undefined ? { reviewRepairRound: reference.reviewRepairRound } : {}),
      ...(repairFeedback ? { repairFeedback } : {}),
      candidates: reference.candidates, inputs: inputs.map((row) => ({ productId: row.input_id, fingerprint: row.fingerprint, payload: row.payload, candidateStandardProductIds: references.get(row.input_id.toString()) ?? [] })) };
  }

  /** Checkpoint and confirm the frozen stage before queueing review or publication. */
  async checkpointTagExtractionBatchDecision(jobId: bigint, batchId: bigint, items: TagExtractionDecision[], metadata: AiBatchResultMetadata = {}, claim?: { workerId?: string; attempt?: bigint; token?: string }, stage?: ReviewStage): Promise<void> {
    await executeReviewCheckpoint(this.database, {
      jobId, batchId, inputIds: items.map(item => item.productId), metadata, claim, stage,
      reviewRequired: job => job.job_type !== 'text_review',
      plan: async ({ tx, job, stage, reference }) => {
      if (!isAttributeJobType(job.job_type)) throw new Error('attribute checkpoint requires an attribute job');
      for (const item of items) if (item.warrantyLabels !== undefined) parseWarrantyResponse(JSON.stringify(item.warrantyLabels));
      if (job.job_type === 'tag_extraction' && stage === 'review'
        && items.some(item => (item.warrantyLabels !== undefined) !== (typeof reference?.warrantyBatchId === 'string'))) {
        throw new Error('Reviewed warranty labels must match the frozen warranty stage');
      }
      if (stage === 'warranty') {
        if (job.job_type !== 'tag_extraction' || items.length !== 1
          || items.some(item => item.tags.length || item.rejectedTags.length)) throw new Error('Invalid warranty checkpoint');
        parseWarrantyResponse(JSON.stringify(items[0]!.warrantyLabels));
        const input = await tx.selectFrom('ai_job_inputs').select('payload').where('job_id', '=', jobId)
          .where('input_id', '=', items[0]!.productId).executeTakeFirstOrThrow();
        if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)
          || input.payload.warrantyEligible !== true) throw new Error('Warranty input is not an AI membership');
      }
      if (job.job_type === 'membership_features') {
        const members = await tx.selectFrom('ai_job_input_members').select(['input_id', 'payload'])
          .where('job_id', '=', jobId).where('input_id', 'in', items.map(item => item.productId)).execute();
        let original: Map<string, TagExtractionDecision> | undefined;
        if (stage === 'review') {
          if (typeof reference?.proposalBatchId !== 'string' || !/^[1-9]\d*$/u.test(reference.proposalBatchId)) throw new Error('Membership review source is invalid');
          const extraction = await tx.selectFrom('ai_job_batches').select(['validated_decision', 'status', 'step'])
            .where('id', '=', BigInt(reference.proposalBatchId)).where('job_id', '=', jobId).executeTakeFirstOrThrow();
          const source = extraction.validated_decision as unknown as { items?: Array<Omit<TagExtractionDecision, 'productId'> & { productId: string }> } | null;
          if (extraction.status !== 'succeeded' || extraction.step !== 'done' || !Array.isArray(source?.items)) throw new Error('Membership proposal checkpoint is unavailable');
          original = new Map(source.items.map(item => [item.productId, { ...item, productId: BigInt(item.productId) }]));
        }
        for (const item of items) {
          if (!Array.isArray(item.tags) || item.tags.length || !Array.isArray(item.rejectedTags) || item.rejectedTags.length) {
            throw new Error('Membership feature result must not contain tags');
          }
          const member = members.find(member => member.input_id === item.productId);
          if (!member) throw new Error('Membership feature input is missing');
          assertMembershipFeatureKind(item.membershipKind, member.payload as unknown as TagExtractionInput);
          assertMembershipFeatureRefs(item.membershipRefs, member.payload as unknown as TagExtractionInput);
          if (stage === 'review') {
            assertMembershipFeatureReviewFeedback(item.membershipReview, member.payload as unknown as TagExtractionInput);
            const proposal = original!.get(String(item.productId));
            if (item.reviewed !== true || item.classificationReviewed !== item.membershipReview.classificationDecision
              || !proposal || proposal.membershipKind !== item.membershipKind || !isDeepStrictEqual(proposal.membershipRefs, item.membershipRefs)) {
              throw new Error('Membership feature review changed its proposal or verdict');
            }
          } else if (item.reviewed !== undefined || item.classificationReviewed !== undefined || item.membershipReview !== undefined) {
            throw new Error('Membership generation cannot supply review decisions');
          }
        }
      }
      if (job.job_type === 'tag_extraction' && stage === 'review'
        && items.some(item => item.reviewed !== true || typeof item.complete !== 'boolean' || !Array.isArray(item.reviewDecisions))) {
        throw new Error('Tag review requires boolean completeness and reviewed candidates');
      }

      const document = (selected: readonly TagExtractionDecision[]) =>
        ({ items: selected.map(item => ({ ...item, productId: String(item.productId) })) }) as unknown as JsonValue;
      const ids = (selected: readonly TagExtractionDecision[]) => selected.map(item => item.productId);
      if (stage === 'warranty') return { document: document(items), next: [{ stage: 'generate', inputIds: ids(items) }] };
      if (job.job_type === 'text_review') return { document: document(items), next: [], publication: { inputIds: ids(items) } };
      const workflow = planReviewWorkflow(stage, items, reference,
        job.job_type === 'membership_features' ? needsMembershipFeatureRepair : needsTagRepair);
      if (workflow.review.length) return { document: document(items), next: [{ stage: 'review', inputIds: ids(workflow.review) }] };
      if (!workflow.repair.length) return { document: document(items), next: [], publication: { inputIds: ids(workflow.publish) } };
      const next: NextReviewBatch[] = [];
      if (workflow.publish.length) next.push({ stage: 'review', inputIds: ids(workflow.publish), document: document(workflow.publish) });
      next.push({ stage: 'repair', inputIds: ids(workflow.repair) });
      return { document: document(items), next };
      },
    });
  }

  async publishTagExtractionBatch(batchId: bigint, claim?: { workerId?: string; attempt?: bigint; token?: string }): Promise<void> {
    await this.database.transaction().execute(async tx => {
      const context = await lockReviewPublication(tx, batchId, claim);
      if (!context) return;
      const { job, batch } = context;
      if (!isAttributeJobType(job.job_type)) throw new Error('attribute publication requires an attribute job');
      const jobId = job.id;
      const document = batch.validated_decision as unknown as { items?: Array<Omit<TagExtractionDecision, 'productId'> & { productId: string }> } | null;
      if (!document || !Array.isArray(document.items) || document.items.some(item => !item || typeof item.productId !== 'string'
        || !/^[1-9]\d*$/u.test(item.productId) || !Array.isArray(item.tags) || !Array.isArray(item.rejectedTags))) throw new Error('tag checkpoint is invalid');
      const items = document.items.map(item => ({ ...item, productId: BigInt(item.productId) }));
      const ids = (batch.product_ids as unknown as string[]).map(BigInt);
      const expected = new Set(ids.map(String));
      if (items.length !== expected.size || new Set(items.map(item => String(item.productId))).size !== items.length
        || items.some(item => !expected.has(String(item.productId)))) throw new Error('tag extraction decision does not match batch inputs');
      const featureTask = job.job_type === 'membership_features';
      const textTask = job.job_type === 'text_review';
      if (featureTask) for (const item of items) {
        if (!Array.isArray(item.tags) || item.tags.length || !Array.isArray(item.rejectedTags) || item.rejectedTags.length) {
          throw new Error('Membership feature result must not contain tags');
        }
        if (item.membershipKind !== undefined) assertMembershipFeatureKind(item.membershipKind);
      }
      const members = ids.length ? await tx.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', jobId).where('input_id', 'in', ids).orderBy('product_id').execute() : [];
      const productIds = members.map(member => member.product_id);
      // Match crawler lock order: shop source first, then product evidence.
      if (productIds.length) await tx.selectFrom('shops').select('id')
        .where('id', 'in', tx.selectFrom('products').select('shop_id').where('id', 'in', productIds))
        .orderBy('id').forShare().execute();
      const products = productIds.length ? await tx.selectFrom('products as p').innerJoin('shops as s', 's.id', 'p.shop_id')
        .selectAll('p').select(['s.url as shop_url', 's.protocol as shop_protocol', 's.platform as shop_platform'])
        .where('p.id', 'in', productIds).where('p.deleted_at', 'is', null)
        .where('s.deleted_at', 'is', null).where('s.enabled', '=', true).orderBy('p.id').forUpdate('p').execute() : [];
      const current = new Map(products.map(product => [product.id, product]));
      const manual = await readLatestManualDecisions(tx, productIds);
      const memberships = productIds.length ? await tx.selectFrom('standard_product_members as m')
        .innerJoin('standard_products as sp', 'sp.id', 'm.standard_product_id')
        .select(['m.product_id', 'm.assignment_source', 'm.standard_product_id', 'sp.display_revision', 'sp.canonical_family', 'sp.canonical_product', 'sp.canonical_tier'])
        .where('m.product_id', 'in', productIds).where('m.publication_state', '=', 'published')
        .where('sp.verification_state', '=', 'verified').where('sp.merged_into_id', 'is', null)
        .orderBy('sp.id').orderBy('m.product_id').forShare(['m', 'sp'])
        .$if(featureTask, query => query.skipLocked()).execute() : [];
      const reused = new Set(await readSourceChangeReusedProducts(tx, memberships.filter(row => row.assignment_source === 'human').map(row => row.product_id)));
      const byInput = new Map(items.map(item => [item.productId, item]));
      // Revalidate the complete response against every frozen member before any writes.
      const decisions = new Map<bigint, TagExtractionDecision>(members.flatMap((member): Array<readonly [bigint, TagExtractionDecision]> => {
        const item = byInput.get(member.input_id);
        if (!item) return [];
        if (featureTask) {
          if (item.membershipKind !== undefined) assertMembershipFeatureKind(item.membershipKind, member.payload as unknown as TagExtractionInput);
          assertMembershipFeatureRefs(item.membershipRefs, member.payload as unknown as TagExtractionInput);
          assertMembershipFeatureReviewFeedback(item.membershipReview, member.payload as unknown as TagExtractionInput);
          if (item.classificationReviewed !== item.membershipReview.classificationDecision) throw new Error('Membership review verdict differs from feedback');
          const decision: TagExtractionDecision = { productId: item.productId, tags: [], rejectedTags: [],
            membershipKind: item.membershipKind, reviewed: item.reviewed, classificationReviewed: item.classificationReviewed,
            membershipReview: item.membershipReview };
          return [[member.product_id, decision] as const];
        }
        if (textTask) {
          const text = readTextEvidence(member.payload);
          if (!text || item.textReview === undefined) throw new Error('Product text review is missing');
          const textReview = validateTextReview(item.textReview, text);
          return [[member.product_id, { productId: item.productId, tags: [], rejectedTags: [],
            reviewed: true, complete: true, textReview }] as const];
        }
        if (item.reviewed !== true || typeof item.complete !== 'boolean' || !Array.isArray(item.reviewDecisions)) {
          throw new Error('Reviewed tags and completeness are missing from publication');
        }
        const validated = validateReviewedTagExtractionDecision(member.input_id, item.tags, item.rejectedTags, member.payload, item.reviewDecisions, item.complete, item.reviewFeedback);
        const eligible = member.payload && typeof member.payload === 'object' && !Array.isArray(member.payload)
          && member.payload.warrantyEligible === true;
        if (eligible !== (item.warrantyLabels !== undefined)) throw new Error('Warranty result does not match frozen membership scope');
        const warrantyLabels = eligible ? parseWarrantyResponse(JSON.stringify(item.warrantyLabels)) : undefined;
        return [[member.product_id, { ...validated, ...(warrantyLabels ? { warrantyLabels } : {}),
          ...(item.attempts ? { attempts: item.attempts } : {}) }] as const];
      }));
      let changed = false;
      const inputFailures = new Map<bigint, string>();

      for (const member of members) {
        if (member.output !== null) continue;
        const product = current.get(member.product_id);
        const membership = memberships.find(row => row.product_id === member.product_id);
        const decision = decisions.get(member.product_id)!;
        const text = textTask ? readTextEvidence(member.payload) : null;
        const source = member.payload && typeof member.payload === 'object' && !Array.isArray(member.payload) ? member.payload.shopSource : null;
        const sourceMatches = source && typeof source === 'object' && !Array.isArray(source)
          && Object.keys(source).length === 3 && source.url === product?.shop_url
          && source.protocol === product?.shop_protocol && source.platform === product?.shop_platform;
        const standardIdentity = membership ? { family: membership.canonical_family ?? '',
          product: membership.canonical_product ?? '', tier: membership.canonical_tier ?? '' } : undefined;
        const previousFeatures = featureTask && product ? readCurrentMembershipFeatures(product.membership_features, product, standardIdentity) : null;
        const warrantyEligible = member.payload && typeof member.payload === 'object' && !Array.isArray(member.payload)
          && member.payload.warrantyEligible === true;
        const before = featureTask || textTask ? []
          : await tx.selectFrom('product_tags').select(['name', 'value']).where('product_id', '=', member.product_id).orderBy('name').orderBy('value').execute();
        const skip = !product ? 'source_unavailable' : !membership ? 'not_published' : membership.assignment_source === 'human' && !reused.has(member.product_id) ? 'human_assignment'
          : featureTask && !isAiMembership({ family: membership.canonical_family ?? '', product: membership.canonical_product ?? '', tier: membership.canonical_tier ?? '' }) ? 'not_ai_membership'
          : featureTask && !isDeepStrictEqual(membershipFeatureIdentity(member.payload as unknown as TagExtractionInput), standardIdentity) ? 'revision_changed'
          : !featureTask && !textTask && warrantyEligible !== isAiMembership({
            family: membership.canonical_family ?? '', product: membership.canonical_product ?? '', tier: membership.canonical_tier ?? '',
          }) ? 'revision_changed'
          : product.standardization_locked ? 'product_locked'
          : product.content_version !== member.content_version || productFingerprint(product) !== member.fingerprint ? 'source_changed'
          : text && (!sourceMatches || projectShopText(product.source_data)?.hash !== text.hash) ? 'text_review_source_changed'
          : !sourceMatches ? 'source_changed'
          : product.standardization_revision !== member.standardization_revision || membership.display_revision !== member.display_revision ? 'revision_changed'
          : isManualDecisionForCurrentEvidence(manual.get(member.product_id), { content_version: product.content_version, content_fingerprint: productFingerprint(product) }) ? 'manual_decision' : null;
        const classificationRejected = featureTask
          && (decision.reviewed !== true || decision.classificationReviewed !== true || !decision.membershipKind || decision.membershipKind === 'unclassified');
        const result = buildTagExtractionOutcome(decision, before,
          skip ? { outcome: 'skipped', reasonCode: skip } : classificationRejected ? { outcome: 'failed', reasonCode: 'classification_review_rejected' } : undefined);
        result.versions = tagExtractionVersions(member, job.pipeline_versions);
        if (featureTask && decision) {
          result.proposedMembershipKind = decision.membershipKind;
          result.classificationReviewed = decision.classificationReviewed;
        }
        if (featureTask && !skip && !classificationRejected && decision && product
          && decision.membershipKind && decision.membershipKind !== 'unclassified') {
          assertMembershipFeatureKind(decision.membershipKind, { id: String(product.id), name: product.name, standardIdentity });
          const features = buildMembershipFeatures([], product, [], decision.membershipKind);
          result.classification = features.decision;
          result.outcome = previousFeatures?.decision.kind === features.decision.kind ? 'unchanged' : 'updated';
          if (!isDeepStrictEqual(product.membership_features, features)) changed = true;
          await tx.updateTable('products').set({ membership_features: jsonb(features as unknown as JsonValue) }).where('id', '=', product.id).execute();
        }
        if (!featureTask && !textTask && !skip && decision && result.diff.length) {
          await tx.deleteFrom('product_tags').where('product_id', '=', member.product_id).execute();
          const tags = resolveTagExtractionFacts(decision);
          if (tags.length) await tx.insertInto('product_tags').values(tags.map(({ name, value }) => ({ product_id: member.product_id, name, value: jsonb(value) }))).execute();
          changed = true;
        }
        if (textTask && !skip && decision?.reviewed && decision.textReview && text) {
          const stored = { version: TEXT_REVIEW_VERSION, contentVersion: String(member.content_version),
            fingerprint: member.fingerprint, source, textHash: text.hash, review: decision.textReview };
          result.outcome = isDeepStrictEqual(product!.text_review, stored) ? 'unchanged' : 'updated';
          if (!isDeepStrictEqual(product!.text_review, stored)) {
            await tx.updateTable('products').set({ text_review: jsonb(stored as unknown as JsonValue) }).where('id', '=', member.product_id).execute();
            changed = true;
          }
        }
        if (result.outcome === 'failed' || result.outcome === 'partial_success') {
          inputFailures.set(member.input_id, result.reasonCode ?? 'tag_review_incomplete');
        }
        await tx.updateTable('ai_job_input_members').set({ status: classificationRejected || result.outcome === 'failed' ? 'failed' : 'classified', reason_code: result.reasonCode, output: jsonb(result as unknown as JsonValue) }).where('job_id', '=', jobId).where('product_id', '=', member.product_id).execute();

      }
      if (changed) await bumpCatalogVersion(tx);
      for (const id of ids) {
        await tx.updateTable('ai_job_inputs').set({
          status: inputFailures.has(id) ? 'failed' : 'succeeded',
          reason_code: inputFailures.get(id) ?? null,
        }).where('job_id', '=', jobId).where('input_id', '=', id).execute();
      }


      await completeReviewPublication(tx, context);
    });
  }

  async persistBatchDecision(jobId: bigint, batchId: bigint, decision: ParsedStandardizationResponse, metadata: AiBatchResultMetadata = {}, claim?: { workerId?: string; attempt?: bigint; token?: string }, stage?: ReviewStage): Promise<void> {
    if (Object.hasOwn(decision, 'identities')) throw new Error('standardization checkpoint uses an obsolete identity protocol');
    assertStandardizationCheckpoint({ items: decision.items, missingIds: decision.missingIds });
    const request = await this.getBatchRequest(batchId, true);
    if (stage && stage !== request.stage) throw new Error('standardization checkpoint stage does not match frozen batch');
    stage = request.stage;
    if (stage !== 'review' && decision.items.some(item => item.review !== undefined || item.reasonCode === 'review_rejected')) {
      throw new Error('standardization generation cannot supply review decisions');
    }
    validateStandardizationEvidence({ items: decision.items, missingIds: decision.missingIds },
      request.inputs.map(input => ({ id: String(input.productId), payload: input.payload, candidateStandardProductIds: input.candidateStandardProductIds })), request.candidates);
    if (decision.missingIds.length) throw new Error('standardization decision does not match batch inputs');
    const needsReview = decision.items.some(isReviewableStandardizationDecision);
    const workflow = planReviewWorkflow(stage, decision.items, request, needsStandardizationRepair);
    const reviewPlan = workflow.review.length && needsReview ? planStandardizationReviewRequests(request, decision, readStandardizationRequestLimits()) : undefined;
    const repairCatalog = workflow.repair.length
      ? await this.loadCandidateCatalog() : undefined;
    const repairPlan = repairCatalog
      ? planStandardizationRepairs(request, decision.items, repairCatalog.index, readStandardizationRequestLimits()) : [];
    await executeReviewCheckpoint(this.database, {
      jobId, batchId, inputIds: decision.items.map(item => BigInt(item.id)), metadata, claim, stage,
      plan: async ({ tx, job, batch, stage }) => {
      if (isAttributeJobType(job.job_type) || stage === 'warranty') throw new Error('identity checkpoint requires an identity job');
      const reference = readFrozenReference(batch.reference_snapshot);
      const candidatesByInput = new Map(reference.inputs.map(input => [input.id, new Set(input.candidateStandardProductIds)]));
      for (const item of decision.items) {
        if (item.identity?.kind === 'existing' && !candidatesByInput.get(item.id)?.has(item.identity.standardProductId)) {
          throw new Error(`standardization decision references an unfrozen candidate for input ${item.id}`);
        }
      }
      if (stage === 'review') {
        if (!request.proposals || decision.items.some(item => isReviewableStandardizationDecision(item) && typeof item.review?.approved !== 'boolean')) throw new Error('standardization review votes are missing');
        const reviewed = parseStandardizationReviewResponse(JSON.stringify({ items: decision.items.filter(item => item.review !== undefined)
          .map(item => ({ id: item.id, approved: item.review!.approved, code: item.review!.code, evidence: item.review!.evidence })) }), request.proposals, request);
        const bounded = validateStandardizationEvidence(reviewed, request.inputs.map(input => ({ id: String(input.productId), payload: input.payload, candidateStandardProductIds: input.candidateStandardProductIds })), request.candidates);
        if (!isDeepStrictEqual({ items: decision.items, missingIds: decision.missingIds }, bounded)) throw new Error('standardization review changed its original proposals');
      }

      const document = { items: decision.items, missingIds: decision.missingIds } as unknown as JsonValue;
      const next: NextReviewBatch[] = [];
      if (workflow.review.length && needsReview) {
        for (const group of reviewPlan!) {
          const ids = new Set(group.request.inputs.map(input => String(input.productId)));
          next.push({
            stage: 'review', inputIds: [...ids].map(BigInt),
            reference: { ...reference, inputs: reference.inputs.filter(input => ids.has(input.id)),
              candidates: group.request.candidates } as unknown as Record<string, JsonValue>,
            estimate: { ...group.estimate, oversized: group.oversized },
            inputBytes: group.request.inputs.reduce((sum, input) => sum + estimateInputSize(input.payload).inputBytes, 0),
            estimatedTokens: group.request.inputs.reduce((sum, input) => sum + estimateInputSize(input.payload).estimatedTokens, 0),
          });
        }
        return { document, next };
      }
      const repairIds = new Set(repairPlan.flatMap(group => group.request.inputs.map(input => String(input.productId))));
      for (const group of repairPlan) {
        next.push({
          stage: 'repair', inputIds: group.request.inputs.map(input => input.productId),
          reference: {
            strategyVersion: reference.strategyVersion, catalogVersion: String(repairCatalog!.version),
            candidates: group.request.candidates,
            inputs: group.request.inputs.map(input => ({
              id: String(input.productId), candidateStandardProductIds: input.candidateStandardProductIds, stats: group.stats,
            })),
          } as unknown as Record<string, JsonValue>,
          referenceVersion: repairCatalog!.version, estimate: group.estimate,
          inputBytes: group.request.inputs.reduce((sum, input) => sum + estimateInputSize(input.payload).inputBytes, 0),
          estimatedTokens: group.request.inputs.reduce((sum, input) => sum + estimateInputSize(input.payload).estimatedTokens, 0),
        });
      }
      const publishIds = decision.items.filter(item => !repairIds.has(item.id)).map(item => BigInt(item.id));
      const members = publishIds.length ? await tx.selectFrom('ai_job_input_members').select(['product_id', 'input_id'])
        .where('job_id', '=', jobId).where('input_id', 'in', publishIds).orderBy('product_id').execute() : [];
      const plan = planPublicationUnits(publicationMembers(members, decision));
      return { document, next, publication: { inputIds: publishIds, plan } };
      },
    });
  }

  async publishBatch(batchId: bigint, claim?: { workerId?: string; attempt?: bigint; token?: string }): Promise<void> {
    const active = await this.database.transaction().execute(async tx => {
      const context = await lockReviewPublication(tx, batchId, claim);
      if (context && isAttributeJobType(context.job.job_type)) throw new Error('identity publication requires an identity job');
      return context !== null;
    });
    if (!active) return;
    const units = await this.database.selectFrom('ai_publication_units').select('id')
      .where('batch_id', '=', batchId).where('status', 'in', ['queued', 'running']).orderBy('unit_index').execute();
    for (const unit of units) await this.publishUnit(batchId, unit.id, claim);
    await this.database.transaction().execute(async tx => {
      const context = await lockReviewPublication(tx, batchId, claim);
      if (context) await completeReviewPublication(tx, context);
    });
  }

  private async publishUnit(batchId: bigint, unitId: bigint, claim?: { workerId?: string; attempt?: bigint; token?: string }): Promise<void> {
    await this.database.transaction().execute(async tx => {
      const context = await lockReviewPublication(tx, batchId, claim);
      if (!context) return;
      const { job, batch } = context;
      const unit = await tx.selectFrom('ai_publication_units').selectAll().where('id', '=', unitId).where('batch_id', '=', batchId).forUpdate().executeTakeFirstOrThrow();
      if (unit.status === 'succeeded') return;
      if (!['queued', 'running'].includes(unit.status)) throw new Error(`publication unit status ${unit.status} cannot publish`);
      await tx.updateTable('ai_publication_units').set({ status: 'running', started_at: sql`coalesce(started_at, now())`, error: null }).where('id', '=', unitId).execute();

      const document = batch.validated_decision;
      assertStandardizationCheckpoint(document);
      const reference = readFrozenReference(batch.reference_snapshot);
      const reviewed = reference.reviewStage === 'review';
      if (!reviewed || document.items.some(item => typeof item.review?.approved !== 'boolean'
        || isReviewableStandardizationDecision(item) && item.review.approved !== true)) {
        throw new Error('standardization publication requires reviewed decisions');
      }
      const productIds = (unit.product_ids as unknown as string[]).map(BigInt);
      await this.publishIdentities(tx, job.id, productIds, { batchId, reference, document });
      await tx.updateTable('ai_publication_units').set({ status: 'succeeded', completed_at: sql`now()`, error: null }).where('id', '=', unitId).execute();
      await tx.updateTable('ai_job_batches').set({ publication_cursor: sql`publication_cursor + 1` }).where('id', '=', batchId).execute();
      await incrementJobProgress(tx, { jobId: job.id });
    });
  }

  private async reusePublishedNames(tx: Transaction<DatabaseSchema>, jobId: bigint,
    members: Array<{ product_id: bigint; name_key: string }>, stage: 'queued' | 'running') {
    const targets = await publishedNameTargets(tx, jobId, members.map(member => member.name_key));
    const names = [...targets.keys()].filter(name => targets.get(name));
    if (!names.length) return new Set<bigint>();
    const locked = await sql<{ name: string }>`select name from unnest(${names}::text[]) as names(name)
      where pg_try_advisory_xact_lock(hashtextextended(name, 0))`.execute(tx);
    const lockedNames = new Set(locked.rows.map(row => row.name));
    const productIds = members.filter(member => lockedNames.has(member.name_key)).map(member => member.product_id);
    const result = await this.publishIdentities(tx, jobId, productIds);
    if (result.processed) {
      await tx.updateTable('ai_job_inputs').set({ status: 'succeeded' }).where('job_id', '=', jobId)
        .where(sql<boolean>`input_id = any(${[...result.inputs].map(String)}::bigint[])`).execute();
      await tx.updateTable('ai_jobs').set({ classified: sql`classified + ${result.classified}`, processed: sql`processed + ${result.processed}`,
        unclassified: sql`unclassified + ${result.processed - result.classified}` }).where('id', '=', jobId).execute();
      await incrementJobProgress(tx, { jobId, ...extractionProgressDelta(stage === 'queued' ? 'cached' : 'succeeded', result.processed) });
    }
    return result.inputs;
  }

  private async publishIdentities(tx: Transaction<DatabaseSchema>, jobId: bigint, productIds: bigint[],
    review?: { batchId: bigint | null; reference: { inputs: ReadonlyArray<{ id: string; candidateStandardProductIds: readonly string[] }>;
      candidates: readonly CandidateDocument[] }; document: ParsedStandardizationResponse },
    backfill?: { model: string; members: Array<{ product_id: bigint; input_id: bigint; payload: JsonValue; status: string;
      content_version: bigint; fingerprint: string; standardization_revision: bigint; display_revision: bigint }> }) {
    const result = { inputs: new Set<bigint>(), processed: 0, classified: 0 };
    if (!productIds.length) return result;
    const batchId = review?.batchId ?? null;
    const candidatesByInput = new Map(review?.reference.inputs.map(input => [input.id, new Set(input.candidateStandardProductIds)]));
    const decisions = new Map(review?.document.items.map(item => [item.id, item]));
    const members = backfill?.members ?? await tx.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', jobId).where('product_id', 'in', productIds).orderBy('product_id').forUpdate().execute();
    const productQuery = tx.selectFrom('products as p')
      .innerJoin('shops as s', 's.id', 'p.shop_id')
      .select(['p.id', 'p.content_version', 'p.content_fingerprint', 'p.standardization_revision', 'p.standardization_locked',
        normalizedProductName('p.name').as('name_key')])
      .where('p.id', 'in', productIds).where('p.deleted_at', 'is', null).where('s.enabled', '=', true).where('s.deleted_at', 'is', null)
      .orderBy('p.id');
    // Preserve the shared name-before-product lock order for catalog writes.
    const names = [...new Set((await productQuery.execute()).map(product => product.name_key))];
    if (names.length) await sql`select pg_advisory_xact_lock(hashtextextended(name, 0))
      from (select unnest(${names}::text[]) as name order by name) names`.execute(tx);
    const currentProducts = await productQuery.forNoKeyUpdate('p').execute();
    const eligible = backfill ? new Set((await this.missingProducts(tx).select('p.id').where('p.id', 'in', productIds).execute()).map(row => row.id)) : null;
    const nameTargets = await publishedNameTargets(tx, jobId, names);
    const current = new Map(currentProducts.map(product => [product.id, product]));
    const previousMemberships = await tx.selectFrom('standard_product_members as m')
      .innerJoin('standard_products as sp', 'sp.id', 'm.standard_product_id')
      .select(['m.product_id', 'm.standard_product_id', 'sp.display_revision'])
      .where('m.product_id', 'in', productIds).orderBy('sp.id').forShare('sp').execute();
    const displayRevisions = new Map(previousMemberships.map(row => [row.product_id, row.display_revision]));
    const manualDecisions = await readLatestManualDecisions(tx, productIds);
    const affectedStandardProductIds = new Set(previousMemberships.map(member => member.standard_product_id));
    let visibleChange = false;
    await suppressManualDecisionTrigger(tx, productIds);
    for (const member of members) {
      // A locally reopened publication unit may also contain successful members.
      if (eligible && !eligible.has(member.product_id)) continue;
      if (['classified', 'unclassified', 'cancelled'].includes(member.status)) continue;
      const product = current.get(member.product_id);
      const peer = product && nameTargets.get(product.name_key);
      const reviewed = decisions.get(String(member.input_id));
      if (review && !reviewed) throw new Error('standardization publication is missing an input decision');
      if (!peer && !reviewed) continue;
      const reuse = peer && reviewed?.identity?.standardProductId !== peer.candidate.id;
      const decision: StandardizationDecision = reuse ? {
        id: String(member.input_id), status: 'classified', identity: { kind: 'existing', standardProductId: peer.candidate.id },
        ruleIds: ['identity.same_name'], evidence: [{ path: 'name', quote: String((member.payload as Record<string, JsonValue>).name) }],
        reasonCode: null, reason: '复用同名商品已发布的标准商品归属',
      } : reviewed!;
      let publishedDecision = reuse ? { ...decision, sourceProductId: peer.sourceProductId, sourceDecisionVersion: peer.sourceDecisionVersion } : decision;
      let status: 'classified' | 'unclassified' = decision.status;
      let reasonCode = decision.reasonCode;
      let reason = decision.reason;
      let standardProductId: bigint | null = null;
      let publicationFailure: string | undefined;
      const sourceChanged = !product || product.content_version !== member.content_version
        || (displayRevisions.get(member.product_id) ?? 0n) !== member.display_revision
        || product.standardization_revision !== member.standardization_revision || productFingerprint(product) !== member.fingerprint;
      const choice = decision.identity;
      const proposedIdentity = reuse ? peer.candidate : choice && candidatesByInput.get(decision.id)?.has(choice.standardProductId)
        ? review?.reference.candidates.find(candidate => candidate.id === choice.standardProductId) : undefined;
      if (sourceChanged) {
        if (backfill) continue;
        status = 'unclassified'; reasonCode = 'source_changed'; reason = '商品资料、人工归类或商铺状态已变化';
      } else if (product.standardization_locked
        || isManualDecisionForCurrentEvidence(manualDecisions.get(member.product_id), { content_version: product.content_version, content_fingerprint: productFingerprint(product) })) {
        status = 'unclassified'; reasonCode = 'manual_decision_preserved'; reason = '保留持续锁定或当前证据版本的人工决定';
      } else if (status === 'classified' && decision.identity) {
        const conflict = proposedIdentity && explicitIdentityConflict(proposedIdentity, member.payload as Record<string, JsonValue>, 'text');
        if (conflict) {
          status = 'unclassified'; reasonCode = 'identity_conflict'; reason = conflict;
          publicationFailure = 'explicit_identity_conflict';
        } else if (peer === null) {
          status = 'unclassified'; reasonCode = 'identity_conflict'; reason = '同名商品已有不同的标准商品归属，需人工复核';
          publicationFailure = 'same_name_identity_conflict';
        } else {
          standardProductId = await this.resolvePublishedIdentity(tx, proposedIdentity);
          if (standardProductId === null) {
            status = 'unclassified'; reasonCode = 'publication_blocked'; reason = '标准商品身份不可发布';
            publicationFailure = 'candidate_unavailable';
          }
        }
      }

      if (status === 'unclassified' && decision.status === 'classified') {
        publishedDecision = { id: decision.id, status, ruleIds: [], evidence: [], reasonCode, reason,
          ...(decision.review ? { review: decision.review } : {}),
          diagnostic: { stage: reasonCode === 'identity_conflict' ? 'identity' : 'publication', code: publicationFailure ?? reasonCode ?? 'publication_blocked',
            ...(proposedIdentity ? { proposedIdentity: { family: proposedIdentity.family, product: proposedIdentity.product, tier: proposedIdentity.tier } } : {}),
            ...(choice?.kind === 'existing' ? { standardProductId: choice.standardProductId } : {}),
          } };
      }

      if (status === 'classified' && standardProductId !== null) {
        result.classified++;
        affectedStandardProductIds.add(standardProductId);
        await tx.deleteFrom('standard_product_members').where('product_id', '=', member.product_id).execute();
        await tx.insertInto('standard_product_members').values({ standard_product_id: standardProductId, product_id: member.product_id,
          publication_state: 'published',
          assignment_source: 'ai', decision_version: jobId }).execute();
        visibleChange = true;
      }
      const unmatched = status === 'unclassified' && (reasonCode === 'candidate_unavailable' || reasonCode === 'insufficient_source')
        && decision.review?.approved === true;
      if (unmatched) {
        const removed = await tx.deleteFrom('standard_product_members')
          .where('product_id', '=', member.product_id).executeTakeFirst();
        visibleChange ||= removed.numDeletedRows > 0n;
      }
      result.inputs.add(member.input_id);
      result.processed++;
      const displayEvidence = decision.review?.approved === false ? decision.review.evidence : decision.evidence;
      if (backfill) {
        const code = status === 'classified' ? null : reasonCode ?? 'invalid_response';
        const profile = sql`jsonb_build_array('incremental','succeeded',${STANDARDIZATION_PROMPT_VERSION}::text,
          ${STANDARDIZATION_POLICY_VERSION}::text,${jsonb(pipelineVersionSnapshot(backfill.model))}::jsonb)`;
        await sql`with profile as (select ${profile} as data),
          origin as (select sha256(convert_to(data::text,'UTF8')) as hash,data from profile),
          register as (insert into ai_job_report_profiles(identity_hash,job_type,status,prompt_version,rule_version,pipeline_versions)
            select hash,data->>0,data->>1,data->>2,data->>3,data->4 from origin on conflict do nothing)
          insert into product_ai_evidence(product_id,job_id,input_id,identity_hash,content_version,fingerprint,
            standardization_revision,status,reason_code,uncertain,execution_status)
          select ${member.product_id},${jobId},${member.input_id},hash,${member.content_version},${member.fingerprint},
            ${member.standardization_revision},${status},${code},false,'completed' from origin`.execute(tx);
        await sql`insert into product_identity_decisions(job_id,product_id,input_id,content_version,fingerprint,status,
          standard_product_id,tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at)
          values(${jobId},${member.product_id},${member.input_id},${member.content_version},${member.fingerprint},${status},
            ${standardProductId},'[]',${jsonb(displayEvidence as unknown as JsonValue)},${code},${reason},
            ${jsonb(publishedDecision as unknown as JsonValue)},${status === 'unclassified' && !unmatched},now(),now())`.execute(tx);
        continue;
      }
      await tx.insertInto('ai_standardization_results').values({
        job_id: jobId, product_id: member.product_id, batch_id: batchId, input_id: member.input_id,
        content_version: member.content_version, fingerprint: member.fingerprint, status,
        standard_product_id: status === 'classified' ? standardProductId : null,
        tags: jsonb([]), evidence: jsonb(displayEvidence as unknown as JsonValue),
        reason_code: status === 'classified' ? null : reasonCode ?? 'invalid_response', reason,
        decision: jsonb(publishedDecision as unknown as JsonValue), current_assignment_preserved: status === 'unclassified' && !unmatched, published_at: sql`now()`,
      }).onConflict(conflict => conflict.columns(['job_id', 'product_id']).doUpdateSet({
        batch_id: batchId, input_id: member.input_id, content_version: member.content_version, fingerprint: member.fingerprint, status,
        standard_product_id: status === 'classified' ? standardProductId : null,
        tags: jsonb([]), evidence: jsonb(displayEvidence as unknown as JsonValue),
        reason_code: status === 'classified' ? null : reasonCode ?? 'invalid_response', reason,
        decision: jsonb(publishedDecision as unknown as JsonValue), current_assignment_preserved: status === 'unclassified' && !unmatched, published_at: sql`now()`,
      })).execute();
      await tx.updateTable('ai_job_input_members').set({ status, reason_code: status === 'classified' ? null : reasonCode ?? 'invalid_response', output: jsonb(publishedDecision as unknown as JsonValue) }).where('job_id', '=', jobId).where('product_id', '=', member.product_id).execute();
      await tx.updateTable('ai_standardization_executions').set({ status: 'completed', completed_at: sql`now()` }).where('job_id', '=', jobId).where('product_id', '=', member.product_id).execute();
    }
    if (visibleChange) {
      await bumpCatalogVersion(tx);
      await recordCandidateCatalogChanges(tx, [...affectedStandardProductIds], IDENTITY_POLICY_VERSION);
    }
    return result;
  }

  private async resolvePublishedIdentity(tx: Transaction<DatabaseSchema>, frozenIdentity: CandidateDocument | undefined): Promise<bigint | null> {
    if (!frozenIdentity?.definition) return null;
    const row = await tx.selectFrom('standard_products').select(['id', 'verification_state'])
      .where('id', '=', BigInt(frozenIdentity.id)).where('merged_into_id', 'is', null)
      .where('canonical_family', '=', frozenIdentity.family).where('canonical_product', '=', frozenIdentity.product).where('canonical_tier', '=', frozenIdentity.tier)
      .where('catalog_definition', '=', frozenIdentity.definition)
      .where('name', '=', frozenIdentity.displayName!)
      .forShare().executeTakeFirst();
    return row?.verification_state === 'verified' ? row.id : null;
  }

  getJobProgress(jobId: bigint, since?: bigint): Promise<ProgressSnapshot | null> {
    return getJobProgress(this.database, jobId, since);
  }

  async *streamJobEvents(jobId: bigint, since: bigint, signal: AbortSignal): AsyncIterable<JobProgressEvent> {
    let version = since;
    let lastKeepalive = Date.now();
    if (signal.aborted) return;
    const listener = this.pool ? await PgNotifications.open(this.pool, 'ai_job_progress_changed', jobId.toString()) : undefined;
    try {
      while (!signal.aborted) {
        listener?.check();
        const snapshot = await this.getJobProgress(jobId, version);
        listener?.check();
        if (snapshot) { version = BigInt(snapshot.version); yield { id: `${jobId}:${snapshot.version}`, type: 'progress', data: snapshot }; lastKeepalive = Date.now(); }
        else if (Date.now() - lastKeepalive >= 15_000) { yield { id: `${jobId}:keepalive`, type: 'keepalive', data: null }; lastKeepalive = Date.now(); }
        if (listener) await listener.wait(signal);
        else await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => { if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
          const timer = setTimeout(finish, 1000);
          signal.addEventListener('abort', finish, { once: true });
          if (signal.aborted) finish();
        });
      }
    } finally {
      await listener?.close();
    }
    listener?.check();
  }

  async pauseJob(jobId: bigint) {
    return this.database.transaction().execute(async tx => {
      const job = await tx.selectFrom('ai_jobs').selectAll().where('id', '=', jobId).forUpdate().executeTakeFirst();
      if (!job) throw new DomainNotFoundError('AI_JOB_NOT_FOUND', 'AI 任务不存在');
      if (job.status === 'paused') return job;
      if (!['queued', 'running'].includes(job.status)) throw new DomainConflictError('AI_JOB_STATE', '当前状态不能暂停');
      const updated = await tx.updateTable('ai_jobs').set({ status: 'paused', pause_requested: true }).where('id', '=', jobId).returningAll().executeTakeFirstOrThrow();
      await incrementJobProgress(tx, { jobId });
      return updated;
    });
  }
  async resumeJob(jobId: bigint) {
    return this.database.transaction().execute(async tx => {
      const job = await tx.selectFrom('ai_jobs').selectAll().where('id', '=', jobId).forUpdate().executeTakeFirst();
      if (!job) throw new DomainNotFoundError('AI_JOB_NOT_FOUND', 'AI 任务不存在');
      assertCurrentPipeline(job);
      if (['queued', 'running'].includes(job.status) && !job.pause_requested) return job;
      if (job.status !== 'paused') throw new DomainConflictError('AI_JOB_STATE', '当前状态不能恢复');
      const updated = await tx.updateTable('ai_jobs').set({ status: 'queued', pause_requested: false }).where('id', '=', jobId).returningAll().executeTakeFirstOrThrow();
      await incrementJobProgress(tx, { jobId });
      return updated;
    });
  }
  async cancelJob(jobId: bigint) {
    return this.database.transaction().execute(async (tx) => {
      const job = await tx.selectFrom('ai_jobs').selectAll().where('id', '=', jobId).forUpdate().executeTakeFirst();
      if (!job) throw new DomainNotFoundError('AI_JOB_NOT_FOUND', 'AI 任务不存在');
      if (job.status === 'cancelled') return job;
      if (['succeeded', 'failed'].includes(job.status)) throw new DomainConflictError('AI_JOB_STATE', '当前状态不能取消');
      const cancelled = await tx.updateTable('ai_jobs').set({ status: 'cancelled', cancel_requested: true, finished_at: sql`now()` }).where('id', '=', jobId).returningAll().executeTakeFirstOrThrow();
      await tx.updateTable('ai_job_batches').set({ status: 'cancelled', claimed_by: null, lease_until: null, finished_at: sql`now()` }).where('job_id', '=', jobId).where('status', 'in', ['queued', 'running']).execute();
      await tx.updateTable('ai_job_inputs').set({ status: 'cancelled' }).where('job_id', '=', jobId).where('status', 'in', ['queued', 'running']).execute();
      if (isAttributeJobType(job.job_type)) {
        const pending = await tx.selectFrom('ai_job_input_members').selectAll().where('job_id', '=', jobId)
          .where('output', 'is', null).execute();
        for (const member of pending) await tx.updateTable('ai_job_input_members').set({ status: 'cancelled', reason_code: 'job_cancelled', output: jsonb({ ...buildTagExtractionOutcome({ productId: member.input_id, tags: [], rejectedTags: [] }, [], { outcome: 'cancelled', reasonCode: 'job_cancelled' }), versions: tagExtractionVersions(member, job.pipeline_versions) } as unknown as JsonValue) }).where('job_id', '=', jobId).where('product_id', '=', member.product_id).execute();
      }
      await tx.updateTable('ai_job_input_members').set({ status: 'cancelled', reason_code: 'job_cancelled' }).where('job_id', '=', jobId).where('status', 'in', ['queued', 'processing']).execute();
      await tx.updateTable('ai_standardization_executions').set({ status: 'cancelled', completed_at: sql`now()` }).where('job_id', '=', jobId).where('status', 'in', ['registered', 'processing']).execute();
      await incrementJobProgress(tx, { jobId });
      return cancelled;
    });
  }

  previewTagJob(input: TagJobScope & {model:string}) { return previewTagJob(this.database,input); }
  createTagJob(input: TagJobRequest) { return createManualTagJob(this.database,input); }
  previewMembershipFeatureJob(input: TagJobScope & {model:string}) { return previewMembershipFeatureJob(this.database,input); }
  createMembershipFeatureJob(input: TagJobRequest) { return createManualMembershipFeatureJob(this.database,input); }
  previewProductTextReviewJob(input: TagJobScope & {model:string}) { return previewProductTextReviewJob(this.database,input); }
  createProductTextReviewJob(input: TagJobRequest) { return createManualProductTextReviewJob(this.database,input); }
  prepareTagJob(batchId:bigint,claim:{workerId:string;attempt:bigint;token:string},signal?:AbortSignal) { return prepareAllPendingTagJob(this.database,batchId,claim,signal); }

  async retryJob(jobId: bigint) {
    return this.database.transaction().execute(async (tx) => {
      const job = await tx.selectFrom('ai_jobs').select(['status', 'job_type', 'prompt_version', 'rule_version', 'pipeline_versions']).where('id', '=', jobId).forUpdate().executeTakeFirst();
      if (!job) throw new DomainNotFoundError('AI_JOB_NOT_FOUND', 'AI 任务不存在');
      if(isAttributeJobType(job.job_type)) throw new DomainConflictError('AI_TAG_TARGETED_RETRY_REQUIRED','请预览并明确选择识别任务的重试范围');
      assertCurrentPipeline(job);
      if (['cancelled', 'succeeded'].includes(job.status)) throw new DomainConflictError('AI_JOB_STATE', '当前状态不能重试');
      const result = await tx.updateTable('ai_job_batches').set({ status: 'queued', attempts: 0n, error: null, error_source: null, retry_class: null, available_at: new Date(), finished_at: null, claimed_by: null, claim_token: null, lease_until: null })
        .where('job_id', '=', jobId).where('status', '=', 'failed')
        .where(q => q.or([
          q('step', '=', 'publish'),
          q.and([q('step', '=', 'request'), q('error_source', '=', 'local')]),
          q.and([q('step', '=', 'request'), q('error_source', '=', 'provider_transient'), q('unknown_requests', '=', 0), q('request_budget_used', '<', q.ref('request_budget_limit'))]),
        ])).returning(['id', 'product_ids', 'product_count']).execute();
      if (!result.length) throw new DomainNotFoundError('AI_RETRY_NOT_FOUND', '没有可重试的失败批次');
      const ids = result.flatMap(row => (row.product_ids as string[]).map(BigInt));
      const batchIds = result.map(batch => batch.id);
      if (ids.length) {
        await tx.updateTable('ai_job_inputs').set({ status: 'queued', reason_code: null, error: null })
          .where('job_id', '=', jobId).where('input_id', 'in', ids).where('status', '!=', 'succeeded').execute();
        // Reopen only terminal failures synthesized for these batches. Valid
        // decisions and already committed publication units remain unchanged.
        const reopened = await tx.updateTable('ai_job_input_members').set({ status: 'queued', reason_code: null, output: null })
          .where('job_id', '=', jobId).where('input_id', 'in', ids).where('status', '=', 'unclassified')
          .where('product_id', 'in', tx.selectFrom('ai_standardization_results').select('product_id')
            .where('job_id', '=', jobId).where('batch_id', 'in', batchIds).where('reason_code', 'in', ['publication_error', 'provider_error']))
          .returning('product_id').execute();
        if (reopened.length) {
          const productIds = reopened.map(member => member.product_id);
          await tx.deleteFrom('ai_standardization_results').where('job_id', '=', jobId).where('product_id', 'in', productIds).execute();
          await tx.updateTable('ai_standardization_executions').set({ status: 'registered', completed_at: null })
            .where('job_id', '=', jobId).where('product_id', 'in', productIds).execute();
        }
      }
      await tx.updateTable('ai_publication_units').set({ status: 'queued', completed_at: null, error: null })
        .where('batch_id', 'in', batchIds).where('status', 'in', ['queued', 'running', 'blocked', 'failed']).execute();
      const failed = await tx.selectFrom('ai_job_batches').select(sql<bigint>`count(*)`.as('count'))
        .where('job_id', '=', jobId).where('status', '=', 'failed').executeTakeFirstOrThrow();
      const updated = await tx.updateTable('ai_jobs').set({ status: 'queued', phase: 'standardizing', failed_batches: failed.count, error: null, cancel_requested: false, pause_requested: false, finished_at: null }).where('id', '=', jobId).returningAll().executeTakeFirstOrThrow();
      await incrementJobProgress(tx, { jobId });
      return updated;
    });
  }

  /** Read-only projections used by the administrator AI workbench. */
  adminTaskQueue(input: TaskQueueFilter) { return readAiTaskQueue(this.database, input, this.unclassifiedSource); }

  async adminStatus() {
    const job = await this.database.selectFrom('ai_jobs').selectAll().where('job_type', 'not in', ['tag_extraction', 'membership_features', 'text_review']).orderBy('id', 'desc').limit(1).executeTakeFirst();
    const runtime = readAiStandardizationRuntimeStatus();
    if (!job) return { ...runtime, job: null, progress: emptyProgress(), currentBatches: [], errors: [] };
    return { ...runtime, ...(await this.adminJobSnapshot(job.id)) };
  }

  listRetryPool(input: { limit: number; cursor?: string }) {
    return readRetryPool(this.database, { limit: Math.min(100, Math.max(1, Math.trunc(input.limit))), afterId: parseCursor(input.cursor) }, this.unclassifiedSource);
  }

  /** Atomically reserve eligible products via normal job membership and an idempotent submission. */
  async retryPool(input: { model: string; requestId: string; productIds?: readonly bigint[] }): Promise<Selectable<AiJobTable>> {
    return this.database.transaction().execute(async tx => {
      // Serialize only manual pool submissions; model execution uses the shared WorkerRuntime.
      await sql`select pg_advisory_xact_lock(71402, 1)`.execute(tx);
      const existing = await tx.selectFrom('ai_jobs').selectAll().where('retry_request_id', '=', input.requestId).executeTakeFirst();
      if (existing) return existing;
      const query = retryPoolQuery(tx, input.productIds);
      const locked = await query.select('p.id').orderBy('p.id').forUpdate('p').execute();
      if (!locked.length) throw new DomainNotFoundError('AI_RETRY_NOT_FOUND', '没有可重试商品，请刷新待重试池');
      // A competing publication or manual edit may have completed while locks were acquired.
      const eligible = await query.where('p.id', 'in', locked.map(row => row.id))
        .select(['p.id', 'r.job_id as sourceJobId', 'r.reason_code as reasonCode']).orderBy('p.id').execute();
      if (!eligible.length) throw new DomainNotFoundError('AI_RETRY_NOT_FOUND', '商品已处理或正在处理中，请刷新待重试池');
      const created = await this.createJob({ model: input.model, productIds: eligible.map(row => row.id) }, tx);
      if (!created.total) throw new DomainNotFoundError('AI_RETRY_NOT_FOUND', '可重试商品已不可用，请刷新待重试池');
      for (const group of chunks(eligible)) {
        const sources = sql.join(group.map(row => sql`(${row.id}::bigint, ${row.sourceJobId}::bigint)`));
        await sql`update ai_job_input_members m set retry_source_job_id = source.job_id
          from (values ${sources}) as source(product_id, job_id)
          join lateral (select id from ai_jobs where id=source.job_id for key share) original on true
          where m.job_id = ${created.id} and m.product_id = source.product_id`.execute(tx);
      }
      return tx.updateTable('ai_jobs').set({ retry_request_id: input.requestId }).where('id', '=', created.id).returningAll().executeTakeFirstOrThrow();
    });
  }

  async reapplySavedResults(jobId: bigint) {
    return this.database.transaction().execute(async tx => {
      const job = await tx.selectFrom('ai_jobs').selectAll().where('id', '=', jobId).forUpdate().executeTakeFirst();
      if (!job) throw new DomainNotFoundError('AI_JOB_NOT_FOUND', 'AI 任务不存在');
      if (!['succeeded', 'ready_with_errors'].includes(job.status)) throw new DomainConflictError('AI_JOB_STATE', '请等待任务结束后重新应用结果');
      assertCurrentPipeline(job);
      const results = await tx.selectFrom('ai_standardization_results as r')
        .innerJoin('products as p', 'p.id', 'r.product_id').innerJoin('shops as s', 's.id', 'p.shop_id')
        .innerJoin('ai_job_input_members as m', join => join.onRef('m.job_id', '=', 'r.job_id').onRef('m.product_id', '=', 'r.product_id'))
        .select(['r.product_id', 'r.batch_id', 'r.content_version as snapshot_version', 'r.fingerprint', 'p.content_version', 'p.content_fingerprint', 'p.standardization_revision', 'm.standardization_revision as snapshot_revision', 'p.name', 'p.spec', 'p.source_category', 'p.source_data'])
        .where('r.job_id', '=', jobId).where('r.status', '=', 'unclassified').where('r.reason_code', '=', 'source_changed')
        .where('m.display_revision', '=', displayRevision('p'))
        .where('p.deleted_at', 'is', null).where('s.deleted_at', 'is', null).where('s.enabled', '=', true)
        .orderBy('p.id').forUpdate('p').execute();
      const eligible = results.filter(row => row.batch_id !== null && row.content_version === row.snapshot_version
        && row.standardization_revision === row.snapshot_revision && productFingerprint(row) === row.fingerprint);
      if (!eligible.length) throw new DomainConflictError('AI_REAPPLY_NOT_FOUND', '没有可重新应用的结果；资料确已变化的商品需要创建新任务');
      const batchIds = [...new Set(eligible.map(row => row.batch_id!))];
      const batches = await tx.selectFrom('ai_job_batches').select(['id', 'validated_decision', 'reference_snapshot']).where('id', 'in', batchIds).forUpdate().execute();
      if (batches.some(batch => !batch.validated_decision || !batch.reference_snapshot)) throw new DomainConflictError('AI_RESULT_UNAVAILABLE', '已保存结果不完整，无法重新应用');
      const ids = new Set(eligible.map(row => row.product_id.toString()));
      const units = await tx.selectFrom('ai_publication_units').select(['id', 'product_ids']).where('batch_id', 'in', batchIds).execute();
      const unitIds = units.filter(unit => (unit.product_ids as string[]).some(id => ids.has(id))).map(unit => unit.id);
      if (!unitIds.length) throw new DomainConflictError('AI_RESULT_UNAVAILABLE', '没有可恢复的发布单元');
      await tx.updateTable('ai_job_input_members').set({ status: 'queued', reason_code: null }).where('job_id', '=', jobId).where('product_id', 'in', eligible.map(row => row.product_id)).execute();
      await tx.updateTable('ai_publication_units').set({ status: 'queued', completed_at: null, error: null }).where('id', 'in', unitIds).execute();
      await tx.updateTable('ai_job_batches').set({ step: 'publish', status: 'queued', attempts: 0n, claimed_by: null, claim_token: null, lease_until: null, finished_at: null, available_at: sql`now()`, error: null, error_source: null })
        .where('id', 'in', batchIds).execute();
      const updated = await tx.updateTable('ai_jobs').set({ status: 'queued', phase: 'standardizing', finished_at: null, pause_requested: false, cancel_requested: false, error: null }).where('id', '=', jobId).returningAll().executeTakeFirstOrThrow();
      await incrementJobProgress(tx, { jobId });
      return updated;
    });
  }

  async listJobResults(input: { jobId: bigint; limit: number; cursor?: string }): Promise<KeysetPage<ReviewProduct>> {
    await this.ensureJob(input.jobId);
    const afterId = parseCursor(input.cursor);
    const size = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const rows = await this.database.selectFrom('ai_standardization_results as r')
      .innerJoin('products as p', 'p.id', 'r.product_id').innerJoin('shops as s', 's.id', 'p.shop_id')
      .leftJoin('ai_job_batches as b', 'b.id', 'r.batch_id')
      .select('b.error as requestError')
      .select(sql<JsonValue | null>`r.decision -> 'diagnostic'`.as('diagnostic'))
      .select(['r.product_id as productId', 'p.name', 'p.spec', 's.name as shopName', 'r.reason_code as reasonCode', 'r.reason', 'r.evidence', 'r.current_assignment_preserved as currentAssignmentPreserved'])
      .where('r.job_id', '=', input.jobId).where('r.status', '=', 'unclassified')
      .$if(afterId !== undefined, query => query.where('r.product_id', '>', afterId!))
      .orderBy('r.product_id').limit(size + 1).execute();
    const items = rows.slice(0, size).map(({ requestError, ...row }) => stringifyBigints({
      ...row, reason: row.reasonCode === 'request_outcome_unknown' ? unknownRequestReason(requestError) : row.reason,
    }) as ReviewProduct);
    return { items, nextCursor: rows.length > size ? items[items.length - 1]!.productId : null };
  }

  async listTagJobResults(input: {jobId:bigint;limit:number;cursor?:string}) {
    await this.ensureJob(input.jobId);
    const job=await this.database.selectFrom('ai_jobs').select('job_type').where('id','=',input.jobId).executeTakeFirstOrThrow();
    if(!isAttributeJobType(job.job_type)) throw new DomainValidationError('AI_TAG_JOB_REQUIRED','需要标签任务');
    const page=normalizePageRequest(input);
    const rows=await this.database.selectFrom('ai_job_input_members as m').innerJoin('products as p','p.id','m.product_id')
      .innerJoin('shops as s','s.id','p.shop_id')
      .select(['m.product_id as id','m.input_id','m.status','m.reason_code','m.output','m.content_version','m.standardization_revision','p.name','p.spec','s.name as shop_name'])
      .where('m.job_id','=',input.jobId).$if(page.afterId!==undefined,q=>q.where('m.product_id','>',page.afterId!)).orderBy('m.product_id').limit(page.limit+1).execute();
    const result=buildCursorPage(rows,page.limit);
    return {...result,items:result.items.map(({output,...r})=>{
      const audit=output as Record<string,JsonValue>|null;
      const feature=job.job_type==='membership_features';
      const classification=audit?.classification as {kind?: unknown;reason?: unknown}|null|undefined;
      const completed=!['queued','processing'].includes(r.status);
      const accepted=completed && audit?.classificationReviewed===true && classification?.reason==='llm_reviewed'
        && MEMBERSHIP_KINDS.some(kind=>kind===classification?.kind) && ['updated','unchanged','empty','review'].includes(String(audit?.outcome));
      return stringifyBigints({...r,outcome:audit?.outcome??(['queued','processing'].includes(r.status)?r.status:'unrecorded'),
        acceptedCount:feature?Number(accepted):Array.isArray(audit?.acceptedTags)?audit.acceptedTags.length:0,
        rejectedCount:feature?Number(completed && audit?.classificationReviewed===false):Array.isArray(audit?.rejectedTags)?audit.rejectedTags.length:0,
        changedFields:Array.isArray(audit?.diff)?audit.diff.length:0,
        ...(job.job_type === 'tag_extraction' ? {
          successfulCount: audit?.successfulCount, failedCount: audit?.failedCount, complete: audit?.complete,
        } : {}),
        ...(feature?{classification:audit?.classification??null,proposedMembershipKind:audit?.proposedMembershipKind??null,classificationReviewed:audit?.classificationReviewed??null}:{})});
    })};
  }
  async tagProductAudit(jobId:bigint,productId:bigint) {
    const job=await this.database.selectFrom('ai_jobs').select(['id','job_type','parent_identity_job_id','retry_of_job_id','model','pipeline_versions','created_at','finished_at']).where('id','=',jobId).where('job_type','in',['tag_extraction','membership_features','text_review']).executeTakeFirst();
    if(!job) throw new DomainNotFoundError('AI_JOB_NOT_FOUND','标签任务不存在');
    const member=await this.database.selectFrom('ai_job_input_members').select(['product_id','input_id','status','reason_code','output','payload','content_version','standardization_revision','fingerprint','retry_source_job_id']).where('job_id','=',jobId).where('product_id','=',productId).executeTakeFirst();
    if(!member) throw new DomainNotFoundError('AI_TAG_MEMBER_NOT_FOUND','任务商品不存在');
    const sensitiveKey = (key: string) => /^(?:secret|password|passwd|token|accesstoken|refreshtoken|apikey|authorization|cookie|setcookie|session|sessionid)$/u
      .test(key.normalize('NFKC').replace(/[\s_-]+/gu, '').toLowerCase());
    const sensitivePath = (path: JsonValue | undefined) => typeof path === 'string' && path.split(/[.[\]]/u).some(sensitiveKey);
    const redact = (value: JsonValue): JsonValue => {
      if (typeof value === 'string') return sanitizeTagAuditText(value, Infinity);
      if (Array.isArray(value)) return value.map(redact);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        sanitizeTagAuditText(key, Infinity),
        sensitiveKey(key) || (key === 'quote' && sensitivePath(value.path))
          || (key === 'value' && Array.isArray(value.evidence) && value.evidence.some(citation =>
            citation && !Array.isArray(citation) && typeof citation === 'object' && sensitivePath(citation.path)))
          ? '[redacted]' : redact(item),
      ]));
    };
    const rows = await this.database.selectFrom('ai_job_batches').select([
      'id', 'batch_index', 'round', 'status', 'step', 'attempts', 'product_count', 'input_bytes', 'estimated_tokens',
      'queued_at', 'planned_at', 'request_budget_used', 'request_budget_limit',
      'confirmed_requests', 'unknown_requests', 'started_at', 'decision_saved_at', 'finished_at', 'first_content_at',
      'response_completed_at', 'response_model', 'response_id', 'response_usage', 'response_ms', 'request_estimate',
      'response_diagnostic', 'decision_hash', 'error_source', 'retry_class', 'error', 'reference_snapshot', 'validated_decision',
    ]).where('job_id', '=', jobId).where(sql<boolean>`product_ids @> ${jsonb([String(member.input_id)])}`).orderBy('batch_index').execute();
    const batches = rows.map(({ reference_snapshot, validated_decision, ...batch }) => {
      const reference = reference_snapshot as { reviewStage?: string; proposalBatchId?: string; reviewRepairRound?: number } | null;
      const stage = readReviewStage(reference_snapshot);
      const document = validated_decision as unknown as {
        items?: Array<{ productId: string; tags?: StandardizationTag[]; rejectedTags?: StandardizationTag[]; reviewDecisions?: unknown; reviewFeedback?: string; attempts?: Array<{ reviewDecisions?: unknown }>; membershipKind?: JsonValue; membershipReview?: MembershipFeatureReviewFeedback }>;
      } | null;
      const item = Array.isArray(document?.items) ? document.items.find(item => item?.productId === String(member.input_id)) : undefined;
      const votes = item?.attempts?.at(-1)?.reviewDecisions ?? item?.reviewDecisions;
      return { ...batch, error: batch.error ? sanitizeTagAuditText(batch.error) : null,
        request_estimate: redact(batch.request_estimate), response_diagnostic: redact(batch.response_diagnostic),
        stage, reviewRepairRound: reference?.reviewRepairRound ?? 0,
        proposal_batch_id: reference?.proposalBatchId ?? null,
        ...(job.job_type === 'membership_features' ? {
          proposed_membership_kind: item?.membershipKind === undefined ? null : redact(item.membershipKind),
          classification_decision: stage === 'review' && typeof item?.membershipReview?.classificationDecision === 'boolean' ? item.membershipReview.classificationDecision : null,
          classification_feedback: stage === 'review' && item?.membershipReview ? redact({ ...item.membershipReview }) : null,
        } : {}),
        proposals: job.job_type === 'tag_extraction' && stage !== 'review' && Array.isArray(item?.tags) ? [...item.tags, ...(Array.isArray(item.rejectedTags) ? item.rejectedTags : [])].map((tag, proposalIndex) => redact({
          proposalIndex, name: sanitizeTagAuditText(tag.name, 100), value: typeof tag.value === 'string' ? sanitizeTagAuditText(tag.value, 500) : tag.value,
          evidence: tag.evidence.slice(0, 8).map(citation => ({
            path: sanitizeTagAuditText(citation.path, 300), quote: sanitizeTagAuditText(citation.quote),
          })),
        })) : null,
        review_decisions: job.job_type === 'tag_extraction' && stage === 'review' && Array.isArray(votes) && votes.every(vote => typeof vote === 'boolean') ? votes : null,
        ...(job.job_type === 'tag_extraction' && item?.reviewFeedback !== undefined ? { review_feedback: sanitizeTagAuditText(item.reviewFeedback) } : {}) };
    });
    return JSON.parse(JSON.stringify({job,member:{...member,payload:redact(member.payload),output:redact(member.output),outcome:(member.output as Record<string,JsonValue>|null)?.outcome??(['queued','processing'].includes(member.status)?member.status:'unrecorded')},batches},(_key,value)=>typeof value==='bigint'?String(value):value));
  }

  async adminJobSnapshot(jobId: bigint) {
    const job = await this.database.selectFrom('ai_jobs').selectAll().where('id', '=', jobId).executeTakeFirst();
    if (!job) throw new DomainNotFoundError('AI_JOB_NOT_FOUND', 'AI 任务不存在');
    const [snapshot, currentBatches, errors] = await Promise.all([
      getJobProgress(this.database, jobId),
      this.database.selectFrom('ai_job_batches').select(['batch_index', 'round', 'step', 'attempts', 'product_count', 'request_budget_used', 'request_budget_limit'])
        .where('job_id', '=', jobId).where('status', '=', 'running').orderBy('round').orderBy('batch_index').execute(),
      this.database.selectFrom('ai_job_batches').select(['batch_index', 'round', 'step', 'error_source', 'error',
        'response_diagnostic', 'response_model', 'response_id', 'response_ms', 'response_usage'])
        .where('job_id', '=', jobId).where('status', '=', 'failed').where('error', 'is not', null).orderBy('id', 'desc').limit(20).execute(),
    ]);
    const progress = snapshot ? {
      ...snapshot,
      productCount: snapshot.rawProductCount,
      uniqueInputs: snapshot.uniqueInputCount,
      deduplicatedProducts: Math.max(0, snapshot.rawProductCount - snapshot.uniqueInputCount),
      percent: snapshot.rawProductCount ? Math.min(100, Number(snapshot.processed) / snapshot.rawProductCount * 100) : 0,
      remaining: Math.max(0, snapshot.rawProductCount - Number(snapshot.processed)),
      failedBatches: snapshot.requests.failedBatches,
      batches: {
        total: snapshot.requests.totalBatches, queued: snapshot.requests.queuedBatches, running: snapshot.requests.runningBatches,
        succeeded: snapshot.requests.succeededBatches, failed: snapshot.requests.failedBatches, cancelled: snapshot.requests.cancelledBatches,
      },
      standardization: { standardProducts: snapshot.results.standardProducts },
    } : emptyProgress();
    return {
      job: {...job,error:job.error?sanitizeTagAuditText(job.error):null},
      progress,
      currentBatches: currentBatches.map(batch => ({
        batchIndex: Number(batch.batch_index), round: batch.round, step: batch.step, attempts: Number(batch.attempts),
        productCount: Number(batch.product_count), requestBudgetUsed: batch.request_budget_used, requestBudgetLimit: batch.request_budget_limit,
      })),
      errors: errors.map(row => ({
        batchIndex: Number(row.batch_index), round: row.round, step: row.step,
        source: row.error_source, error: row.error ? sanitizeTagAuditText(row.error) : null,
        diagnostic: row.response_diagnostic, responseModel: row.response_model, responseId: row.response_id,
        responseMs: row.response_ms, responseUsage: row.response_usage,
      })),
    };
  }

  async listStandardProductsByCursor(input: { jobId: bigint; query?: string; limit: number; cursor?: string; includeTotal?: boolean }): Promise<KeysetPage<StandardProductSummary>> {
    await this.ensureJob(input.jobId);
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const afterId = parseCursor(input.cursor);
    const escaped = input.query?.trim().replace(/[\\%_]/g, '\\$&');
    const rows = await sql<Record<string, unknown>>`
      select sp.id as "standardProductId", sp.standard_key as "standardProductKey", sp.name as "standardName", sp.platform,
        count(*)::int as "productCount", count(distinct p.shop_id)::int as "shopCount"
      from ai_standardization_results r
      join standard_product_members m on m.product_id=r.product_id and m.publication_state='published'
      join standard_products origin on origin.id=r.standard_product_id
      join standard_products sp on sp.id=m.standard_product_id and sp.verification_state='verified' and sp.merged_into_id is null
        and sp.id=origin.id
      join products p on p.id=r.product_id and p.deleted_at is null
      where r.job_id=${input.jobId} and r.status='classified'
        ${afterId === undefined ? sql`` : sql`and sp.id > ${afterId}`}
        ${escaped ? sql`and (sp.name ilike ${`%${escaped}%`} or sp.standard_key ilike ${`%${escaped}%`} or sp.platform ilike ${`%${escaped}%`})` : sql``}
      group by sp.id,sp.standard_key,sp.name,sp.platform
      order by sp.id
      limit ${limit + 1}
    `.execute(this.database);
    const hasNext = rows.rows.length > limit;
    const visible = rows.rows.slice(0, limit);
    const items = visible.map(row => stringifyBigints(row) as StandardProductSummary);
    const last = visible[visible.length - 1];
    const result: KeysetPage<StandardProductSummary> = { items, nextCursor: hasNext && last ? String(last.standardProductId) : null };
    if (input.includeTotal) {
      const count = await sql<{ count: number }>`
        select count(distinct sp.id)::int count
        from ai_standardization_results r
        join standard_product_members m on m.product_id=r.product_id and m.publication_state='published'
        join standard_products origin on origin.id=r.standard_product_id
        join standard_products sp on sp.id=m.standard_product_id and sp.verification_state='verified' and sp.merged_into_id is null
          and sp.id=origin.id
        where r.job_id=${input.jobId} and r.status='classified'
          ${escaped ? sql`and (sp.name ilike ${`%${escaped}%`} or sp.standard_key ilike ${`%${escaped}%`} or sp.platform ilike ${`%${escaped}%`})` : sql``}
      `.execute(this.database);
      result.total = Number(count.rows[0]?.count ?? 0);
    }
    return result;
  }

  async listStandardProductItemsByCursor(input: { jobId: bigint; key: string; limit: number; cursor?: string }): Promise<KeysetPage<ReviewProduct>> {
    await this.ensureJob(input.jobId);
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const afterId = parseCursor(input.cursor);
    const rows = await sql<Record<string, unknown>>`
      select p.id as "productId",p.name,p.spec,s.name as "shopName",sp.name as "standardName",sp.platform,
        r.tags,r.evidence,r.reason,r.decision,r.published_at as "publishedAt"
      from ai_standardization_results r
      join standard_product_members m on m.product_id=r.product_id and m.publication_state='published'
      join standard_products origin on origin.id=r.standard_product_id
      join standard_products sp on sp.id=m.standard_product_id and sp.standard_key=${input.key} and sp.verification_state='verified' and sp.merged_into_id is null
        and sp.id=origin.id
      join products p on p.id=r.product_id and p.deleted_at is null
      join shops s on s.id=p.shop_id and s.enabled and s.deleted_at is null
      where r.job_id=${input.jobId} and r.status='classified'
        ${afterId === undefined ? sql`` : sql`and p.id > ${afterId}`}
      order by p.id limit ${limit + 1}
    `.execute(this.database);
    const hasNext = rows.rows.length > limit;
    const visible = rows.rows.slice(0, limit);
    const items = visible.map(row => stringifyBigints(row) as ReviewProduct);
    const last = visible[visible.length - 1];
    return { items, nextCursor: hasNext && last ? String(last.productId) : null };
  }

  async listGlobalStandardProducts(input: { query?: string; limit: number; cursor?: string; includeTotal?: boolean }): Promise<KeysetPage<StandardProductSummary>> {
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const afterId = parseCursor(input.cursor);
    const escaped = input.query?.trim().replace(/[\\%_]/g, '\\$&');
    const filter = sql`sp.verification_state='verified' and sp.merged_into_id is null
      ${escaped ? sql`and (sp.name ilike ${`%${escaped}%`} or sp.standard_key ilike ${`%${escaped}%`} or sp.platform ilike ${`%${escaped}%`})` : sql``}`;
    const { rows } = await sql<Record<string, unknown>>`
      with page as materialized (select id,standard_key,name,platform from standard_products sp
        where ${filter} ${afterId === undefined ? sql`` : sql`and sp.id > ${afterId}`}
        order by sp.id limit ${limit + 1})
      select sp.id as "standardProductId", sp.standard_key as "standardProductKey", sp.name as "standardName", sp.platform,
        coalesce(member_count,0)::int as "productCount", coalesce(shop_count,0)::int as "shopCount"
      from page sp left join (${this.publishedCountsSource ?? memberCounts('published')}) counts on counts.standard_product_id=sp.id order by sp.id
    `.execute(this.database);
    const items = rows.slice(0, limit).map(row => stringifyBigints(row) as StandardProductSummary);
    const page: KeysetPage<StandardProductSummary> = { items, nextCursor: rows.length > limit ? String(items.at(-1)!.standardProductId) : null };
    if (input.includeTotal) {
      const count = await sql<{ total: number }>`select count(*)::int total from standard_products sp where ${filter}`.execute(this.database);
      page.total = count.rows[0]?.total ?? 0;
    }
    return page;
  }

  async listGlobalStandardProductItems(input: { standardProductId: bigint; limit: number; cursor?: string }): Promise<KeysetPage<ReviewProduct>> {
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const afterId = parseCursor(input.cursor);
    const { rows } = await sql<Record<string, unknown>>`
      select p.id as "productId", p.name, p.spec, s.name as "shopName", sp.name as "standardName", sp.platform,
        m.assignment_source as "assignmentSource", r.job_id as "sourceJobId", m.created_at as "publishedAt",
        coalesce(r.evidence, '[]'::jsonb) as evidence, r.reason, r.decision
      from standard_product_members m
      join standard_products sp on sp.id=m.standard_product_id and sp.verification_state='verified' and sp.merged_into_id is null
      join products p on p.id=m.product_id and p.deleted_at is null
      join shops s on s.id=p.shop_id and s.enabled and s.deleted_at is null
      left join product_identity_results r on m.assignment_source='ai' and r.job_id=m.decision_version
        and r.product_id=p.id and r.standard_product_id=sp.id and r.status='classified'
      where m.standard_product_id=${input.standardProductId} and m.publication_state='published'
        ${afterId === undefined ? sql`` : sql`and p.id > ${afterId}`}
      order by p.id limit ${limit + 1}
    `.execute(this.database);
    const items = rows.slice(0, limit).map(row => stringifyBigints(row) as ReviewProduct);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.productId : null };
  }

  async listGlobalResults(input: { limit: number; cursor?: string }): Promise<KeysetPage<ReviewProduct>> {
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const afterId = parseCursor(input.cursor);
    const { rows } = await sql<Record<string, unknown>>`
      with page as materialized (
        select p.id, p.name, p.spec, p.content_version, p.content_fingerprint, p.standardization_revision,
          p.standardization_locked, s.name as "shopName"
        from products p join shops s on s.id=p.shop_id and s.enabled and s.deleted_at is null
        where p.deleted_at is null ${afterId === undefined ? sql`` : sql`and p.id > ${afterId}`}
          and case when (select ${hasPublishedAssignment()}) then false
            else not ${hasManualIsolation()} and not ${hasCurrentRelayExclusion()} end
        order by p.id limit ${limit + 1}
      )
      select p.id as "productId", p.name, p.spec, p."shopName", r.job_id as "sourceJobId",
        case when p.standardization_locked or (d.evidence_known and d.content_version = p.content_version and d.content_fingerprint = p.content_fingerprint) then 'manual_decision_preserved'
          when r.job_id is null then 'not_processed'
          when r.content_version <> p.content_version or r.standardization_revision <> p.standardization_revision
            or r.fingerprint <> p.content_fingerprint or r.input_fingerprint <> p.content_fingerprint then 'source_changed'
          when r.status='unclassified' then r.reason_code else 'unassigned' end as "reasonCode",
        r.reason, r.evidence, ${resultRequestError} as "requestError", d.action as "manualAction", d.reason as "manualReason"
      from page p
      left join lateral (
        select d.* from product_standardization_decisions d where d.product_id = p.id order by d.id desc limit 1
      ) d on true
      left join lateral (
        select r.*,result_job.standardization_revision,result_job.fingerprint input_fingerprint
        from ${standardizationResultSource(sql.ref('p.id'))} r join product_ai_context result_job
          on result_job.job_id=r.job_id and result_job.product_id=r.product_id
        where r.product_id=p.id and r.reason_code is distinct from 'offer_unavailable'
          and (r.reason_code='request_outcome_unknown'
          or (result_job.prompt_version=${STANDARDIZATION_PROMPT_VERSION}
            and result_job.rule_version=${STANDARDIZATION_POLICY_VERSION}
            and result_job.pipeline_versions @> ${jsonb(taskResultVersions('standardization'))}))
        order by r.job_id desc limit 1
      ) r on true
      left join ai_job_batches b on b.id=r.batch_id
      order by p.id
    `.execute(this.database);
    const items = rows.slice(0, limit).map(({ requestError, manualReason, ...row }) => stringifyBigints({
      ...row,
      processingDisposition: productProcessingDisposition(row.reasonCode),
      reason: row.reasonCode === 'manual_decision_preserved' ? manualReason ?? '保留当前证据版本的人工决定或持续锁定。'
        : row.reasonCode === 'not_processed' ? '尚无模型处理结果。'
        : row.reasonCode === 'source_changed' ? '商品资料或人工归类已变化，请核对当前商品。'
          : row.reasonCode === 'unassigned' ? '当前没有已发布的有效归属，请重新归类。'
            : row.reasonCode === 'request_outcome_unknown' ? unknownRequestReason(typeof requestError === 'string' ? requestError : null) : row.reason,
    }) as ReviewProduct);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.productId : null };
  }

  private async ensureJob(jobId: bigint) {
    const exists = await this.database.selectFrom('ai_jobs').select('id').where('id', '=', jobId).executeTakeFirst();
    if (!exists) throw new DomainNotFoundError('AI_JOB_NOT_FOUND', 'AI 任务不存在');
  }
}

function emptyProgress() {
  return {
    total: 0, processed: 0, percent: 0, remaining: 0, rawProductCount: 0, productCount: 0,
    uniqueInputCount: 0, uniqueInputs: 0, deduplicatedProducts: 0, failedBatches: 0,
    requests: { totalBatches: 0, queuedBatches: 0, runningBatches: 0, succeededBatches: 0, failedBatches: 0, cancelledBatches: 0, confirmed: 0, unknown: 0, budgetUsed: 0, budgetLimit: 0 },
    publication: { totalUnits: 0, queuedUnits: 0, runningUnits: 0, succeededUnits: 0, blockedUnits: 0, failedUnits: 0, cancelledUnits: 0, publishedMembers: 0, pendingMembers: 0 },
    results: { classified: 0, unclassified: 0, unclassifiedReasons: {}, standardProducts: 0 },
    batches: { total: 0, queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 },
    standardization: { standardProducts: 0 },
  };
}

function parseCursor(value?: string): bigint | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(value)) throw new DomainConflictError('INVALID_CURSOR', '分页游标无效');
  return BigInt(value);
}

function stringifyBigints(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item === 'bigint' ? item.toString() : item]));
}
