import { sql, type Kysely } from 'kysely';

async function changeFacetCounts<DB>(database: Kysely<DB>, includeEmpty: boolean): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(tx => changeFacetCounts(tx, includeEmpty));
  await sql`lock table catalog_product_facts in share row exclusive mode`.execute(database);
  const all = 'group by facet_tags having sum(amount) <> 0';
  const nonempty = `where facet_tags <> '[]' ${all}`;
  for (const event of ['insert', 'update', 'delete']) {
    const result = await sql<{ definition: string }>`select pg_get_functiondef(
      ${`catalog_read_facet_counts_${event}()`}::regprocedure) as definition`.execute(database);
    const before = result.rows[0]!.definition;
    const after = includeEmpty ? before.replace(nonempty, all) : before.replace(all, nonempty);
    if (before === after) throw new Error('Unexpected catalog facet counts function');
    await sql.raw(after).execute(database);
  }
  if (includeEmpty) {
    await sql`insert into catalog_read_facet_counts (facet_tags, product_count)
      select facet_tags, count(*) from catalog_product_facts where facet_tags = '[]' group by facet_tags`.execute(database);
  } else {
    await sql`delete from catalog_read_facet_counts where facet_tags = '[]'`.execute(database);
  }
}

export const up = <DB>(database: Kysely<DB>) => changeFacetCounts(database, false);
export const down = <DB>(database: Kysely<DB>) => changeFacetCounts(database, true);
