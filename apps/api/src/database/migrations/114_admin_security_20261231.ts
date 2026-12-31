import { sql, type Kysely } from 'kysely';

export async function up(database: Kysely<unknown>): Promise<void> {
  await sql`alter table admin add column session_generation integer not null default 0,
    add column last_otp_step bigint not null default -1,
    add column used_recovery text[] not null default '{}'`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  await sql`alter table admin drop column session_generation, drop column last_otp_step, drop column used_recovery`.execute(database);
}
