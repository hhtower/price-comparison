import { sql, type Kysely } from 'kysely';

const refresh = 'perform refresh_catalog_read_offers(product_ids);';
const guarded = `if tg_op = 'INSERT' and cardinality(product_ids) > 0 then
          perform p.id from products p where p.id = any(product_ids) order by p.id for no key update;
          if not exists (select from standard_product_members m
            where m.product_id = any(product_ids) and m.publication_state = 'published') then return null; end if;
        end if;
        ${refresh}`;

async function migrate<DB>(database: Kysely<DB>, before: string, after: string): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(tx => migrate(tx, before, after));
  for (const name of ['catalog_read_offers_products_changed()', 'catalog_read_offers_catalog_product_facts_changed()']) {
    const result = await sql<{ definition: string }>`select pg_get_functiondef(${name}::regprocedure) as definition`.execute(database);
    const definition = result.rows[0]!.definition;
    if (!definition.includes(before) || definition.includes(guarded) !== (before === guarded)) throw new Error(`Unexpected projection definition for ${name}`);
    await sql.raw(definition.replace(before, after)).execute(database);
  }
}

export const up = <DB>(database: Kysely<DB>) => migrate(database, refresh, guarded);
export const down = <DB>(database: Kysely<DB>) => migrate(database, guarded, refresh);
