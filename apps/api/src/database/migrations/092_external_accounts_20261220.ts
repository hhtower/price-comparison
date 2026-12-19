import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table user_accounts
    add column external_id text unique,
    alter column email drop not null,
    alter column password_hash drop not null,
    alter column email_verified_at drop not null,
    add constraint account_identity check (
      (email is not null and password_hash is not null and email_verified_at is not null) or
      (external_id is not null and email is null and password_hash is null and email_verified_at is null)
    )`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`do $$ begin
    if exists (select 1 from user_accounts where external_id is not null) then
      raise exception 'Cannot remove linked external accounts';
    end if;
  end $$;
  alter table user_accounts drop constraint account_identity, drop column external_id,
    alter column email set not null, alter column password_hash set not null,
    alter column email_verified_at set not null`.execute(database);
}
