import { sql, type Kysely } from 'kysely';

async function install<DB>(database: Kysely<DB>, scoped: boolean): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(tx => install(tx, scoped));
  for (const [operation, rows] of [['insert', 'new_rows'], ['delete', 'old_rows']] as const) {
    await sql`create or replace function ${sql.id(`catalog_summary_changes_${operation}`)}() returns trigger
      language plpgsql set search_path from current as $$
      begin
        insert into catalog_projection_changes (standard_product_id${scoped ? sql`, affected_shop_id` : sql``})
          select distinct standard_product_id${scoped ? sql`, shop_id` : sql``} from ${sql.table(rows)};
        return null;
      end $$`.execute(database);
  }
  const functions = ['catalog_membership_shop_changed', 'catalog_membership_job_changed', 'catalog_membership_changes_products_update'];
  for (const table of ['catalog_membership_kinds', 'ai_job_input_members']) {
    for (const operation of ['insert', 'update', 'delete']) functions.push(`catalog_membership_changes_${table}_${operation}`);
  }
  for (const name of functions) {
    const { rows } = await sql<{ definition: string }>`select pg_get_functiondef(${name + '()'}::regprocedure) as definition`.execute(database);
    const alias = name === 'catalog_membership_shop_changed' ? '' : 'r.';
    const projection = (local: boolean) => `select distinct ${alias}standard_product_id${local ? `, ${alias}shop_id` : ''} from catalog_read_offer_prices`;
    const columns = (local: boolean) => `insert into catalog_projection_changes (standard_product_id${local ? ', affected_shop_id' : ''})`;
    const before = rows[0]!.definition;
    if (!before.includes(columns(!scoped)) || !before.includes(projection(!scoped))) throw new Error(`Unexpected trigger: ${name}`);
    await sql.raw(before.replace(columns(!scoped), columns(scoped)).replace(projection(!scoped), projection(scoped))).execute(database);
  }
}

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await install(database, true);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await install(database, false);
}
