import { sql, type RawBuilder } from 'kysely';
import { hasUncertainMemberRequest, unknownRequestReason } from './request-outcome.js';
import { PIPELINE_VERSIONS, STANDARDIZATION_POLICY_VERSION, taskResultVersions, currentExecutionPipeline } from './pipeline-versions.js';
import type { EvidenceCitation } from './ai.schemas.js';
import { API_RELAY_EXCLUSION_CODE } from '../standardization/catalog-exclusion.js';
import { hasUsableOffer } from './offer-eligibility.js';
import { lostStandardizationResults, standardizationResultSource } from './standardization-result-source.js';

export const RETRYABLE_RESULT_REASONS = ['unmatched', 'request_outcome_unknown', 'invalid_response', 'provider_error', 'evidence_invalid', 'attribute_conflict', 'missing_id', 'result_not_saved'] as const;
export const PROCESSING_REASON_CODES = [
  ...RETRYABLE_RESULT_REASONS, 'candidate_unavailable', 'insufficient_source', 'identity_conflict',
  'publication_blocked', 'review_rejected', 'manual_decision_preserved', 'input_too_large',
  'offer_unavailable', 'not_processed', 'source_changed', 'unassigned', 'in_progress', 'policy_stale',
  'assignment_unavailable', 'manual_quarantine', 'manual_exclude', 'other_unclassified',
  'publication_error', 'provider_policy_rejection', 'api_relay_excluded',
] as const;

export function productProcessingDisposition(reasonCode: unknown): 'review_required' | 'retry_available' | 'pending' | 'handled' {
  if (reasonCode === API_RELAY_EXCLUSION_CODE || reasonCode === 'manual_exclude') return 'handled';
  if (reasonCode === 'candidate_unavailable' || reasonCode === 'insufficient_source') return 'review_required';
  if (reasonCode === 'identity_conflict' || reasonCode === 'publication_blocked' || reasonCode === 'review_rejected'
    || reasonCode === 'manual_decision_preserved' || reasonCode === 'manual_quarantine'
    || reasonCode === 'assignment_unavailable' || reasonCode === 'input_too_large') return 'review_required';
  if (RETRYABLE_RESULT_REASONS.some(reason => reason === reasonCode)) return 'retry_available';
  return 'pending';
}

export interface ProductProcessingState {
  reasonCode: string;
  reason?: string | null;
  requestError?: string | null;
  manualReason?: string | null;
  evidence?: EvidenceCitation[] | null;
}

export interface ProductProcessingSummary {
  reasonCode: string;
  processingDisposition: ReturnType<typeof productProcessingDisposition>;
  reason: string;
  evidence?: EvidenceCitation[];
}

export function productProcessingSummary(state: ProductProcessingState): ProductProcessingSummary {
  const manual = ['manual_decision_preserved', 'manual_quarantine', 'manual_exclude'].includes(state.reasonCode);
  const manualReason = state.manualReason?.replace(
    /^\[codex-offline-manual:[a-zA-Z0-9-]+\] manifest=[a-f0-9]{64}; Codex [^;]+; action=[a-z_]+; unlock=(?:true|false); allowEvidenceConflict=(?:true|false); /u, '');
  const reason = manual ? manualReason || '保留当前证据版本的人工决定或持续锁定。'
    : state.reasonCode === 'offer_unavailable' ? '最新报价缺货、过期或不可用，等待报价恢复后再处理。'
    : state.reasonCode === 'not_processed' ? '尚无模型处理结果。'
    : state.reasonCode === 'in_progress' ? '当前资料已有处理任务，请在任务台查看排队、暂停或执行状态。'
    : state.reasonCode === 'source_changed' ? '商品资料或人工归类已变化，历史处理结果已过期。'
    : state.reasonCode === 'policy_stale' ? '历史任务使用的处理流程版本已过期，需要按当前流程重新处理。'
    : state.reasonCode === 'assignment_unavailable' ? '原归属标准尚未验证、已隔离或已合并，需要选择有效标准重新核验。'
    : state.reasonCode === 'unassigned' ? '模型已返回结果，但当前没有已发布的有效归属。'
    : state.reasonCode === 'request_outcome_unknown' ? unknownRequestReason(state.requestError)
    : state.reason || '处理未完成，历史记录未提供具体原因。';
  return {
    reasonCode: state.reasonCode,
    processingDisposition: productProcessingDisposition(state.reasonCode),
    reason: reason.replace(/\s+/gu, ' ').trim().slice(0, manual ? 500 : 240),
    ...(!manual && !['source_changed', 'not_processed', 'offer_unavailable', 'policy_stale', 'in_progress', 'assignment_unavailable'].includes(state.reasonCode)
      && Array.isArray(state.evidence) && state.evidence.length > 0 ? { evidence: state.evidence } : {}),
  };
}

