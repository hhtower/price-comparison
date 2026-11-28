import { sql, type Kysely } from 'kysely';

export async function up(database: Kysely<unknown>): Promise<void> {
  await sql`create index product_change_events_source_reuse on product_change_events
    (product_id, content_version, fingerprint, id desc)
    where payload ? 'sourceChangeReuse'`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  await sql`drop index product_change_events_source_reuse`.execute(database);
}
