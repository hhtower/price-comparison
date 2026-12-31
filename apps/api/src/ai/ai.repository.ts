import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import { isDeepStrictEqual } from 'node:util';
import { isAiMembership } from '@price-comparison/catalog/membership-policy';
import { DATABASE } from '../database/database.providers.js';
import { isAttributeJobType, jsonb, type AttributeJobType, type DatabaseSchema, type JsonValue } from '../database/types.js';
import { DomainConflictError, DomainNotFoundError, DomainValidationError } from '../common/errors.js';
import { displayRevision } from '../products/display-revision.js';
import { normalizedProductName } from '../products/product-name-deletion.js';
import { readAiBatchLimits } from '../config/env.js';
import { bumpCatalogVersion, recordCandidateCatalogChanges } from '../catalog/catalog-version.repository.js';
import { readLatestManualDecisions, isManualDecisionForCurrentEvidence, suppressManualDecisionTrigger, readSourceChangeReusedProducts } from '../standardization/decision-history.js';
import { loadCatalogAliases } from '../standardization/catalog-aliases.js';
import { memberCounts } from '../standardization/member-counts.js';
import { IDENTITY_POLICY_VERSION, explicitIdentityConflict, identityEvidenceByPriority } from '../standardization/identity-policy.js';
import { isExcludedApiRelay } from '../standardization/catalog-exclusion.js';
import { buildMembershipFeatures, readCurrentMembershipFeatures } from '../standardization/membership-classification.js';
import type { CandidateDocument } from '../standardization/candidate-index.js';
import { VersionedCandidateIndex, type CatalogIndexChange } from '../standardization/versioned-candidate-index.js';
import { projectShopText, readTextEvidence, TEXT_REVIEW_VERSION, validateTextReview } from '../shops/shop-text-review.js';
import { enqueueIdentity, identityKey, type IdentityResult, type IdentityVersion } from './redis-identity-worker.js';
import type { AttributeTask } from './redis-attributes.js';
import { RedisTaskQueue, connectTaskRedis } from './redis-task-queue.js';
import { queueAttributes, previewTagJob, previewMembershipFeatureJob, previewProductTextReviewJob, type TagJobScope, type TagJobRequest } from './tag-extraction-jobs.js';
import { buildTagExtractionOutcome, resolveTagExtractionFacts, tagExtractionVersions, validateReviewedTagExtractionDecision, type TagExtractionDecision } from './tag-extraction-result.js';
import type { ParsedStandardizationResponse, StandardizationDecision } from './ai.schemas.js';
import { buildCandidateSearchQuery, buildExtractionPayload, estimateInputSize } from './adaptive-batching.js';
import { planIndependentStandardizationBatches } from './standardization-batch-planner.js';
import { pipelineVersionSnapshot, STANDARDIZATION_POLICY_VERSION, taskResultVersions } from './pipeline-versions.js';
import { STANDARDIZATION_PROMPT_VERSION, readStandardizationRequestLimits } from './standardization-request.js';
import type { TagExtractionInput } from './tag-extraction-request.js';
import { assertMembershipFeatureRefs, assertMembershipFeatureKind, membershipFeatureIdentity, assertMembershipFeatureReviewFeedback } from './membership-feature-request.js';
import { resultRequestError, standardizationResultSource } from './standardization-result-source.js';
import { parseWarrantyResponse } from './tag-warranty-request.js';
import { isReviewableStandardizationDecision } from './standardization-review-request.js';
import { validateStandardizationEvidence } from './standardization-evidence.js';
import { planStandardizationRequests } from './standardization-request-planner.js';
import { readAiStandardizationRuntimeStatus } from './ai-standardization-features.js';
import { unknownRequestReason } from './request-outcome.js';
import { currentManualDecision, readRetryPool, retryPoolQuery } from './ai-retry-pool.js';
import { hasCurrentStandardizationResult, hasCurrentRelayExclusion, hasManualIsolation, hasPublishedAssignment, productProcessingDisposition } from './product-standardization-state.js';
import { projectSemanticEvidence } from './evidence-projection.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { readAiTaskQueue, taskProgress, type TaskQueueFilter } from './ai-task-queue.js';
export interface CreateJobInput { model: string; batchSize?: number; scopeShopId?: bigint | null; productIds?: readonly bigint[]; priority?: number }
export interface KeysetPage<T> { items: T[]; nextCursor: string | null; total?: number; }
export interface StandardProductSummary extends Record<string, unknown> { standardProductKey: string | null; }
export interface ReviewProduct extends Record<string, unknown> { productId: string; }
export function productFingerprint(product: { content_fingerprint: string }): string {
  return product.content_fingerprint;
}

