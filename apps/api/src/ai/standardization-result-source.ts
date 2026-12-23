import { sql, type RawBuilder, type Selectable, type Transaction } from 'kysely';
import type { AiStandardizationResultTable, DatabaseSchema } from '../database/types.js';
import { currentExecutionPipeline } from './pipeline-versions.js';
import { hasUncertainMemberRequest, lostBatchRequest } from './request-outcome.js';

export const resultRequestError = sql<string | null>`case when r.batch_id is null and r.reason_code='request_outcome_unknown'
  then (select request_error from product_identity_decisions d where d.product_id=r.product_id and d.job_id=r.job_id)
  else b.error end`;

export async function retainProductOutcomes(tx: Transaction<DatabaseSchema>, jobIds: readonly bigint[]) {
  const ids = sql`${jobIds.map(String)}::bigint[]`;
  await sql`insert into product_ai_evidence(product_id,job_id,input_id,identity_hash,content_version,fingerprint,
      standardization_revision,status,reason_code,source,outcome,uncertain,execution_status)
    select m.product_id,m.job_id,m.input_id,profile.identity_hash,m.content_version,m.fingerprint,
      m.standardization_revision,m.status,m.reason_code,
      case when j.job_type in ('tag_extraction','membership_features','text_review') then
        jsonb_build_object('shopSource',m.payload->'shopSource','standardIdentity',m.payload->'standardIdentity',
          'warrantyEligible',m.payload->'warrantyEligible','shopText',jsonb_build_object('hash',m.payload#>'{shopText,hash}')) end,
      case when j.job_type in ('tag_extraction','membership_features','text_review') and m.output is not null then
        case when m.status='failed' or m.output->>'outcome' in ('failed','review','partial_success')
          or coalesce(m.output->>'reasonCode',m.reason_code)='request_outcome_unknown' then m.output
          else jsonb_build_object('outcome',m.output->'outcome','reasonCode',m.output->'reasonCode') end end,
      ${hasUncertainMemberRequest()},e.status
    from ai_job_input_members m join ai_jobs j on j.id=m.job_id
    left join ai_job_report_rows profile on profile.job_id=m.job_id
    left join ai_standardization_executions e on e.product_id=m.product_id and e.job_id=m.job_id
    where m.job_id=any(${ids}) and ((j.job_type in ('tag_extraction','membership_features','text_review')
        and (m.output is not null or m.status in ('classified','unclassified','failed')))
      or (e.id is not null and e.status='completed' and m.reason_code is distinct from 'offer_unavailable')
      or ${hasUncertainMemberRequest()} or exists (
        select 1 from ai_standardization_results r where r.job_id=m.job_id and r.product_id=m.product_id
          and r.reason_code is distinct from 'offer_unavailable'))`.execute(tx);
  await sql`insert into product_identity_decisions(job_id,product_id,batch_id,input_id,content_version,fingerprint,status,
      standard_product_id,tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at,request_error)
    select r.job_id,r.product_id,null,r.input_id,r.content_version,r.fingerprint,r.status,r.standard_product_id,
      r.tags,r.evidence,r.reason_code,r.reason,r.decision,r.current_assignment_preserved,r.published_at,r.created_at,
      case when r.reason_code='request_outcome_unknown' then
        substring(lower(b.error) from 'timed out after [0-9]+ms|timeout|timed out|busy|overload|unavailable|stream|terminated|socket|connection|openai_error') end
    from (select job_id,product_id,batch_id,input_id,content_version,fingerprint,status,standard_product_id,
        tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at
      from ai_standardization_results where job_id=any(${ids}) and reason_code is distinct from 'offer_unavailable'
      union all (${lostStandardizationResults(undefined, undefined, ids)})) r
    left join ai_job_batches b on b.id=r.batch_id`.execute(tx);
}

/** Read-only fallback keeps lost requests visible before finalization can save member outcomes. */
export function standardizationResultSource(
  productId?: RawBuilder<unknown>,
  lost: RawBuilder<Selectable<AiStandardizationResultTable>> = lostStandardizationResults(productId),
) {
  return sql<Selectable<AiStandardizationResultTable>>`(
    select job_id,product_id,batch_id,input_id,content_version,fingerprint,status,standard_product_id,
      tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at
    from product_identity_results ${productId === undefined ? sql`` : sql`where product_id=${productId}`}
    union all (${lost})
  )`;
}

export function lostStandardizationResults(productId?: RawBuilder<unknown>, productScope?: RawBuilder<unknown>, jobs?: RawBuilder<unknown>) {
  const executing = sql<boolean>`j.status in ('queued','running') and not j.pause_requested and not j.cancel_requested
    and ${currentExecutionPipeline()}`;
  return sql<Selectable<AiStandardizationResultTable>>`select distinct on (m.job_id,m.product_id)
      m.job_id,m.product_id,b.id as batch_id,m.input_id,m.content_version,m.fingerprint,
      'unclassified'::text as status,null::bigint as standard_product_id,
      '[]'::jsonb as tags,'[]'::jsonb as evidence,'request_outcome_unknown'::text as reason_code,
      '模型请求结果未能确认，未自动重发；可手动重试'::text as reason,
      '{}'::jsonb as decision,true as current_assignment_preserved,
      coalesce(b.finished_at,b.queued_at) as published_at,b.queued_at as created_at
    from ai_job_input_members m
    ${productScope ? sql`join ${productScope} lost_scope on lost_scope.id=m.product_id` : sql``}
    join ai_jobs j on j.id=m.job_id
    join ai_job_batches b on b.job_id=m.job_id
    ${productId === undefined
      ? sql`join lateral jsonb_array_elements(case when jsonb_typeof(b.product_ids)='array' then b.product_ids else '[]'::jsonb end)
          batch_input(value) on batch_input.value=to_jsonb(m.input_id::text)`
      : sql`and b.product_ids @> jsonb_build_array(m.input_id::text)`}
    where ${productId === undefined ? sql`true` : sql`m.product_id=${productId}`}
      ${jobs ? sql`and m.job_id=any(${jobs})` : sql``}
      and j.job_type not in ('tag_extraction','membership_features','text_review')
      and b.step='request' and ${lostBatchRequest('b', executing)}
      and not exists(select 1 from ai_standardization_results saved where saved.job_id=m.job_id and saved.product_id=m.product_id)
    order by m.job_id,m.product_id,b.id desc`;
}
