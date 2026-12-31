import { createHash } from 'node:crypto';
import { encode } from './redis-identity-worker.js';
import type { RedisTaskQueue } from './redis-task-queue.js';
import { taskExecutionVersions } from './pipeline-versions.js';
import { sql, type Kysely, type Transaction, type RawBuilder } from 'kysely';
import { DomainConflictError, DomainValidationError } from '../common/errors.js';
import { jsonb, type AttributeJobType as AttributeJobKind, type DatabaseSchema, type JsonValue } from '../database/types.js';
import { readAiBatchLimits } from '../config/env.js';
import { encodeMembershipFeatureInput, MEMBERSHIP_FEATURE_MAX_ITEMS } from './membership-feature-request.js';
import { projectTagInput } from './tag-extraction-request.js';
import { buildExtractionPayload, estimateInputSize, extractionContextKey } from './adaptive-batching.js';
import { planIndependentStandardizationBatches } from './standardization-batch-planner.js';
import { currentManualDecision } from './ai-retry-pool.js';
import { pipelineVersionSnapshot, taskResultVersions } from './pipeline-versions.js';
import { prepareTextReview, readTextEvidence } from '../shops/shop-text-review.js';
import { readCurrentMembershipFeatures } from '../standardization/membership-classification.js';
import { currentSourceChangeReuse } from '../standardization/decision-history.js';

