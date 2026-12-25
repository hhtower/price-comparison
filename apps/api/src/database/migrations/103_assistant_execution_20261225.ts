import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table assistant_turns add column execution jsonb not null default '[]' check (jsonb_typeof(execution)='array'),
    add column received_at timestamptz check (received_at is null or status='succeeded')`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table assistant_turns drop column received_at, drop column execution`.execute(database);
}
