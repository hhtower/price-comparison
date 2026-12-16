import { sql, type Kysely } from 'kysely';

async function deletionSources(database: Kysely<unknown>, allowBlocked: boolean): Promise<void> {
  await sql`alter table products drop constraint products_deletion_source_check`.execute(database);
  await sql`alter table products add constraint products_deletion_source_check check (deletion_source in
    ('manual', 'linked', 'crawler_missing', 'legacy' ${allowBlocked ? sql`, 'order_blocked'` : sql``}))`.execute(database);
}

export async function up(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`create function catalog_order_blocked(product products) returns boolean
    language sql immutable parallel safe set search_path to pg_catalog as $function$
    select case when body like any(array['%勿%', '%不%要%', '%禁%止%', '%别%', '%暂%', '%不%发货%']) then
      regexp_replace(regexp_replace(body, '<(br|/?(p|div|li|h[1-6]))([[:space:]][^>]*)?/?>', '。', 'gi'),
        '<[^>]+>|&nbsp;|&#160;|[[:blank:]　\u00a0\u200b]', '', 'gi')
      ~ ('(^|[。！？!?；;【（：:\n\r]|(展示|占位|测试|引流|非卖品|已下架|已售罄|缺货)(商品|链接)?[，,]?)' ||
         '(本|此|该)?(商品|产品|链接|款|规格)?(暂时|暂|千万|大家)?' ||
         '(请?(不要|切勿|勿|禁止|别|暂停|暂不)(下单|下單|购买|拍下?|付款)|(下单|拍下)不发货)' ||
         '(本商品|此商品|此链接)?(了|哦|哈)?($|[，,。.!！?？；;】）：:\n\r]|不发货|不要下单|请勿下单)')
      else false end
    from (select concat_ws('。', product.name, product.source_name, product.spec,
      coalesce(nullif(product.source_description, ''), product.source_data->>'evidence', product.source_data->>'description'),
      product.source_data->>'content') as body) source
  $function$`.execute(database);
  await sql`lock table products in share row exclusive mode`.execute(database);
  const batchSize = 500;
  type Batch = { last_id: string | null; blocked: string[] | null };
  const blockedIds: string[] = [];
  let lastId: string | null = null;
  for (;;) {
    const { rows } = await sql<Batch>`
      select max(id)::text as last_id, array_agg(id::text) filter (where catalog_order_blocked(product)) as blocked
      from (select p.id, p as product from products p
        ${lastId === null ? sql`` : sql`where p.id > ${lastId}::bigint`}
        order by p.id limit ${batchSize}) batch`.execute(database);
    const batch: Batch = rows[0]!;
    if (batch.last_id === null) break;
    lastId = batch.last_id;
    if (batch.blocked) blockedIds.push(...batch.blocked);
  }
  await deletionSources(database, true);
  await sql`alter table products add column excluded_content_version bigint`.execute(database);
  await sql`create function exclude_order_blocked() returns trigger language plpgsql set search_path from current as $function$
    begin
      if new.deleted_at is null and catalog_order_blocked(new) then
        new.deleted_at := now();
        new.deletion_source := 'order_blocked';
        update standardization_outbox set status = 'cancelled', claimed_by = null, claim_token = null,
          lease_until = null, last_error = 'product deleted' where product_id = new.id and status in ('queued', 'running');
      end if;
      return new;
    end $function$`.execute(database);
  await sql`create trigger exclude_order_blocked before insert or update of name, source_name, spec, source_description, source_data, deleted_at, excluded_content_version
    on products for each row execute function exclude_order_blocked()`.execute(database);
  for (let start = 0; start < blockedIds.length; start += batchSize) {
    await sql`update products set updated_at = now(), excluded_content_version = content_version
      where id = any(${blockedIds.slice(start, start + batchSize)}::bigint[])`.execute(database);
  }
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(down);
  await sql`drop trigger exclude_order_blocked on products`.execute(database);
  await sql`drop function exclude_order_blocked()`.execute(database);
  await sql`update products set deleted_at = null, deletion_source = null, updated_at = now()
    where deletion_source = 'order_blocked' and catalog_order_blocked(products)`.execute(database);
  await sql`update products set deletion_source = 'crawler_missing' where deletion_source = 'order_blocked'`.execute(database);
  await deletionSources(database, false);
  await sql`drop function catalog_order_blocked(products)`.execute(database);
  await sql`alter table products drop column excluded_content_version`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}
