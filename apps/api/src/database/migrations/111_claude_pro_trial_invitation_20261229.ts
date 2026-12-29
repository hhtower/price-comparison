import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  const inserted = await sql`insert into standard_products (name, platform, sort_order, standard_key, canonical_platform,
    canonical_family, canonical_product, canonical_tier, aliases, catalog_definition, verification_state)
    select 'Claude Pro 试用邀请链接', platform, sort_order, 'v3:83c777867c794565542cac72bb6b85f807e83f4a1f7d52ddd33a3fccf5fbf11f',
      'anthropic', 'anthropic', 'claude_pro_trial_invitation', 'standard',
      array['Claude Pro Guest Pass', 'Guest Pass', 'Claude Pro 7天邀请链接', '7 天邀请链接', '试用邀请码'],
      '交付买家自行领取 Claude Pro 试用权益的邀请链接或邀请码（Guest Pass）。试用天数、可邀请人数、链接有效期、账户资格和绑卡要求以报价为准，不保证激活成功。不含已开通的试用成品号、代充、团队席位或教程。', 'verified'
    from standard_products where canonical_family = 'anthropic' and canonical_product = 'claude' and canonical_tier = 'pro'
      and verification_state = 'verified' and not hidden and merged_into_id is null
      and not exists (select 1 from standard_products where name = 'Claude Pro 试用邀请链接'
        or (canonical_family = 'anthropic' and canonical_product = 'claude_pro_trial_invitation' and canonical_tier = 'standard'))
    order by id limit 1 on conflict (standard_key) where standard_key is not null do nothing returning id`.execute(database);
  if (!inserted.rows.length) return;
  await sql`update standardization_catalog_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}
