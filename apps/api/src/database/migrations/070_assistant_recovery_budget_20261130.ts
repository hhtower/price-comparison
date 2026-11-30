import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table assistant_turns drop constraint assistant_turns_requests_started_check,
    add constraint assistant_turns_requests_started_check check (requests_started between 0 and 6)`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  // A downgrade must fail rather than rewrite the recorded physical request count.
  await sql`alter table assistant_turns drop constraint assistant_turns_requests_started_check,
    add constraint assistant_turns_requests_started_check check (requests_started between 0 and 4)`.execute(database);
}
