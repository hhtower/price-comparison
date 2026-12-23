import { sql, type Kysely } from 'kysely';

export async function up(database: Kysely<unknown>): Promise<void> {
  await sql`create table product_ai_evidence (
    product_id bigint not null references products(id) on delete cascade,
    job_id bigint not null, input_id bigint not null,
    identity_hash bytea not null references ai_job_report_profiles(identity_hash),
    content_version bigint not null, fingerprint text not null, standardization_revision bigint not null,
    status text not null, reason_code text, source jsonb, outcome jsonb,
    uncertain boolean not null, execution_status text,
    primary key(product_id, job_id)
  )`.execute(database);
  await sql`create index product_ai_evidence_origin on product_ai_evidence(job_id)`.execute(database);
  await sql`create table product_identity_decisions (
    like ai_standardization_results, request_error text,
    primary key(product_id,job_id),
    foreign key(product_id,job_id) references product_ai_evidence(product_id,job_id) on delete cascade,
    foreign key(standard_product_id) references standard_products(id) on delete set null
  )`.execute(database);
  await sql`create view product_identity_results as
    select job_id,product_id,batch_id,input_id,content_version,fingerprint,status,standard_product_id,
      tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at
    from ai_standardization_results
    union all
    select job_id,product_id,batch_id,input_id,content_version,fingerprint,status,standard_product_id,
      tags,evidence,reason_code,reason,decision,current_assignment_preserved,published_at,created_at
    from product_identity_decisions`.execute(database);
  await sql`create view product_ai_context as
    select m.product_id,m.job_id,m.input_id,m.content_version,m.fingerprint,m.standardization_revision,
      m.status,m.reason_code,m.payload,m.output,j.job_type,j.status job_status,j.prompt_version,j.rule_version,
      j.pipeline_versions,false uncertain
    from ai_job_input_members m join ai_jobs j on j.id=m.job_id
    union all
    select m.product_id,m.job_id,m.input_id,m.content_version,m.fingerprint,m.standardization_revision,
      m.status,m.reason_code,m.source,m.outcome,j.job_type,j.status,j.prompt_version,j.rule_version,
      j.pipeline_versions,m.uncertain
    from product_ai_evidence m join ai_job_report_profiles j using(identity_hash)`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  const retained = await sql`select 1 from product_ai_evidence limit 1`.execute(database);
  if (retained.rows.length) throw new Error('Cannot discard retained product decisions');
  await sql`drop view product_ai_context, product_identity_results`.execute(database);
  await sql`drop table product_identity_decisions, product_ai_evidence`.execute(database);
}
