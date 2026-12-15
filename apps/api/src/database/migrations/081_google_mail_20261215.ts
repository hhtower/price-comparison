import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  const { rows } = await sql<{ id: bigint; product: string }>`select id, canonical_product as product
    from standard_products where canonical_family = 'google' and canonical_tier = 'standard'
      and canonical_product in ('email', 'gmail_code_service') and verification_state = 'verified'
      and merged_into_id is null and not hidden order by id for update`.execute(database);
  const targets = rows.filter(row => row.product === 'email');
  if (targets.length !== 1) return;
  const target = targets[0]!.id;
  const sources = rows.filter(row => row.product === 'gmail_code_service').map(row => row.id);
  await sql`update standard_product_members member set publication_state = 'provisional'
    from products product where member.standard_product_id = ${target} and member.product_id = product.id
      and member.assignment_source = 'ai' and member.publication_state = 'published' and not product.standardization_locked
      and (product.name ~* 'gmail[ ]*注册.*free.*AT号.*不是谷歌号|已注册[ ]*G[ ]*free.*codex|gmail[ ]*成品[ ]*plus|实卡plus[ ]*gmail账密|[0-9]+x[ ]*team[ ]*gmail[ ]*账密'
        or (product.name ~* 'gmail.*plus.*已接[码马🐎]' and product.source_description ~* 'gmail注册' and product.source_description ~* 'codex')
        or (product.name ~* '成品|账密|账号|账户|2fa' and product.source_description ~ '(不带|不提供|不含)邮箱使用权'))`.execute(database);
  await sql`update standard_products sp set name = 'Google邮箱',
      aliases = array(select distinct alias from (
        select unnest(aliases || array[name]) as alias from standard_products
        where id = ${target} or id = any(${sources}::bigint[])
        union all select unnest(array['Google 邮箱','Gmail','谷歌邮箱'])
      ) names where alias <> 'Google邮箱' order by alias),
      catalog_definition = 'Google邮箱（Gmail）账号或邮箱收件访问。企业、人机、需申诉、仅收码、个人分别比较。仅收码不代表交付账号控制权。不含手机号短信接码或使用该邮箱注册的 ChatGPT 等其他产品账号或订阅。'
    where sp.id = ${target}`.execute(database);
  if (sources.length) {
    await sql`update standard_product_members set standard_product_id = ${target}, assignment_source = 'human'
      where standard_product_id = any(${sources}::bigint[])`.execute(database);
    await sql`update standard_products set hidden = true, merged_into_id = ${target}
      where id = any(${sources}::bigint[])`.execute(database);
  }
  await sql`insert into catalog_projection_changes (standard_product_id)
    select unnest(${[target, ...sources]}::bigint[])`.execute(database);
  await sql`update standardization_catalog_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}
