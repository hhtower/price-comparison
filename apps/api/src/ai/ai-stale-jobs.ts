import { sql, type Kysely } from 'kysely';
import { isAttributeJobType, type AiJobType, type DatabaseSchema } from '../database/types.js';
import { currentExecutionPipeline, STALE_PIPELINE_REASON } from './pipeline-versions.js';
import { hasUncertainMemberRequest } from './request-outcome.js';
import { incrementJobProgress } from './ai-progress.repository.js';

/** Close obsolete work locally; never enqueue replacements or discard completed outputs. */
export async function recoverStaleAiJobs(database: Kysely<DatabaseSchema>, limit = 100): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit must be positive');
  return database.transaction().execute(async tx => {
    const jobs = await sql<{ id: bigint; job_type: AiJobType }>`
      select j.id, j.job_type from ai_jobs j
      where j.status in ('queued','running','paused','ready') and not ${currentExecutionPipeline()}
        and not exists (select 1 from ai_job_batches b where b.job_id=j.id and b.lease_until>clock_timestamp())
        and not exists (select 1 from ai_publication_units u join ai_job_batches b on b.id=u.batch_id
          where b.job_id=j.id and u.lease_until>clock_timestamp())
      order by j.id for update of j skip locked limit ${Math.min(limit, 100)}
    `.execute(tx);
    let recovered = 0;
    for (const job of jobs.rows) {
      // Claimers lock job then batch. Heartbeats only lock batches: lock and recheck those too.
      const batches = await tx.selectFrom('ai_job_batches').select([
        'id', sql<boolean>`coalesce(lease_until>clock_timestamp(), false)`.as('live'),
      ]).where('job_id', '=', job.id).orderBy('id').forUpdate().skipLocked().execute();
      const batchCount = await tx.selectFrom('ai_job_batches').select(sql<number>`count(*)::int`.as('count'))
        .where('job_id', '=', job.id).executeTakeFirstOrThrow();
      if (batches.length !== batchCount.count || batches.some(batch => batch.live)) continue;
      const units = await tx.selectFrom('ai_publication_units as u').innerJoin('ai_job_batches as b', 'b.id', 'u.batch_id')
        .select(['u.id', sql<boolean>`coalesce(u.lease_until>clock_timestamp(), false)`.as('live')])
        .where('b.job_id', '=', job.id).orderBy('u.id').forUpdate('u').skipLocked().execute();
      const unitCount = await tx.selectFrom('ai_publication_units as u').innerJoin('ai_job_batches as b', 'b.id', 'u.batch_id')
        .select(sql<number>`count(*)::int`.as('count')).where('b.job_id', '=', job.id).executeTakeFirstOrThrow();
      if (units.length !== unitCount.count || units.some(unit => unit.live)) continue;

      await sql`
        update ai_job_batches set status='failed', finished_at=now(),
          claimed_by=null, claim_token=null, lease_until=null,
          unknown_requests=case when step='request' then greatest(unknown_requests,request_budget_used-confirmed_requests)
            else unknown_requests end,
          error_source=case when step='request' and (unknown_requests>0 or request_budget_used>confirmed_requests+unknown_requests)
            then 'request_outcome_unknown' else coalesce(error_source,'stale_pipeline') end,
          error=coalesce(error,${STALE_PIPELINE_REASON})
        where job_id=${job.id} and status in ('queued','running')
      `.execute(tx);
      await sql`
        update ai_publication_units u set status='failed', error=coalesce(u.error,${STALE_PIPELINE_REASON}),
          claimed_by=null, claim_token=null, lease_until=null, completed_at=now()
        from ai_job_batches b where b.id=u.batch_id and b.job_id=${job.id} and u.status in ('queued','running','blocked')
      `.execute(tx);
      const failedMembers = await sql<{ count: number }>`
        with failed as (update ai_job_input_members m set status='failed',
          reason_code=case when ${hasUncertainMemberRequest()} then 'request_outcome_unknown' else coalesce(m.reason_code,'stale_pipeline') end,
          output=coalesce(m.output,jsonb_build_object('outcome','failed','reasonCode',
            case when ${hasUncertainMemberRequest()} then 'request_outcome_unknown' else coalesce(m.reason_code,'stale_pipeline') end))
        where m.job_id=${job.id} and m.status in ('queued','processing') returning 1)
        select count(*)::int as count from failed
      `.execute(tx);
      await sql`
        update ai_job_inputs i set status='failed',
          reason_code=case when exists (select 1 from ai_job_input_members m
            where m.job_id=i.job_id and m.input_id=i.input_id and m.reason_code='request_outcome_unknown')
            then 'request_outcome_unknown' else coalesce(i.reason_code,'stale_pipeline') end,
          error=coalesce(i.error,${STALE_PIPELINE_REASON})
        where i.job_id=${job.id} and i.status in ('queued','running')
      `.execute(tx);
      if (!isAttributeJobType(job.job_type)) {
        await sql`
          insert into ai_standardization_results
            (job_id,product_id,input_id,content_version,fingerprint,status,reason_code,reason,decision,current_assignment_preserved)
          select m.job_id,m.product_id,m.input_id,m.content_version,m.fingerprint,'unclassified',m.reason_code,
            case when m.reason_code='request_outcome_unknown'
              then '模型请求结果未知；任务流程已过期，未自动重发' else ${STALE_PIPELINE_REASON} end,
            jsonb_build_object('id',m.input_id::text,'status','unclassified','ruleIds','[]'::jsonb,'evidence','[]'::jsonb,
              'reasonCode',m.reason_code,'reason',case when m.reason_code='request_outcome_unknown'
                then '模型请求结果未知；任务流程已过期，未自动重发' else ${STALE_PIPELINE_REASON} end),true
          from ai_job_input_members m where m.job_id=${job.id} and m.status='failed'
          on conflict (job_id,product_id) do nothing
        `.execute(tx);
      }
      await tx.updateTable('ai_standardization_executions').set({ status: 'completed', completed_at: sql`now()` })
        .where('job_id', '=', job.id).where('status', 'in', ['registered', 'processing']).execute();
      await sql`
        update ai_jobs j set status='failed',phase='completed',finished_at=now(),
          error=${'stale_pipeline: ' + STALE_PIPELINE_REASON} || case when j.error is null then '' else E'\n' || j.error end,
          failed_batches=(select count(*) from ai_job_batches b where b.job_id=j.id and b.status='failed'),
          processed=greatest(j.processed,(select count(*) from ai_job_input_members m where m.job_id=j.id and m.status not in ('queued','processing'))),
          classified=greatest(j.classified,(select count(*) from ai_job_input_members m where m.job_id=j.id and m.status='classified')),
          unclassified=greatest(j.unclassified,(select count(*) from ai_job_input_members m where m.job_id=j.id and m.status in ('unclassified','failed')))
        where j.id=${job.id}
      `.execute(tx);
      await incrementJobProgress(tx, { jobId: job.id, failed: failedMembers.rows[0]!.count });
      await sql`
        update ai_job_progress p set queued=0,running=0,
          processed=greatest(p.processed,(select count(*) from ai_job_input_members m where m.job_id=p.job_id and m.status not in ('queued','processing'))),
          succeeded=greatest(p.succeeded,(select count(*) from ai_job_input_members m where m.job_id=p.job_id and m.status='classified')),
          failed=greatest(p.failed,(select count(*) from ai_job_input_members m where m.job_id=p.job_id and m.status='failed'))
        where p.job_id=${job.id}
      `.execute(tx);
      recovered++;
    }
    return recovered;
  });
}