/** One reason definition for pagination, filtering and queue statistics. */
export function productProcessingState(product = 'p') {
  return processingStateQuery<ProductProcessingState>(product, true);
}

export function productProcessingReason(product = 'p', joinedResult = false) {
  return processingStateQuery<string>(product, false, joinedResult);
}

export function productProcessingResults(scope: RawBuilder<unknown>) {
  return processingResults('p', false, scope);
}

function processingResults(product: string, details: boolean, scope?: RawBuilder<unknown>) {
  const field = (name: string) => sql.ref(`${product}.${name}`);
  const policy = sql<boolean>`result_job.prompt_version=${PIPELINE_VERSIONS.prompt}
    and result_job.rule_version=${STANDARDIZATION_POLICY_VERSION}
    and result_job.pipeline_versions @> ${JSON.stringify(taskResultVersions('standardization'))}::jsonb`;
  // 队列范围估算偏大时仍按结果主键读取，避免为少量待处理结果扫描全库任务和成员。
  const history = scope ? sql`
    join lateral(select prompt_version,rule_version,pipeline_versions from ai_jobs where id=result.job_id offset 0) result_job on true
    left join lateral(select content_version,fingerprint,standardization_revision from ai_job_input_members
      where job_id=result.job_id and product_id=result.product_id offset 0) input on true`
    : sql`join ai_jobs result_job on result_job.id=result.job_id
      left join ai_job_input_members input on input.job_id=result.job_id and input.product_id=result.product_id`;
  return sql`${scope ? sql`with scoped_results as materialized (
      select result.product_id,result.job_id,result.batch_id,result.content_version,result.fingerprint,result.status,result.reason_code
      from ${standardizationResultSource(undefined, lostStandardizationResults(undefined, scope))} result
      join ${scope} ${sql.id(product)} on ${field('id')}=result.product_id
    )` : sql``}
    select ${scope ? sql`distinct on (result.product_id)` : sql``}
      result.product_id,result.job_id,result.batch_id,result.content_version,result.fingerprint,result.status,result.reason_code,
      ${details ? sql`result.reason,result.evidence,` : sql``}input.content_version input_version,input.fingerprint input_fingerprint,
      input.standardization_revision input_revision,(${policy}) policy_current
    from ${scope ? sql`scoped_results` : standardizationResultSource(field('id'))} result
    ${scope ? sql`join ${scope} ${sql.id(product)} on ${field('id')}=result.product_id` : sql``}
    ${history}
    order by ${scope ? sql`result.product_id,` : sql``}
      (result.content_version=${field('content_version')} and result.fingerprint=${field('content_fingerprint')}
        and input.standardization_revision=${field('standardization_revision')}
        and (result.reason_code='request_outcome_unknown' or (${policy}))) desc nulls last,result.job_id desc
    ${scope ? sql`` : sql`limit 1`}`;
}