async function publishedNameTargets(db: Kysely<DatabaseSchema>, productIds: bigint[], names: string[]) {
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
    .where('p.id', 'not in', productIds).execute() : [];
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

@Injectable()
export class AiRepository {
  unclassifiedSource?: RawBuilder<unknown>;
  publishedCountsSource?: RawBuilder<unknown>;
  private candidateCatalog?: {
    readonly version: bigint;
    readonly aliasPolicyVersion: string;
    readonly index: VersionedCandidateIndex;
  };

  constructor(@Inject(DATABASE) private readonly database: Kysely<DatabaseSchema>) {}

  private client?: ReturnType<typeof connectTaskRedis>;
  private async tasks() {
    if (!this.client) {
      this.client = connectTaskRedis().then(redis => {
        redis.once('end', () => { this.client = undefined; });
        return redis;
      }).catch(error => { this.client = undefined; throw error; });
    }
    return new RedisTaskQueue(await this.client);
  }

  async onModuleDestroy() { (await this.client)?.disconnect(); }

  private missingProducts(db: Kysely<DatabaseSchema>, retry = false) {
    return db.selectFrom('products as p').innerJoin('shops as s', 's.id', 'p.shop_id')
        .where('p.deleted_at', 'is', null).where('s.deleted_at', 'is', null).where('s.enabled', '=', true)
        .where('p.standardization_locked', '=', false)
        .where(sql<boolean>`not ${currentManualDecision}`)
        .where(sql<boolean>`not ${hasPublishedAssignment()}`)
        .$if(!retry, query => query.where(sql<boolean>`not ${hasCurrentStandardizationResult()}`))
        .orderBy('p.id');
  }

  async missingIdentityIds() {
    const rows = await this.missingProducts(this.database).select('p.id').execute();
    return rows.map(row => String(row.id));
  }

  async *productPages() {
    let cursor = 0n;
    for (;;) {
      const page = await this.database.selectFrom('products').select('id').where('deleted_at', 'is', null)
        .where('id', '>', cursor).orderBy('id').limit(128).execute();
      if (!page.length) return;
      cursor = page.at(-1)!.id;
      yield page.map(row => row.id);
    }
  }

  async planAttributes(queue: RedisTaskQueue, model: string, productIds: bigint[]) {
    if (!productIds.length) return;
    const { tagExtractionEnabled } = readAiStandardizationRuntimeStatus();
    for (const kind of ['membership_features', 'tag_extraction', 'text_review'] as const) {
      if (kind === 'membership_features' || tagExtractionEnabled) {
        await queueAttributes(this.database, queue, { productIds, model }, kind);
      }
    }
  }

  async *planMissingIdentities(model: string, scope: { queue?: RedisTaskQueue; productIds?: readonly bigint[]; shopId?: bigint;
    retry?: Map<bigint, bigint>; batchSize?: number } = {}) {
    if (!model.trim()) throw new Error('model is required');
    const limits = readAiBatchLimits();
    if (scope.batchSize) limits.maxItems = Math.min(scope.batchSize, limits.maxItems);
    let cursor = 0n;
    for (;;) {
      if (scope.productIds?.length === 0) return;
      const products = await this.missingProducts(this.database, !!scope.retry).where('p.id', '>', cursor).limit(128)
        .$if(!!scope.productIds, query => query.where('p.id', 'in', scope.productIds!))
        .$if(!!scope.shopId, query => query.where('p.shop_id', '=', scope.shopId!))
        .select(['p.id', 'p.name', 'p.source_name', 'p.source_description', 'p.spec', 'p.source_category', 'p.source_data',
          'p.content_version', 'p.content_fingerprint', 'p.standardization_revision', displayRevision('p').as('display_revision')]).execute();
      if (!products.length) return;
      cursor = products.at(-1)!.id;
      const versions = new Map<bigint, IdentityVersion>();
      let inputs = products.flatMap(product => {
        const payload = buildExtractionPayload({ id: String(product.id), name: product.name, sourceName: product.source_name,
          description: product.source_description || undefined, spec: product.spec, category: product.source_category, sourceData: product.source_data });
        if (isExcludedApiRelay(identityEvidenceByPriority(payload, 'text'), 'text')) return [];
        versions.set(product.id, { id: String(product.id), contentVersion: String(product.content_version),
          fingerprint: product.content_fingerprint, revision: String(product.standardization_revision), displayRevision: String(product.display_revision),
          retryOf: scope.retry?.get(product.id)?.toString() });
        return [{ productId: product.id, payload, ...estimateInputSize(projectSemanticEvidence(payload)) }];
      });
      if (products.length > inputs.length) yield { excluded: products.length - inputs.length };
      if (scope.queue) {
        const available = await scope.queue.available([...versions.values()].map(identityKey));
        inputs = inputs.filter(input => available.has(identityKey(versions.get(input.productId)!)));
      }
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

  private async resultOrigin(tx: Transaction<DatabaseSchema>, kind: string, model: string, id: bigint) {
    await sql`select pg_advisory_xact_lock(${id}::bigint)`.execute(tx);
    const existing = await sql`select 1 from product_ai_evidence where job_id=${id} limit 1`.execute(tx);
    if (existing.rows.length) return null;
    const profile = sql`jsonb_build_array(${kind}::text,'succeeded',${STANDARDIZATION_PROMPT_VERSION}::text,
      ${STANDARDIZATION_POLICY_VERSION}::text,${jsonb(pipelineVersionSnapshot(model))}::jsonb)`;
    return (await sql<{ profile: Buffer }>`with profile as (select ${profile} as data),
      origin as (select sha256(convert_to(data::text,'UTF8')) as hash,data from profile),
      register as (insert into ai_job_report_profiles(identity_hash,job_type,status,prompt_version,rule_version,pipeline_versions)
        select hash,data->>0,data->>1,data->>2,data->>3,data->4 from origin on conflict do nothing)
      select hash as profile from origin`.execute(tx)).rows[0]!.profile;
  }

  private async atomicPublish(work: (tx: Transaction<DatabaseSchema>) => Promise<void>) {
    if (this.database.isTransaction) return work(this.database as Transaction<DatabaseSchema>);
    return this.database.transaction().execute(work);
  }

  async publishReviewedIdentities(versions: IdentityVersion[], results: IdentityResult[], signal: AbortSignal, id: bigint) {
    if (!this.database.isTransaction) throw new Error('Reviewed import must lock product evidence in its transaction');
    return this.publishIdentityResults(versions, results, signal, id, true);
  }

  async publishMissingIdentities(versions: IdentityVersion[], results: IdentityResult[], signal: AbortSignal, id: bigint) {
    return this.publishIdentityResults(versions, results, signal, id, false);
  }

  private async publishIdentityResults(versions: IdentityVersion[], results: IdentityResult[], signal: AbortSignal, id: bigint, reviewedImport: boolean) {
    const snapshot = new Map(versions.map(version => [version.id, version]));
    await this.atomicPublish(async tx => {
      signal.throwIfAborted();
      const profile = await this.resultOrigin(tx, 'incremental', results[0]!.request.model, id);
      if (!profile) return;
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
          return { product_id: input.productId, input_id: input.productId, payload: input.payload, retryOf: version.retryOf,
            fingerprint: version.fingerprint, content_version: BigInt(version.contentVersion),
            standardization_revision: BigInt(version.revision), display_revision: BigInt(version.displayRevision) };
        });
        await this.publishIdentities(tx, id, members.map(member => member.product_id), {
          reference: { inputs, candidates: request.candidates }, document: decision, batchId: null,
        }, { members, profile, reviewedImport });
      }
      if (snapshot.size) throw new Error('Incomplete identity batch');
      signal.throwIfAborted();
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
  async publishAttributes(task: AttributeTask, signal: AbortSignal, jobId: bigint) {
    const { members, results: items } = task;
    const job = { job_type: task.attribute, pipeline_versions: pipelineVersionSnapshot(task.model) };
    await this.atomicPublish(async tx => {
      signal.throwIfAborted();
      const profile = await this.resultOrigin(tx, task.attribute, task.model, jobId);
      if (!profile) return;
      const ids = [...new Set(members.map(member => member.input_id))];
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
        .execute() : [];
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

      for (const member of members) {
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
        if (skip) continue;
        const identity = member.payload.standardIdentity ?? null;
        const evidence = { shopSource: source, standardIdentity: identity, warrantyEligible,
          shopText: text ? { hash: text.hash } : null };
        const outcome = { outcome: result.outcome, reasonCode: result.reasonCode ?? null };
        await sql`insert into product_ai_evidence(product_id,job_id,input_id,identity_hash,content_version,fingerprint,
          standardization_revision,status,reason_code,source,outcome,uncertain,execution_status)
          values(${member.product_id},${jobId},${member.input_id},${profile},${member.content_version},${member.fingerprint},
            ${member.standardization_revision},${result.outcome === 'failed' ? 'failed' : 'classified'},${result.reasonCode ?? null},
            ${jsonb(evidence)},${jsonb(outcome)},false,'completed')`.execute(tx);
      }
      if (changed) await bumpCatalogVersion(tx);
      signal.throwIfAborted();
    });
  }

  private async publishIdentities(tx: Transaction<DatabaseSchema>, jobId: bigint, productIds: bigint[],
    review: { batchId: bigint | null; reference: { inputs: ReadonlyArray<{ id: string; candidateStandardProductIds: readonly string[] }>;
      candidates: readonly CandidateDocument[] }; document: ParsedStandardizationResponse },
    backfill: { profile: Buffer; reviewedImport: boolean; members: Array<{ product_id: bigint; input_id: bigint; payload: JsonValue; retryOf?: string;
      content_version: bigint; fingerprint: string; standardization_revision: bigint; display_revision: bigint }> }) {
    const result = { inputs: new Set<bigint>(), processed: 0, classified: 0 };
    if (!productIds.length) return result;
    const candidatesByInput = new Map(review.reference.inputs.map(input => [input.id, new Set(input.candidateStandardProductIds)]));
    const decisions = new Map(review.document.items.map(item => [item.id, item]));
    const { members } = backfill;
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
    const eligible = backfill.reviewedImport ? new Set(productIds)
      : new Set((await this.missingProducts(tx).select('p.id').where('p.id', 'in', productIds).execute()).map(row => row.id));
    if (members.some(member => member.retryOf)) {
      const retryable = await retryPoolQuery(tx, productIds).select(['p.id', 'r.job_id']).execute();
      for (const row of retryable) {
        if (members.some(member => member.product_id === row.id && member.retryOf === String(row.job_id))) eligible.add(row.id);
      }
    }
    const nameTargets = await publishedNameTargets(tx, productIds, names);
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
      if (!eligible.has(member.product_id)) continue;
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
      if (sourceChanged) continue;
      if (product.standardization_locked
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
      const code = status === 'classified' ? null : reasonCode ?? 'invalid_response';
      await sql`insert into product_ai_evidence(product_id,job_id,input_id,identity_hash,content_version,fingerprint,
          standardization_revision,status,reason_code,uncertain,execution_status)
        values(${member.product_id},${jobId},${member.input_id},${backfill.profile},${member.content_version},${member.fingerprint},
          ${member.standardization_revision},${status},${code},false,'completed')`.execute(tx);
      await sql`insert into product_identity_decisions(job_id,product_id,input_id,content_version,fingerprint,status,
        standard_product_id,tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at)
        values(${jobId},${member.product_id},${member.input_id},${member.content_version},${member.fingerprint},${status},
          ${standardProductId},'[]',${jsonb(displayEvidence as unknown as JsonValue)},${code},${reason},
          ${jsonb(publishedDecision as unknown as JsonValue)},${status === 'unclassified' && !unmatched},now(),now())`.execute(tx);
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

  private async task(id: bigint) {
    const task = await (await this.tasks()).describe(id);
    if (!task) throw new DomainNotFoundError('AI_JOB_NOT_FOUND', '任务不存在或已过期');
    return task;
  }

  async adminTaskQueue(input: TaskQueueFilter) {
    return readAiTaskQueue(process.env.AI_TASK_REDIS_URL ? await this.tasks() : null, input);
  }

  async adminStatus() {
    const runtime = readAiStandardizationRuntimeStatus();
    if (runtime.configured) {
      for await (const task of (await this.tasks()).tasks()) {
        if (!isAttributeJobType(task.jobType)) return { ...runtime, ...await this.adminJobSnapshot(BigInt(task.id)) };
      }
    }
    return { ...runtime, job: null, progress: emptyProgress(), currentBatches: [], errors: [] };
  }

  async adminJobSnapshot(id: bigint) {
    const task = await this.task(id);
    const progress = taskProgress(task);
    const job = { ...task, job_type: task.jobType, phase: progress.phase, total: progress.total, processed: progress.processed,
      created_at: task.createdAt, finished_at: task.finishedAt, error: progress.error };
    return { job, progress: { ...emptyProgress(), ...progress }, currentBatches: [], errors: task.reason ? [{ error: task.reason }] : [] };
  }

  async getJobProgress(id: bigint, since?: bigint) {
    const task = await this.task(id);
    return since !== undefined && BigInt(task.version) <= since ? null : { ...emptyProgress(), ...taskProgress(task) };
  }

  async *streamJobEvents(id: bigint, since: bigint, signal: AbortSignal) {
    while (!signal.aborted) {
      const task = await this.task(id);
      if (BigInt(task.version) > since) {
        since = BigInt(task.version);
        yield { type: 'progress', id: task.version, data: { ...emptyProgress(), ...taskProgress(task) } };
      } else yield { type: 'keepalive', id: task.version, data: null };
      if (task.finishedAt) return;
      await sleep(1000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  }

  private async control(id: bigint, action: 'pause' | 'resume' | 'cancel') {
    if (!await (await this.tasks()).control(id, action)) throw new DomainConflictError('AI_JOB_STATE', '当前任务状态不允许此操作');
    return this.task(id);
  }
  pauseJob(id: bigint) { return this.control(id, 'pause'); }
  resumeJob(id: bigint) { return this.control(id, 'resume'); }
  cancelJob(id: bigint) { return this.control(id, 'cancel'); }

  async createJob(input: CreateJobInput, retry?: Map<bigint, bigint>) {
    const queue = await this.tasks();
    const ids = [];
    for await (const batch of this.planMissingIdentities(input.model, { queue, productIds: input.productIds,
      shopId: input.scopeShopId ?? undefined, retry, batchSize: input.batchSize })) {
      if (batch.request) ids.push(await enqueueIdentity(queue, batch.request, batch.versions, input.priority, input.scopeShopId?.toString()));
    }
    if (!ids.length) throw new DomainNotFoundError('AI_JOB_EMPTY', '没有可处理商品');
    return { id: ids[0], ids, status: 'queued' };
  }

  async retryJob(id: bigint) {
    const task = await this.task(id);
    if (task.status !== 'failed' || isAttributeJobType(task.jobType)) throw new DomainConflictError('AI_JOB_STATE', '请按商品重新预览并创建任务');
    const productIds = task.productIds.map(BigInt);
    return this.createJob({ productIds, model: task.model }, new Map(productIds.map(productId => [productId, id])));
  }

  async retryPool(input: { model: string; requestId: string; productIds?: readonly bigint[] }) {
    const rows = await retryPoolQuery(this.database, input.productIds).select(['p.id','r.job_id']).orderBy('p.id').execute();
    return this.createJob({ productIds: rows.map(row => row.id), model: input.model }, new Map(rows.map(row => [row.id, row.job_id])));
  }

  private async createAttributes(input: TagJobRequest, kind: AttributeJobType) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(input.requestId)) {
      throw new DomainValidationError('AI_TAG_REQUEST_INVALID','requestId 必须是 UUID');
    }
    if (input.allPending) {
      if (input.previewDigest !== undefined) {
        throw new DomainValidationError('AI_TAG_PREVIEW_NOT_ALLOWED', '全部未完成任务不支持预览摘要');
      }
      if (input.productIds || input.scopeShopId !== undefined || input.retryOfJobId !== undefined) {
        throw new DomainValidationError('AI_TAG_SCOPE_REQUIRED','全部未完成不能同时指定其他范围');
      }
    }
    const queue = await this.tasks();
    const ids: bigint[] = [];
    if (input.allPending) {
      for await (const productIds of this.productPages()) {
        ids.push(...await queueAttributes(this.database, queue, { productIds, model: input.model }, kind));
      }
    } else ids.push(...await queueAttributes(this.database, queue, input, kind));
    if (!ids.length) throw new DomainNotFoundError('AI_JOB_EMPTY', '没有可处理商品');
    return { id: ids[0], ids, status: 'queued' };
  }

  previewTagJob(input: TagJobScope & {model:string}) { return previewTagJob(this.database,input); }
  createTagJob(input: TagJobRequest) { return this.createAttributes(input, 'tag_extraction'); }
  previewMembershipFeatureJob(input: TagJobScope & {model:string}) { return previewMembershipFeatureJob(this.database,input); }
  createMembershipFeatureJob(input: TagJobRequest) { return this.createAttributes(input, 'membership_features'); }
  previewProductTextReviewJob(input: TagJobScope & {model:string}) { return previewProductTextReviewJob(this.database,input); }
  createProductTextReviewJob(input: TagJobRequest) { return this.createAttributes(input, 'text_review'); }

  async listTagJobResults(input: { jobId: bigint; limit: number; cursor?: string }) {
    const after = parseCursor(input.cursor) ?? 0n;
    const rows = await this.database.selectFrom('product_ai_context as result').innerJoin('products as p','p.id','result.product_id')
      .select(['result.product_id as productId','result.status','result.reason_code as reasonCode','result.output','p.name','p.spec'])
      .where('result.job_id','=',input.jobId).where('result.product_id','>',after).orderBy('result.product_id').limit(input.limit + 1).execute();
    const items = rows.slice(0,input.limit).map(row => stringifyBigints(row));
    return { items, nextCursor: rows.length > input.limit ? String(items.at(-1)!.productId) : null };
  }

  async tagProductAudit(jobId: bigint, productId: bigint) {
    const row = await this.database.selectFrom('product_ai_context').select(['status','reason_code','output','pipeline_versions'])
      .where('job_id','=',jobId).where('product_id','=',productId).executeTakeFirst();
    if (!row) throw new DomainNotFoundError('AI_TAG_RESULT_NOT_FOUND', '结果不存在');
    return { jobId: String(jobId), productId: String(productId), ...row };
  }
  listRetryPool(input: { limit: number; cursor?: string }) {
    return readRetryPool(this.database, { limit: Math.min(100, Math.max(1, Math.trunc(input.limit))), afterId: parseCursor(input.cursor) }, this.unclassifiedSource);
  }

  async listJobResults(input: { jobId: bigint; limit: number; cursor?: string }): Promise<KeysetPage<ReviewProduct>> {
    const afterId = parseCursor(input.cursor);
    const size = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const rows = await this.database.selectFrom('product_identity_results as r')
      .innerJoin('products as p', 'p.id', 'r.product_id').innerJoin('shops as s', 's.id', 'p.shop_id')
      .select(resultRequestError.as('requestError'))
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

  async listStandardProductsByCursor(input: { jobId: bigint; query?: string; limit: number; cursor?: string; includeTotal?: boolean }): Promise<KeysetPage<StandardProductSummary>> {
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const afterId = parseCursor(input.cursor);
    const escaped = input.query?.trim().replace(/[\\%_]/g, '\\$&');
    const rows = await sql<Record<string, unknown>>`
      select sp.id as "standardProductId", sp.standard_key as "standardProductKey", sp.name as "standardName", sp.platform,
        count(*)::int as "productCount", count(distinct p.shop_id)::int as "shopCount"
      from product_identity_results r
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
        from product_identity_results r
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
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit)));
    const afterId = parseCursor(input.cursor);
    const rows = await sql<Record<string, unknown>>`
      select p.id as "productId",p.name,p.spec,s.name as "shopName",sp.name as "standardName",sp.platform,
        r.tags,r.evidence,r.reason,r.decision,r.published_at as "publishedAt"
      from product_identity_results r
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
