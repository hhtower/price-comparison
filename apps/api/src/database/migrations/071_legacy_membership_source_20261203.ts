import { sql, type Kysely } from 'kysely';

function legacySourceTriggers<DB>(database: Kysely<DB>, schema: string) {
  return sql<{ table_name: string; trigger_name: string }>`
    select c.relname as table_name, t.tgname as trigger_name
    from pg_trigger t join pg_class c on c.oid=t.tgrelid
    join pg_namespace n on n.oid=c.relnamespace
    join pg_proc p on p.oid=t.tgfoid join pg_namespace pn on pn.oid=p.pronamespace
    where n.nspname=${schema} and pn.nspname=n.nspname and not t.tgisinternal and p.pronargs=0
      and ((c.relname='shops' and p.proname='invalidate_membership_shop_source')
        or (c.relname='products' and p.proname='invalidate_membership_classification'))
    order by c.relname,t.tgname
  `.execute(database);
}

/** Run before historical migrations: empty schemas have no legacy bindings to repair. */
export async function prepareLegacyMembershipSource<DB>(database: Kysely<DB>, schema: string): Promise<void> {
  if (!schema?.trim()) throw new Error('Legacy membership repair requires an explicit target schema');
  if ((await legacySourceTriggers(database, schema)).rows.length) await up(database, schema);
}

export async function up<DB>(database: Kysely<DB>, expectedSchema?: string): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(tx => up(tx, expectedSchema));
  const actualSchema = (await sql<{ schema: string | null }>`select current_schema() as schema`.execute(database)).rows[0]!.schema;
  const schema = expectedSchema ?? (process.env.PG_SCHEMA?.trim() || actualSchema);
  if (!schema || schema !== actualSchema) throw new Error('Legacy membership repair target schema does not match current_schema');
  await sql`lock table ${sql.id(schema, 'shops')}, ${sql.id(schema, 'products')}
    in share row exclusive mode`.execute(database);

  // Early 034 installations used different names; recheck bindings after locking their sources.
  const legacy = await legacySourceTriggers(database, schema);
  for (const row of legacy.rows) {
    await sql`drop trigger ${sql.id(row.trigger_name)} on ${sql.id(schema, row.table_name)}`.execute(database);
  }
  // RESTRICT is intentional: unrelated dependencies must roll back the repair.
  await sql`drop function if exists ${sql.id(schema, 'invalidate_membership_shop_source')}()`.execute(database);
  await sql`drop function if exists ${sql.id(schema, 'invalidate_membership_classification')}()`.execute(database);

  await sql`create or replace function ${sql.id(schema, 'invalidate_membership_features')}()
    returns trigger language plpgsql as $function$
    begin
      update ${sql.id(schema, 'products')} set membership_features = null,
        standardization_revision = standardization_revision + 1
        where id = new.id and membership_features is not null;
      return new;
    end
  $function$`.execute(database);
  await sql`drop trigger if exists invalidate_membership_features on ${sql.id(schema, 'products')}`.execute(database);
  await sql`create trigger invalidate_membership_features after update on ${sql.id(schema, 'products')}
    for each row when (old.content_version is distinct from new.content_version
      or old.content_fingerprint is distinct from new.content_fingerprint or old.shop_id is distinct from new.shop_id)
    execute function ${sql.id(schema, 'invalidate_membership_features')}()`.execute(database);

  await sql`create or replace function ${sql.id(schema, 'invalidate_membership_shop_features')}()
    returns trigger language plpgsql as $function$
    begin
      update ${sql.id(schema, 'products')} set membership_features = null,
        standardization_revision = standardization_revision + 1
        where shop_id = new.id and membership_features is not null;
      return new;
    end
  $function$`.execute(database);
  await sql`drop trigger if exists invalidate_membership_shop_features on ${sql.id(schema, 'shops')}`.execute(database);
  await sql`create trigger invalidate_membership_shop_features after update of url, protocol, platform on ${sql.id(schema, 'shops')}
    for each row when (old.url is distinct from new.url or old.protocol is distinct from new.protocol
      or old.platform is distinct from new.platform)
    execute function ${sql.id(schema, 'invalidate_membership_shop_features')}()`.execute(database);
}

export async function down(): Promise<void> {
  // Restoring legacy invalidation would withdraw published identities on the next source change.
}
