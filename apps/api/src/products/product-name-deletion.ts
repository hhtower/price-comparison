import { sql, type Kysely } from 'kysely';
import type { DatabaseSchema, ProductDeletionSource } from '../database/types.js';
import { DomainConflictError } from '../common/errors.js';

/** Normalize the RAW products.name only: never catalog names, normalized_key or LLM identity.
 * Width, case and whitespace are formatting differences; no semantic/fuzzy match. */
export const normalizedProductName = (column: string) => sql<string>`lower(btrim(regexp_replace(normalize(${sql.ref(column)}, NFKC), '[[:space:]]+', ' ', 'g')))`;

/** Linked rows are consequences, not deletion rules; crawler tombstones only retire one listing. */
const blockingDeletion = sql<boolean>`deleted.deleted_at is not null
    and (deleted.deletion_source is null or deleted.deletion_source in ('manual', 'legacy'))`;

export const hasBlockingProductNameDeletion = (productAlias: string, scoped = false) => sql<boolean>`exists (
  select 1 from products deleted where ${blockingDeletion}
    and deleted.id <> ${sql.ref(`${productAlias}.id`)}
    and ${normalizedProductName('deleted.name')} <> ''
    and ${normalizedProductName('deleted.name')} = ${normalizedProductName(`${productAlias}.name`)}
  ${scoped ? sql`offset 0` : sql``})`;

/** Acquire before product row locks, in the same order across imports and deletions. */
export async function lockProductNameWrites(db: Kysely<DatabaseSchema>, names: readonly string[], shared = false): Promise<void> {
  if (!names.length) return;
  const lock = shared ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  await sql`select ${lock}(hashtextextended('product-name:' || name, 0))
    from (select distinct ${normalizedProductName('raw_name')} as name
      from unnest(${[...new Set(names)]}::text[]) as names(raw_name) order by name) names`.execute(db);
}

export async function lockProductRowNames(db: Kysely<DatabaseSchema>, ids: readonly bigint[], extraNames: readonly string[] = [], shared = false): Promise<string[]> {
  const before = ids.length ? await db.selectFrom('products').select(['id', 'name']).where('id', 'in', ids).execute() : [];
  await lockProductNameWrites(db, [...extraNames, ...before.map(row => row.name)], shared);
  const after = ids.length ? await db.selectFrom('products').select(['id', 'name']).where('id', 'in', ids).execute() : [];
  const previous = new Map(before.map(row => [row.id, row.name]));
  if (after.some(row => previous.get(row.id) !== row.name)) {
    throw new DomainConflictError('PRODUCT_NAME_CHANGED', '商品名称刚刚发生变化，请重试');
  }
  return after.map(row => row.name);
}

/** Caller owns the transaction and name locks (maintenance may lock the whole table). */
export async function propagateDeletedProductNames(db: Kysely<DatabaseSchema>, names?: readonly string[], shopId?: bigint): Promise<bigint[]> {
  if (names?.length === 0) return [];
  const targets = names && sql`(select ${normalizedProductName('raw_name')} from unnest(${[...names]}::text[]) names(raw_name))`;
  if (targets) {
    const blocked = await sql`select 1 from ${targets} as target(name) where exists (
      select 1 from products deleted where ${blockingDeletion}
        and ${normalizedProductName('deleted.name')} = target.name offset 0) limit 1`.execute(db);
    if (!blocked.rows.length) return [];
  }
  const rows = await db.updateTable('products as p')
    .set({ deleted_at: sql`now()`, deletion_source: 'linked', updated_at: sql`now()` })
    .where('p.deleted_at', 'is', null).where(normalizedProductName('p.name'), '!=', '')
    .where(hasBlockingProductNameDeletion('p', names !== undefined))
    .$if(shopId !== undefined, query => query.where('p.shop_id', '=', shopId!))
    .$if(targets !== undefined, q => q.where(sql<boolean>`${normalizedProductName('p.name')} in ${targets}`))
    .returning('p.id').execute();
  return rows.map(row => row.id);
}

export async function softDeleteProductNames(
  db: Kysely<DatabaseSchema>,
  ids: readonly bigint[],
  source: ProductDeletionSource = 'manual',
): Promise<bigint[]> {
  if (!ids.length) return [];
  const local = source === 'crawler_missing' || source === 'order_blocked' || source === 'report';
  const names = await lockProductRowNames(db, ids, [], local);
  const rows = await db.updateTable('products as p')
    .set({
      deleted_at: sql`now()`,
      deletion_source: sql`case when p.id = any(${ids.map(String)}::bigint[]) then ${source} else 'linked' end`,
      updated_at: sql`now()`,
    })
    .where('p.deleted_at', 'is', null)
    .where(eb => local ? eb('p.id', 'in', ids) : eb.or([eb('p.id', 'in', ids), sql<boolean>`${normalizedProductName('p.name')} <> '' and ${normalizedProductName('p.name')} = any(array(
      select ${normalizedProductName('raw_name')} from unnest(${names}::text[]) names(raw_name)))`]))
    .returning('p.id').execute();
  return rows.map(row => row.id);
}

export async function restoreCrawlerProducts(db: Kysely<DatabaseSchema>, ids: readonly bigint[]): Promise<bigint[]> {
  if (!ids.length) return [];
  const rows = await db.updateTable('products')
    .set({ deleted_at: null, deletion_source: null, updated_at: sql`now()` })
    .where('id', 'in', ids)
    .where('deleted_at', 'is not', null)
    .where('deletion_source', 'in', ['crawler_missing', 'order_blocked'])
    .where(sql<boolean>`not ${hasBlockingProductNameDeletion('products')}`)
    .returning('id')
    .execute();
  return rows.map(row => row.id);
}
