import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`create table crawler_redirect_origins (
    platform_host text primary key,
    target_origin text not null,
    updated_at timestamptz not null default now()
  )`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`drop table crawler_redirect_origins`.execute(database);
}
