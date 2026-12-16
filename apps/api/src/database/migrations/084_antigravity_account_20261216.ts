import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  const inserted = await sql`insert into standard_products (name, platform, sort_order, standard_key, canonical_platform,
    canonical_family, canonical_product, canonical_tier, aliases, catalog_definition, verification_state)
    select '反重力账号', 'google', sort_order, 'v3:851f945d3e2aae713b5ada86094ed7adc32a2f49f5ab7e797f99477b46174aaa',
      'google', 'google', 'antigravity_account', 'standard', array['Antigravity 账号', 'Anti Gravity 账号', '反重力资格普号', '反重力成品号'],
      '交付独立的反重力账号或具备反重力登录资格的成品号。不含普通邮箱、Gemini 会员、扫码代验、激活服务和教程。', 'verified'
    from standard_products where canonical_family = 'google' and canonical_product in ('antigravity_activation_service', 'gemini', 'email')
      and verification_state = 'verified' and not hidden and merged_into_id is null
      and not exists (select 1 from standard_products where canonical_family = 'google'
        and canonical_product = 'antigravity_account' and canonical_tier = 'standard')
    order by (canonical_product = 'antigravity_activation_service') desc, id limit 1
    on conflict (standard_key) where standard_key is not null do nothing returning id`.execute(database);
  if (!inserted.rows.length) return;
  await sql`update standardization_catalog_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}
