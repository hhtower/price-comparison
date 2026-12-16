import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table shops, products, standard_products, standard_product_members in share row exclusive mode`.execute(database);
  await sql`update products p set membership_features = null
    from standard_product_members m join standard_products sp on sp.id = m.standard_product_id
    where p.id = m.product_id and sp.canonical_family = 'anthropic' and sp.canonical_product = 'claude'
      and sp.canonical_tier = 'team' and p.membership_features is not null
      and (coalesce(p.membership_features #>> '{decision,kind}', '') not in
        ('team_owner', 'team_seat', 'team_rotating', 'team_non_rotating')
        or (p.membership_features #>> '{decision,kind}' in ('team_owner', 'team_seat')
          and p.membership_features->>'teamSubscriptionPolicyVersion' is distinct from 'team-subscription-protection-20261207-v1'))`.execute(database);
  await sql`insert into catalog_projection_changes (standard_product_id)
    select id from standard_products where canonical_family = 'anthropic' and canonical_product = 'claude'
      and canonical_tier = 'team'`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}

export async function down(): Promise<void> {
}