type Db = Kysely<DatabaseSchema> | Transaction<DatabaseSchema>;
export interface TagJobScope { allPending?: boolean; productIds?: readonly bigint[]; scopeShopId?: bigint; retryOfJobId?: bigint }
export interface TagJobRequest extends TagJobScope { model: string; requestId: string; previewDigest?: string }
const MAX_SCOPE = 500;
export function currentMembershipFeatureIdentity(member: 'm' | 'newer', standard = 'standard') {
  return sql<boolean>`${sql.ref(`${member}.payload`)}->'standardIdentity'=jsonb_build_object(
    'family',${sql.ref(`${standard}.canonical_family`)},'product',${sql.ref(`${standard}.canonical_product`)},'tier',${sql.ref(`${standard}.canonical_tier`)})`;
}
export function currentTagMemberSource(member: 'm' | 'newer', warrantyEligible?: RawBuilder<boolean>) {
  const payload = sql.ref(`${member}.payload`);
  return sql<boolean>`${payload}->'shopSource'=jsonb_build_object('url',s.url,'protocol',s.protocol,'platform',s.platform)
    ${warrantyEligible ? sql`and ${payload}->'warrantyEligible'=to_jsonb(coalesce(${warrantyEligible},false))` : sql``}`;
}
function canonicalScope(input: TagJobScope) {
  if ((input.allPending !== undefined && input.allPending !== true) || Number(input.productIds !== undefined) + Number(input.scopeShopId !== undefined) + Number(input.allPending === true) !== 1 || (input.allPending && input.retryOfJobId !== undefined)) throw new DomainValidationError('AI_TAG_SCOPE_REQUIRED', '请选择全部未完成、商品或店铺范围');
  if (input.productIds && (!input.productIds.length || input.productIds.length > MAX_SCOPE || new Set(input.productIds.map(String)).size !== input.productIds.length || input.productIds.some(id => id <= 0n))) throw new DomainValidationError('AI_TAG_SCOPE_INVALID', '商品范围必须是 1 到 500 个不同的正整数');
  if (input.scopeShopId !== undefined && input.scopeShopId <= 0n) throw new DomainValidationError('AI_TAG_SCOPE_INVALID', '店铺 ID 无效');
  return { ...(input.allPending ? { allPending: true } : {}), productIds: input.productIds?.map(String).sort((a,b)=>BigInt(a)<BigInt(b)?-1:1) ?? null, scopeShopId: input.scopeShopId?.toString() ?? null, retryOfJobId: input.retryOfJobId?.toString() ?? null };
}
async function selection(db: Db, input: TagJobScope, kind: AttributeJobKind, pendingOnly = false) {
  const scope = canonicalScope(input);
  if (input.allPending) throw new DomainValidationError('AI_TAG_PREVIEW_SCOPE_INVALID','预览仅支持最多 500 个商品或单个店铺；全部未完成任务请直接创建');
  if(input.retryOfJobId!==undefined && !input.productIds) throw new DomainValidationError('AI_TAG_RETRY_SCOPE_INVALID','重试必须明确选择商品');
  const aiMembership = sql<boolean>`is_ai_membership(standard.canonical_family,standard.canonical_product,standard.canonical_tier)`;
  const reused = currentSourceChangeReuse();
  const allowedAssignment = sql<boolean>`(assignment.assignment_source='ai' or (assignment.assignment_source='human' and ${reused}))`;
  let query = db.selectFrom('products as p').innerJoin('shops as s','s.id','p.shop_id')
    .leftJoin('standard_product_members as assignment','assignment.product_id','p.id')
    .leftJoin('standard_products as standard','standard.id','assignment.standard_product_id')
    .select(['p.id','p.external_id','p.name','p.source_name','p.source_description','p.spec','p.source_category','p.source_data','p.membership_features','p.text_review','p.content_version','p.content_fingerprint','p.standardization_revision','p.standardization_locked','p.deleted_at','s.enabled','s.deleted_at as shop_deleted_at'])
    .select(['assignment.standard_product_id', 's.url as shop_url', 's.protocol as shop_protocol', 's.platform as shop_platform'])
    .select(['standard.canonical_family', 'standard.canonical_product', 'standard.canonical_tier', 'standard.display_revision'])
    .select(currentManualDecision.as('manual'))
    .select(reused.as('source_reused'))
    .select(sql<boolean>`coalesce(${allowedAssignment}
      and assignment.publication_state='published'
      and standard.verification_state='verified' and standard.merged_into_id is null,false)`.as('published'))
    .select(sql<boolean>`coalesce(assignment.assignment_source='human',false)`.as('human'))
    .select(aiMembership.as('ai_membership'))
    .orderBy('p.id');
  if (input.productIds) query = query.where('p.id','in',input.productIds);
  else if (input.scopeShopId !== undefined) query = query.where('p.shop_id','=',input.scopeShopId);
  if (pendingOnly) {
    query = query.where('p.deleted_at','is',null).where('s.deleted_at','is',null).where('s.enabled','=',true).where('p.standardization_locked','=',false)
      .where(sql<boolean>`not ${currentManualDecision}`)
      .where(allowedAssignment)
      .where('assignment.publication_state','=','published')
      .where('standard.verification_state','=','verified').where('standard.merged_into_id','is',null);
    if (kind === 'membership_features') query = query.where(aiMembership);
    const unknownOutcome = sql<boolean>`m.uncertain or coalesce(m.output->>'reasonCode',m.reason_code)='request_outcome_unknown'`;
    query = query
      .where(sql<boolean>`not coalesce((
        select (${kind === 'tag_extraction'} and m.output->>'outcome' in ('updated','unchanged','empty','review'))
          or (${unknownOutcome})
        from product_ai_context m
        where m.product_id=p.id and m.job_type=${kind}
          and m.content_version=p.content_version and m.standardization_revision=p.standardization_revision and m.fingerprint=p.content_fingerprint
          and ${kind === 'tag_extraction' ? currentTagMemberSource('m', aiMembership)
            : sql<boolean>`m.payload->'shopSource'=jsonb_build_object('url',s.url,'protocol',s.protocol,'platform',s.platform)`}
          ${kind === 'membership_features' ? sql`and (${currentMembershipFeatureIdentity('m')} or (${unknownOutcome}))` : sql``}
          ${kind === 'text_review' ? sql`and m.payload->'shopText'->>'hash'=p.source_data->'ratingText'->>'hash'` : sql``}
          and (m.pipeline_versions @> ${jsonb(taskResultVersions(kind))} or (${unknownOutcome}))
        order by m.job_id desc limit 1
      ),false)`);
  } else query = query.limit(MAX_SCOPE + 1);
  const products = await query.execute();
  if (products.length > MAX_SCOPE) throw new DomainValidationError('AI_TAG_SCOPE_TOO_LARGE','店铺范围超过 500 个商品，请选择全部未完成范围');
  if (input.retryOfJobId !== undefined) {
    if (products.length !== input.productIds!.length) throw new DomainValidationError('AI_TAG_RETRY_SCOPE_INVALID','重试商品不存在，请重新选择');
    const members = await db.selectFrom('product_ai_context').select(['product_id','job_type']).where('job_id','=',input.retryOfJobId).where('product_id','in',input.productIds!).execute();
    const source = members[0] ?? await db.selectFrom('product_ai_context').select('job_type').where('job_id','=',input.retryOfJobId).limit(1).executeTakeFirst();
    if (source?.job_type !== kind) throw new DomainValidationError('AI_TAG_RETRY_SOURCE_INVALID','重试来源必须是同类属性任务');
    const allowed = new Set(members.map(m=>String(m.product_id)));
    if (products.some(p=>!allowed.has(String(p.id))) || scope.productIds?.some(id=>!allowed.has(id))) throw new DomainValidationError('AI_TAG_RETRY_SCOPE_INVALID','重试范围必须属于来源标签任务');
  }
  const identified = products.map(product => ({ ...product, standardIdentity: {
    family: product.canonical_family ?? '', product: product.canonical_product ?? '', tier: product.canonical_tier ?? '',
  } }));
  const sized = identified.filter(product => !(kind === 'membership_features' && pendingOnly
    && readCurrentMembershipFeatures(product.membership_features, product, product.standardIdentity))).map(product => {
    const payload = buildExtractionPayload({id:String(product.id),name:product.name,sourceName:product.source_name,description:product.source_description || undefined,spec:product.spec,category:product.source_category,sourceData:product.source_data});
    if (kind === 'membership_features') {
      delete payload.shopText;
      payload.standardIdentity = product.standardIdentity;
    }
    if (kind === 'tag_extraction') payload.warrantyEligible = !!product.ai_membership;
    payload.shopSource = { url: product.shop_url, protocol: product.shop_protocol, platform: product.shop_platform };
    const fingerprint = product.content_fingerprint;
    const text = kind === 'membership_features' ? null : readTextEvidence(payload);
    const storedText = kind === 'text_review' && pendingOnly ? prepareTextReview(product) : null;
    const textCurrent = storedText?.source.url === product.shop_url && storedText.source.protocol === product.shop_protocol
      && storedText.source.platform === product.shop_platform;
    const inputKey = JSON.stringify([fingerprint,payload.warrantyEligible,extractionContextKey(payload),text ? [text.name,text.description,text.hash] : null]);
    const taskInput = { ...payload, id: String(product.id), name: payload.name as string,
      ...(kind === 'membership_features' ? { standardIdentity: product.standardIdentity } : {}) };
    const transport = kind === 'text_review' ? { id: taskInput.id, shopText: text }
      : kind === 'membership_features' && product.ai_membership ? encodeMembershipFeatureInput(taskInput) : projectTagInput(taskInput);
    const humanProtected = product.human && !product.source_reused;
    return {product,payload,fingerprint,inputKey,...estimateInputSize(transport as unknown as JsonValue), protected: !!(product.deleted_at || product.shop_deleted_at || !product.enabled || product.standardization_locked || product.manual || humanProtected
      || !product.published || (kind === 'membership_features' && !product.ai_membership)
      || (kind === 'text_review' && (!text || textCurrent)))};
  });
  return { scope, sized };
}
function plan(sized: Awaited<ReturnType<typeof selection>>['sized'], kind: AttributeJobKind = 'tag_extraction') {
  const representatives = new Map<string, typeof sized[number]>();
  for (const item of sized) if (!item.protected && !representatives.has(item.inputKey)) representatives.set(item.inputKey,item);
  const inputs=[...representatives.values()].map(item=>({productId:item.product.id,standardProductId:item.product.standard_product_id!,payload:item.payload,inputBytes:item.inputBytes,estimatedTokens:item.estimatedTokens}));
  const limits = readAiBatchLimits();
  if (kind === 'membership_features') limits.maxItems = Math.min(limits.maxItems, MEMBERSHIP_FEATURE_MAX_ITEMS);
  const warrantyInputs = kind === 'tag_extraction' ? inputs.filter(input => input.payload.warrantyEligible === true) : [];
  const ordinaryInputs = kind === 'tag_extraction' ? inputs.filter(input => input.payload.warrantyEligible !== true) : inputs;
  const batches = [
    ...planIndependentStandardizationBatches(warrantyInputs, { ...limits, maxItems: 1 }),
    ...planIndependentStandardizationBatches(ordinaryInputs, limits),
  ];
  const planned = new Set(batches.flatMap(b=>b.productIds.map(String)));
  return {representatives,batches,planned};
}
async function preview(db: Db,input: TagJobScope & {model:string},kind:AttributeJobKind) {
  const {scope,sized}=await selection(db,input,kind);
  const {representatives,batches,planned}=plan(sized,kind);
  const digest=createHash('sha256').update(JSON.stringify({...(kind==='membership_features'?{kind}:{}),scope,model:input.model,pipeline:pipelineVersionSnapshot(input.model),limits:readAiBatchLimits(),members:sized.map(i=>({id:String(i.product.id),version:String(i.product.content_version),revision:String(i.product.standardization_revision),displayRevision:String(i.product.display_revision),fingerprint:i.fingerprint,storedFingerprint:i.product.content_fingerprint,inputKey:i.inputKey,standardProductId:String(i.product.standard_product_id),shopSource:i.payload.shopSource,protected:i.protected}))})).digest('hex');
  return {scope,sized,representatives,batches,planned,digest};
}
async function previewAttributeJob(db: Db,input: TagJobScope & {model:string},kind:AttributeJobKind) {
  const p=await preview(db,input,kind);
  return {previewDigest:p.digest,productIds:p.sized.map(i=>String(i.product.id)),scope:p.scope,model:input.model,pipelineVersions:pipelineVersionSnapshot(input.model),counts:{selected:p.sized.length,missing:(input.productIds?.length ?? p.sized.length)-p.sized.length,protected:p.sized.filter(i=>i.protected).length,eligible:p.sized.filter(i=>!i.protected).length,oversized:p.sized.filter(i=>!i.protected&&!p.planned.has(String(p.representatives.get(i.inputKey)!.product.id))).length,uniqueInputs:p.representatives.size,requestBatches:p.batches.length}};
}
export function previewTagJob(db: Db,input: TagJobScope & {model:string}) { return previewAttributeJob(db,input,'tag_extraction'); }
export function previewMembershipFeatureJob(db: Db,input: TagJobScope & {model:string}) { return previewAttributeJob(db,input,'membership_features'); }
export function previewProductTextReviewJob(db: Db,input: TagJobScope & {model:string}) { return previewAttributeJob(db,input,'text_review'); }

