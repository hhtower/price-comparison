import { sql, type Kysely } from 'kysely';

const client = `when 'supported_client' then`;
const feature = `when 'supported_feature' then (value #>> '{}') collate "C" ~ '^[a-z0-9一-鿿][a-z0-9一-鿿 -]{0,39}$'
          ${client}`;
const valid = `catalog_valid_tag(name, value) and name <> 'supported_client'`;
const compatible = `${valid}
              and case when name = 'supported_feature' and catalog_valid_tag(name, value) then
                regexp_replace(lower(normalize(concat_ws(';', p.name, p.spec), NFKC)), '[[:space:]]+', '', 'g') !~
                  ('(不|无|未|非|禁止|概率|随机|可能|unsupported|without|notsupport)[^;，,。]{0,8}' || replace(value #>> '{}', ' ', '')
                  || '|' || replace(value #>> '{}', ' ', '') || '[^;，,。]{0,5}(不|未|禁用|失效|概率|随机|可能|unsupported)')
                else true end`;

async function migrate<DB>(database: Kysely<DB>, reverse: boolean): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(transaction => migrate(transaction, reverse));
  await sql`lock table products, product_tags, catalog_product_facts in share row exclusive mode`.execute(database);
  for (const [name, original, updated] of [
    ['catalog_valid_tag(text,jsonb)', client, feature],
    ['refresh_catalog_product_facts(bigint[])', valid, compatible],
  ] as const) {
    const result = await sql<{ definition: string }>`select pg_get_functiondef(${name}::regprocedure) as definition`.execute(database);
    const definition = result.rows[0]!.definition;
    const [before, after] = reverse ? [updated, original] : [original, updated];
    if (!definition.includes(before)) throw new Error(`Unexpected definition for ${name}`);
    await sql.raw(definition.replace(before, () => after)).execute(database);
  }
  await sql`select refresh_catalog_product_facts(array(select distinct product_id from product_tags
    where name = 'supported_feature' order by product_id))`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}

export const up = <DB>(database: Kysely<DB>) => migrate(database, false);
export const down = <DB>(database: Kysely<DB>) => migrate(database, true);
