import { sql, type Kysely } from 'kysely';

const original = `select distinct name, value from product_tags
            where product_id = p.id and catalog_valid_tag(name, value)`;
const projected = `${original} and name <> 'supported_client'
          union all
          select 'supported_client', to_jsonb(client) from catalog_supported_clients(p.id, p.name, p.spec) client`;

async function replaceProjection<DB>(database: Kysely<DB>, before: string, after: string) {
  const result = await sql<{ definition: string }>`select pg_get_functiondef(
    'refresh_catalog_product_facts(bigint[])'::regprocedure) as definition`.execute(database);
  const definition = result.rows[0]!.definition;
  if (!definition.includes(before)) throw new Error('Unexpected purchase tag projection');
  await sql.raw(definition.replace(before, after)).execute(database);
  await sql`select refresh_catalog_product_facts(array(select id from products order by id))`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table products, product_tags, catalog_product_facts in share row exclusive mode`.execute(database);
  await sql`create function catalog_supported_clients(sku bigint, title text, spec text)
    returns setof text language sql stable set search_path from current as $function$
    with evidence as (
      select regexp_replace(lower(normalize(concat_ws(';', title, spec), NFKC)), '[[:space:]]+', '', 'g') as claim
    ), reviewed as (
      select distinct value #>> '{}' as client from product_tags
      where product_id = sku and name = 'supported_client' and catalog_valid_tag(name, value)
    ), known(client, pattern) as (
      values ('codex', 'codex'), ('sub2api', 'sub2api'), ('cpa', 'cpa'), ('antigravity', '(反重力|anti-?gravity)')
    ), terms as (
      select * from known
      union all
      select client, regexp_replace(regexp_replace(client, '[[:space:]]+', '', 'g'), '([^[:alnum:]])', ${sql.lit(String.raw`\\\1`)}, 'g')
      from reviewed where client not in (select client from known)
    )
    select client from terms cross join evidence
    where (client in (select client from reviewed) or (
      claim ~ ('(支持|可用|可登|含|带|包)' || pattern || '(?![a-z0-9])|(?<![a-z0-9])' || pattern || '(可用|支持|可登|已开通|[0-9]+x独享)')
      and claim !~ '教程|教学|攻略|tutorial'))
      and claim !~ ('(不|无|未|非|禁止|概率|随机|可能|unsupported|without|notsupport)[^;，,。]{0,8}' || pattern || '|'
        || pattern || '[^;，,。]{0,5}(不|未|已封|被封|禁用|失效|概率|随机|可能|unsupported)|仅限网页|仅网页|只能用网页版')
    $function$`.execute(database);
  await replaceProjection(database, original, projected);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(down);
  await sql`lock table products, product_tags, catalog_product_facts in share row exclusive mode`.execute(database);
  await replaceProjection(database, projected, original);
  await sql`drop function catalog_supported_clients(bigint, text, text)`.execute(database);
}
