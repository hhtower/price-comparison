import { sql, type RawBuilder } from 'kysely';
import { GOOGLE_MAIL_KINDS, type CatalogFeatureKind, type GoogleMailKind, type MembershipKind } from '@price-comparison/catalog/membership-policy';

export function googleMailStandard(alias: string) {
  const standard = sql.table(alias);
  return sql<boolean>`coalesce((${standard}.canonical_family, ${standard}.canonical_product, ${standard}.canonical_tier)
    = ('google', 'email', 'standard'), false)`;
}

export function groupedStandard(alias: string) {
  const standard = sql.table(alias);
  return sql<boolean>`(is_ai_membership(${standard}.canonical_family, ${standard}.canonical_product, ${standard}.canonical_tier)
    or ${googleMailStandard(alias)})`;
}

export function catalogFeature(standard: string, membership: RawBuilder<MembershipKind | null>, productId = sql`r.product_id`, standardId = sql`r.standard_product_id`) {
  return sql<CatalogFeatureKind | null>`case when ${googleMailStandard(standard)} then ${googleMailFeature(productId, standardId)} else ${membership} end`;
}

export function googleMailFeature(productId: RawBuilder<unknown>, standardId: RawBuilder<unknown>) {
  return sql<GoogleMailKind>`(
    select coalesce((select case when decision.action = 'assign' and decision.evidence_known
        and decision.standard_product_id = ${standardId}
        and decision.content_version = mail.content_version and decision.content_fingerprint = mail.content_fingerprint
        and decision.target_snapshot->>'googleMailKind' = any(${GOOGLE_MAIL_KINDS}::text[])
        then decision.target_snapshot->>'googleMailKind' end
      from product_standardization_decisions decision where decision.product_id = mail.id order by decision.id desc limit 1),
    case when exists (
      select 1 from product_standardization_decisions decision join standard_products previous
        on previous.id = decision.previous_standard_product_id
      where decision.product_id = mail.id and decision.content_version = mail.content_version
        and decision.content_fingerprint = mail.content_fingerprint
        and previous.canonical_family = 'google' and previous.canonical_product = 'gmail_code_service'
        and previous.merged_into_id = decision.standard_product_id
    ) or title ~* '仅收码|只收码|仅接码|接[马码嘛]邮箱|邮箱[ ]*接[马码嘛]|临时邮箱|邮箱[ ]*API|[0-9]+(次|分钟|小时|天)验证码|收件服务'
      then 'gmail_code'
    when title ~ '需(要)?(自行)?申[诉述]|要申述|停用申诉|申诉号|自行解封|自行申诉|人机号.*申诉' then 'gmail_appeal'
    when title ~ '人机(号|邮箱|验证)|(^|[（(【 ·|])人机($|[）)】 ·|])|一定人机|需要?过人机|首登需要设备扫码'
      then 'gmail_challenge'
    when title ~* '(?<!非)企业|Google[ ]*Workspace' then 'gmail_enterprise'
    else 'gmail_personal' end)
    from products mail cross join lateral (select regexp_replace(concat_ws(' ', mail.name, mail.spec),
      '(无需|不需|不用|免|无|非|假|已过)(要)?(自行)?(过)?(人机|申[诉述])', '', 'g') as title) evidence
    where mail.id = ${productId}
  )`;
}
