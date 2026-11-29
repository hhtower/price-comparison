import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table assistant_turns drop constraint assistant_turns_requests_started_check,
    add constraint assistant_turns_requests_started_check check (requests_started between 0 and 4)`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  // Retained multi-step turns must not be rewritten to make a downgrade appear safe.
  await sql`alter table assistant_turns drop constraint assistant_turns_requests_started_check,
    add constraint assistant_turns_requests_started_check check (requests_started between 0 and 2)`.execute(database);
}
