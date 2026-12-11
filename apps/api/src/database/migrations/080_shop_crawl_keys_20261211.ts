import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table shops add column crawl_key_ciphertext text`.execute(database);
  await sql`alter table shop_submissions add column crawl_key_ciphertext text`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table shop_submissions drop column crawl_key_ciphertext`.execute(database);
  await sql`alter table shops drop column crawl_key_ciphertext`.execute(database);
}
