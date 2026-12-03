import { sql, type Kysely } from 'kysely';

const tables = ['offers', 'catalog_read_offers', 'catalog_read_offer_prices'];
const functions = ['refresh_catalog_read_offers(bigint[])', 'catalog_read_offers_offers_changed()'];

async function updateFunctions(database: Kysely<unknown>, reverse = false): Promise<void> {
  for (const signature of functions) {
    const source = await sql<{ definition: string }>`select pg_get_functiondef(${signature}::regprocedure) as definition`.execute(database);
    const before = source.rows[0]!.definition;
    // Mirror inventory in projection columns, assignments and change comparisons.
    const pattern = /\b(?:(?:latest|stored|excluded)\.)?stock_quantity(?: = excluded\.stock_quantity)?\b/g;
    const after = reverse
      ? before.replace(/\b((?:(?:latest|stored|excluded)\.)?stock_quantity(?: = excluded\.stock_quantity)?), (?:(?:latest|stored|excluded)\.)?sold_count(?: = excluded\.sold_count)?\b/g, '$1')
      : before.replace(pattern, match => `${match}, ${match.replaceAll('stock_quantity', 'sold_count')}`);
    if (after === before) throw new Error(`Unexpected sales projection function: ${signature}`);
    await sql.raw(after).execute(database);
  }
}

export async function up(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table products, offers, catalog_product_facts, standard_product_members
    in share row exclusive mode`.execute(database);
  for (const table of tables) {
    await sql`alter table ${sql.id(table)} add column sold_count bigint
      check (sold_count between 0 and 9007199254740991)`.execute(database);
  }
  await updateFunctions(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(down);
  await sql`lock table products, offers, catalog_product_facts, standard_product_members
    in share row exclusive mode`.execute(database);
  await updateFunctions(database, true);
  for (const table of tables) await sql`alter table ${sql.id(table)} drop column sold_count`.execute(database);
}