export async function queueAttributes(db: Db, queue: RedisTaskQueue, input: TagJobScope & {
  model: string; previewDigest?: string; requestId?: string;
}, kind: AttributeJobKind) {
  const selectionPlan = input.requestId ? await preview(db, input, kind) : null;
  if (selectionPlan && selectionPlan.digest !== input.previewDigest) {
    throw new DomainConflictError('AI_TAG_PREVIEW_STALE', '商品范围或版本已变化，请重新预览');
  }
  const { sized } = selectionPlan ?? await selection(db, input, kind, true);
  const owner = (item: typeof sized[number]) => `${kind}:${item.product.id}:` + createHash('sha256').update(JSON.stringify([
    item.inputKey, String(item.product.content_version), String(item.product.standardization_revision),
    String(item.product.display_revision), item.payload.shopSource, input.requestId,
  ])).digest('hex');
  const available = await queue.available(sized.map(owner));
  const eligible = sized.filter(item => !item.protected && available.has(owner(item)));
  const { representatives, batches } = plan(eligible, kind);
  const ids: bigint[] = [];
  for (const batch of batches) {
    const products = new Set(batch.productIds);
    const selected = eligible.filter(item => products.has(representatives.get(item.inputKey)!.product.id));
    const members = selected.map(({ product, payload, inputKey, fingerprint }) => ({
      product_id: product.id, input_id: representatives.get(inputKey)!.product.id, payload, fingerprint,
      content_version: product.content_version, standardization_revision: product.standardization_revision,
      display_revision: product.display_revision!,
    }));
    const warranty = kind === 'tag_extraction' && members[0]!.payload.warrantyEligible === true;
    ids.push(await queue.enqueue(encode({ attribute: kind, pipeline: taskExecutionVersions(kind), model: input.model,
      members, stage: warranty ? 'warranty' : 'generate', results: [] }), { priority: 25,
      members: selected.map(owner), metadata: { jobType: kind, model: input.model,
        productIds: members.map(member => String(member.product_id)), scopeShopId: input.scopeShopId?.toString() } }));
  }
  return ids;
}
