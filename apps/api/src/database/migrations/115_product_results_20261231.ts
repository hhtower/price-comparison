import { sql, type Kysely } from 'kysely';

export async function up(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table ai_jobs,ai_job_batches,ai_job_input_members,ai_standardization_results,
    standardization_outbox in access exclusive mode nowait`.execute(database);
  await sql`insert into product_ai_evidence(product_id,job_id,input_id,identity_hash,content_version,fingerprint,
      standardization_revision,status,reason_code,source,outcome,uncertain,execution_status)
    select member.product_id,member.job_id,member.input_id,profile.identity_hash,member.content_version,
      member.fingerprint,member.standardization_revision,member.status,member.reason_code,
      case when profile.job_type in ('tag_extraction','membership_features','text_review') then
        jsonb_build_object('shopSource',member.payload->'shopSource','standardIdentity',member.payload->'standardIdentity',
          'warrantyEligible',member.payload->'warrantyEligible','shopText',jsonb_build_object('hash',member.payload#>'{shopText,hash}')) end,
      case when member.output is not null then jsonb_build_object('outcome',member.output->'outcome',
        'reasonCode',member.output->'reasonCode') end, false,'completed'
    from ai_job_input_members member join ai_job_report_rows link using(job_id)
      join ai_job_report_profiles profile using(identity_hash)
    where exists(select 1 from ai_standardization_results result where result.job_id=member.job_id
      and result.product_id=member.product_id) or (profile.job_type in ('tag_extraction','membership_features','text_review')
      and member.output is not null and member.status in ('classified','unclassified','failed'))`.execute(database);
  await sql`insert into product_identity_decisions(job_id,product_id,input_id,content_version,fingerprint,status,
      standard_product_id,tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at)
    select job_id,product_id,input_id,content_version,fingerprint,status,standard_product_id,tags,evidence,
      reason_code,reason,decision,current_assignment_preserved,published_at,created_at from ai_standardization_results`.execute(database);
  await sql`create or replace view product_identity_results as
    select job_id,product_id,batch_id,input_id,content_version,fingerprint,status,standard_product_id,
      tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at
    from product_identity_decisions`.execute(database);
  await sql`create or replace view product_ai_context as
    select result.product_id,result.job_id,result.input_id,result.content_version,result.fingerprint,result.standardization_revision,
      result.status,result.reason_code,result.source as payload,result.outcome as output,profile.job_type,profile.status as job_status,
      profile.prompt_version,profile.rule_version,profile.pipeline_versions,result.uncertain
    from product_ai_evidence result join ai_job_report_profiles profile using(identity_hash)`.execute(database);
  for (const operation of ['insert', 'update', 'delete']) {
    const name = sql.id(`catalog_membership_evidence_${operation}`);
    const changes = operation === 'update'
      ? sql`select product_id,identity_hash from old_rows union select product_id,identity_hash from new_rows`
      : sql`select product_id,identity_hash from ${sql.table(operation === 'insert' ? 'new_rows' : 'old_rows')}`;
    await sql`create function ${name}() returns trigger language plpgsql set search_path from current as $$
      begin
        insert into catalog_projection_changes(standard_product_id, affected_shop_id)
          select distinct price.standard_product_id, price.shop_id from (${changes}) changed
          join ai_job_report_profiles profile using(identity_hash)
          join catalog_read_offer_prices price using(product_id)
          where profile.job_type='membership_features';
        return null;
      end $$`.execute(database);
    await sql`create trigger ${name} after ${sql.raw(operation)} on product_ai_evidence
      referencing ${sql.raw(`${operation === 'insert' ? '' : 'old table as old_rows'} ${operation === 'delete' ? '' : 'new table as new_rows'}`)}
      for each statement execute function ${name}()`.execute(database);
  }
  await sql`create or replace function exclude_order_blocked() returns trigger language plpgsql set search_path from current as $$
    begin
      if new.deleted_at is null and catalog_order_blocked(new) then
        new.deleted_at := now();
        new.deletion_source := 'order_blocked';
      end if;
      return new;
    end $$`.execute(database);
  await sql`drop table standardization_outbox,ai_job_report_rows,ai_job_progress,ai_batch_identity_mappings,
    ai_tag_job_requests,ai_publication_units,ai_standardization_results,ai_standardization_executions,
    ai_job_input_members,ai_job_inputs,ai_job_batches,ai_jobs`.execute(database);
  await sql`drop function sync_ai_job_reports(),catalog_membership_job_changed(),
    catalog_membership_changes_ai_job_input_members_insert(),catalog_membership_changes_ai_job_input_members_update(),
    catalog_membership_changes_ai_job_input_members_delete()`.execute(database);
}

export async function down(): Promise<never> {
  throw new Error('Restore the pre-cutover database backup; volatile AI tasks are not recoverable');
}
