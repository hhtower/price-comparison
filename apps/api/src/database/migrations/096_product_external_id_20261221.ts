import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`create index products_external_id_trgm on products using gin (external_id public.gin_trgm_ops)`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`drop index products_external_id_trgm`.execute(database);
}
