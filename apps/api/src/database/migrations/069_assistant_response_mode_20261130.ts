import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table assistant_turns add column response_mode text not null default 'assistant'
    constraint assistant_turns_response_mode_check check (response_mode in ('assistant', 'chat'))`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table assistant_turns drop column response_mode`.execute(database);
}
