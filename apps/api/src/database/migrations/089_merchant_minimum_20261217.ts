import { sql, type Kysely } from 'kysely';

const minimum = `case when jsonb_typeof(p.source_data->'merchantMinimum') = 'number' then p.source_data->'merchantMinimum' end`;

async function migrate<DB>(database: Kysely<DB>, reverse: boolean): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(transaction => migrate(transaction, reverse));
  await sql`lock table products, offers, catalog_read_offers in share row exclusive mode`.execute(database);
  if (!reverse) await sql`alter table catalog_read_offers add column merchant_minimum jsonb`.execute(database);
  for (const [name, changes] of [
    ['catalog_read_offers_products_changed()', [
      ['normalized_key, deleted_at from', `normalized_key, deleted_at, source_data->'merchantMinimum' from`],
    ]],
    ['refresh_catalog_read_offers(bigint[])', [
      ['p.spec as product_spec,', `p.spec as product_spec, ${minimum} as merchant_minimum,`],
      ['product_url, product_spec, search_text', 'product_url, product_spec, merchant_minimum, search_text'],
      ['product_spec = excluded.product_spec,', 'product_spec = excluded.product_spec, merchant_minimum = excluded.merchant_minimum,'],
      ['stored.product_spec,', 'stored.product_spec, stored.merchant_minimum,'],
      ['excluded.product_spec, excluded.search_text', 'excluded.product_spec, excluded.merchant_minimum, excluded.search_text'],
    ]],
  ] as const) {
    const result = await sql<{ definition: string }>`select pg_get_functiondef(${name}::regprocedure) as definition`.execute(database);
    let definition = result.rows[0]!.definition;
    for (const [original, updated] of changes) {
      const [before, after] = reverse ? [updated, original] : [original, updated];
      if (!definition.includes(before)) throw new Error(`Unexpected projection definition for ${name}: ${before}`);
      definition = definition.replaceAll(before, after);
    }
    await sql.raw(definition).execute(database);
  }
  if (reverse) await sql`alter table catalog_read_offers drop column merchant_minimum`.execute(database);
  else await sql`update catalog_read_offers r set merchant_minimum = ${sql.raw(minimum)} from products p
    where r.product_id = p.id and jsonb_typeof(p.source_data->'merchantMinimum') = 'number'`.execute(database);
}

export const up = <DB>(database: Kysely<DB>) => migrate(database, false);
export const down = <DB>(database: Kysely<DB>) => migrate(database, true);