function processingStateQuery<T>(product: string, details: boolean, joinedResult = false) {
  const field = (name: string) => sql.ref(`${product}.${name}`);
  const manual = sql<boolean>`(${field('standardization_locked')} or (d.evidence_known
    and d.content_version=${field('content_version')} and d.content_fingerprint=${field('content_fingerprint')}))`;
  const reason = sql<string>`case
        when ${manual} and d.action in ('quarantine','exclude')
          then case d.action when 'quarantine' then 'manual_quarantine' else 'manual_exclude' end
        when exists(select 1 from standard_product_members member join standard_products standard on standard.id=member.standard_product_id
          where member.product_id=${field('id')} and member.publication_state='published'
            and (standard.verification_state<>'verified' or standard.merged_into_id is not null)) then 'assignment_unavailable'
        when ${manual} then 'manual_decision_preserved'
        when r.reason_code='api_relay_excluded' and r.policy_current
          and r.content_version=${field('content_version')} and r.input_version=${field('content_version')}
          and r.fingerprint=${field('content_fingerprint')} and r.input_fingerprint=${field('content_fingerprint')}
          and r.input_revision=${field('standardization_revision')} then 'api_relay_excluded'
        when not ${hasUsableOffer(`${product}.id`)} then 'offer_unavailable'
        when r.job_id is null then case when ${activeStandardizationWork(product)} then 'in_progress' else 'not_processed' end
        when r.content_version is distinct from ${field('content_version')} or r.input_version is distinct from ${field('content_version')}
          or r.fingerprint is distinct from ${field('content_fingerprint')} or r.input_fingerprint is distinct from ${field('content_fingerprint')}
          or r.input_revision is distinct from ${field('standardization_revision')} then 'source_changed'
        when r.reason_code is distinct from 'request_outcome_unknown' and not coalesce(r.policy_current,false) then 'policy_stale'
        when r.reason_code='stale_pipeline' then 'policy_stale'
        when r.status='unclassified' then case when r.reason_code=any(${PROCESSING_REASON_CODES}::text[])
          then r.reason_code else 'other_unclassified' end
        else 'unassigned' end`;
  return sql<T>`(
    select ${details ? sql`jsonb_build_object('reasonCode',${reason},
      'reason',r.reason,'evidence',r.evidence,'requestError',b.error,'manualReason',d.reason)` : reason}
    from (select 1) anchor
    left join lateral(select action,evidence_known,content_version,content_fingerprint,reason
      from product_standardization_decisions where product_id=${field('id')} order by id desc limit 1) d on true
    ${joinedResult ? sql`` : sql`left join lateral(${processingResults(product, details)}) r on true`}
    ${details ? sql`left join ai_job_batches b on b.id=r.batch_id` : sql``}
  )`;
}

/** Unknown requests also block automatic backfill; a version bump is not retry authorization. */
export function hasCurrentStandardizationResult(product = 'p') {
  return sql<boolean>`(exists (select 1 from ai_standardization_results r
    join ai_job_input_members m on m.job_id = r.job_id and m.product_id = r.product_id
    join ai_jobs result_job on result_job.id = r.job_id
    where r.product_id = ${sql.ref(product + '.id')}
      and r.reason_code is distinct from 'offer_unavailable'
      and (r.reason_code = 'request_outcome_unknown' or (
        result_job.prompt_version = ${PIPELINE_VERSIONS.prompt} and result_job.rule_version = ${STANDARDIZATION_POLICY_VERSION}
        and result_job.pipeline_versions @> ${JSON.stringify(taskResultVersions('standardization'))}::jsonb))
      and r.content_version = ${sql.ref(product + '.content_version')}
      and m.content_version = ${sql.ref(product + '.content_version')}
      and r.fingerprint = ${sql.ref(product + '.content_fingerprint')}
      and m.fingerprint = ${sql.ref(product + '.content_fingerprint')}
      and m.standardization_revision = ${sql.ref(product + '.standardization_revision')})
    or exists (select 1 from ai_job_input_members m join ai_jobs j on j.id=m.job_id
      where m.product_id=${sql.ref(product + '.id')}
        and j.job_type not in ('tag_extraction','membership_features','text_review')
        and m.content_version=${sql.ref(product + '.content_version')}
        and m.fingerprint=${sql.ref(product + '.content_fingerprint')}
        and m.standardization_revision=${sql.ref(product + '.standardization_revision')}
        and ${hasUncertainMemberRequest()}
        and not exists(select 1 from ai_standardization_results saved
          where saved.job_id=m.job_id and saved.product_id=m.product_id)))`;
}

