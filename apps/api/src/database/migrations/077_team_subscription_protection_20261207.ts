import { sql, type Kysely } from 'kysely';
import { refreshMembershipProjection } from './snapshots/membership-projection.js';

// 迁移冻结本次准入契约，不能引用后续应用策略。
const kind = sql`case when p.membership_features->>'contentVersion' = p.content_version::text
  and p.membership_features->>'fingerprint' = p.content_fingerprint
  and p.membership_features->>'revision' = p.standardization_revision::text
  and p.membership_features->>'policyVersion' = 'ai-membership-20261110-v3'
  and p.membership_features->'decision' = jsonb_build_object(
    'kind', p.membership_features #>> '{decision,kind}', 'reason', 'llm_reviewed')
  and p.membership_features #>> '{decision,kind}' = any(array[
    'account', 'top_up', 'top_up_half_price', 'rental', 'short_term',
    'team_owner', 'team_seat', 'team_rotating', 'team_non_rotating']::text[])
  and (p.membership_features #>> '{decision,kind}' not in ('top_up', 'top_up_half_price')
    or p.membership_features->>'topUpPolicyVersion' = 'top-up-eligibility-20261124-v1')
  and (p.membership_features #>> '{decision,kind}' not in ('team_owner', 'team_seat')
    or p.membership_features->>'teamSubscriptionPolicyVersion' = 'team-subscription-protection-20261207-v1')
  and p.membership_features->'source' = jsonb_build_object('url', sh.url, 'protocol', sh.protocol, 'platform', sh.platform)
  then p.membership_features #>> '{decision,kind}' else null end`;

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table shops, products, standard_products, standard_product_members in share row exclusive mode`.execute(database);
  await sql`update products p set membership_features = null
    from standard_product_members m join standard_products sp on sp.id = m.standard_product_id
    where p.id = m.product_id and sp.canonical_family = 'openai' and sp.canonical_product = 'chatgpt'
      and sp.canonical_tier in ('team', 'team_5x')
      and p.membership_features #>> '{decision,kind}' in ('team_owner', 'team_seat')
      and p.membership_features->>'teamSubscriptionPolicyVersion' is distinct from 'team-subscription-protection-20261207-v1'`.execute(database);
  await refreshMembershipProjection(database, kind);
  // 未分类仅在展示时并入轮转；刷新两档缓存，不伪造审核快照。
  await sql`insert into catalog_projection_changes (standard_product_id)
    select id from standard_products where canonical_family = 'openai' and canonical_product = 'chatgpt'
      and canonical_tier in ('team', 'team_5x')`.execute(database);
}

export async function down(): Promise<void> {
  // 旧快照缺少新门槛审核，不能伪造恢复结果。
}