export function hasPublishedAssignment(product = 'p') {
  return sql<boolean>`exists (select 1 from standard_product_members assignment
    join standard_products standard on standard.id = assignment.standard_product_id
    where assignment.product_id = ${sql.ref(product + '.id')}
      and assignment.publication_state = 'published'
      and standard.verification_state = 'verified' and standard.merged_into_id is null)`;
}

/** Isolation requires a current review or an explicit ongoing lock. */
export function hasManualIsolation(product = 'p') {
  return sql<boolean>`exists (select 1 from product_standardization_decisions d
    where d.product_id = ${sql.ref(product + '.id')} and d.action in ('quarantine', 'exclude')
      and (${sql.ref(product + '.standardization_locked')} or (d.evidence_known and d.content_version = ${sql.ref(product + '.content_version')}
        and d.content_fingerprint = ${sql.ref(product + '.content_fingerprint')}))
      and not exists (select 1 from product_standardization_decisions newer where newer.product_id = d.product_id and newer.id > d.id))`;
}

export function productStandardizationOutcome(product = 'p') {
  return sql<'classified' | 'cannot_process' | null>`case when ${hasPublishedAssignment(product)} then 'classified'
    when ${hasManualIsolation(product)} or ${hasCurrentRelayExclusion(product)} then 'cannot_process'
    else null end`;
}

export function hasCurrentRelayExclusion(product = 'p') {
  return sql<boolean>`coalesce((select r.reason_code = ${API_RELAY_EXCLUSION_CODE}
    from ai_standardization_results r
    join ai_job_input_members m on m.job_id = r.job_id and m.product_id = r.product_id
    join ai_jobs j on j.id = r.job_id
    where r.product_id = ${sql.ref(product + '.id')}
      and j.prompt_version = ${PIPELINE_VERSIONS.prompt} and j.rule_version = ${STANDARDIZATION_POLICY_VERSION}
      and j.pipeline_versions @> ${JSON.stringify(taskResultVersions('standardization'))}::jsonb
      and r.content_version = ${sql.ref(product + '.content_version')} and m.content_version = r.content_version
      and r.fingerprint = ${sql.ref(product + '.content_fingerprint')} and m.fingerprint = r.fingerprint
      and m.standardization_revision = ${sql.ref(product + '.standardization_revision')}
    order by r.job_id desc limit 1), false)`;
}

function activeStandardizationWork(product: string) {
  const field = (name: string) => sql.ref(`${product}.${name}`);
  return sql<boolean>`exists (select 1 from ai_job_input_members active
  join ai_jobs j on j.id = active.job_id
  where active.product_id = ${field('id')} and active.content_version = ${field('content_version')}
    and active.fingerprint = ${field('content_fingerprint')}
    and active.standardization_revision = ${field('standardization_revision')}
    and ${currentExecutionPipeline()}
    and j.status in ('queued', 'running', 'paused', 'ready') and not j.cancel_requested
    and (active.status in ('queued', 'processing') or exists (
      select 1 from ai_job_batches pending where pending.job_id = active.job_id
        and pending.status in ('queued', 'running') and pending.step <> 'done'
        and pending.product_ids @> jsonb_build_array(active.input_id::text))))`;
}

export const hasActiveStandardizationWork = activeStandardizationWork('p');
