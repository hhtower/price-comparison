import { sql, type Kysely, type Selectable } from 'kysely';
import type { GoogleMailKind } from '@price-comparison/catalog/membership-policy';
import { jsonb, type DatabaseSchema, type JsonValue, type ManualStandardizationAction, type ProductStandardizationDecisionTable, type ProductTable } from '../database/types.js';
import { normalizeProductEvidence, productContentFingerprint } from './fingerprint.js';
import { sanitizeEvidenceText } from './service-evidence.js';
import { establishReviewedServiceEvidence } from './provider-publication.js';
import { DomainValidationError } from '../common/errors.js';
import { publicationEvidenceConflict } from './publication-evidence.js';
import { readCurrentMembershipFeatures } from './membership-classification.js';
import { classifySourceChange } from './source-change.js';
import { buildCanonicalStandardKey } from './canonical-key.js';
import { IDENTITY_POLICY_VERSION, identityEvidenceConflict, isValidCatalogIdentity } from './identity-policy.js';
import { buildExtractionPayload } from '../ai/adaptive-batching.js';
import { platformForUrl } from '../platforms/index.js';
import { PIPELINE_VERSIONS, taskResultVersions } from '../ai/pipeline-versions.js';

export type ManualDecision = Selectable<ProductStandardizationDecisionTable>;

export async function readLatestManualDecisions(database: Kysely<DatabaseSchema>, productIds: readonly bigint[]): Promise<Map<bigint, ManualDecision>> {
  if (!productIds.length) return new Map();
  const rows = await database.selectFrom('product_standardization_decisions').selectAll().distinctOn('product_id')
    .where('product_id', 'in', [...new Set(productIds)]).orderBy('product_id').orderBy('id', 'desc').execute();
  return new Map(rows.map(row => [row.product_id, row]));
}

export function isManualDecisionForCurrentEvidence(decision: ManualDecision | undefined, current: { content_version: bigint; content_fingerprint: string }): boolean {
  return decision !== undefined && decision.evidence_known && decision.content_version !== null && decision.content_fingerprint !== null
    && decision.content_version === current.content_version && decision.content_fingerprint === current.content_fingerprint;
}

/** The caller holds the product lock; this audit never claims a new human review. */
export async function recordSourceChangeReuse(database: Kysely<DatabaseSchema>, previous: Selectable<ProductTable>): Promise<boolean> {
  if (previous.standardization_locked || previous.deleted_at || !previous.membership_features) return false;
  const current = await database.selectFrom('products').selectAll().where('id', '=', previous.id).executeTakeFirstOrThrow();
  if (current.standardization_locked || current.deleted_at || current.content_version !== previous.content_version + 1n
    || current.standardization_revision !== previous.standardization_revision + 1n) return false;
  const evidence = (product: Selectable<ProductTable>) => ({ name: product.source_name || product.name,
    description: product.source_description || undefined, spec: product.spec, sourceCategory: product.source_category, sourceData: product.source_data });
  const oldEvidence = evidence(previous), newEvidence = evidence(current);
  if (productContentFingerprint(oldEvidence) !== previous.content_fingerprint
    || productContentFingerprint(newEvidence) !== current.content_fingerprint) return false;
  const change = classifySourceChange(oldEvidence, newEvidence);
  if (change.kind !== 'attributes_only') return false;
  // Imports may already hold the shop lock; admin writes must not wait in reverse order.
  const shop = await database.selectFrom('shops').selectAll().where('id', '=', current.shop_id).forShare().skipLocked().executeTakeFirst();
  if (!shop || !shop.enabled || shop.deleted_at || !shop.protocol) return false;
  try { platformForUrl(shop.url, shop.protocol); } catch { return false; }
  if (!readCurrentMembershipFeatures(previous.membership_features, { ...previous,
    shop_url: shop.url, shop_protocol: shop.protocol, shop_platform: shop.platform })) return false;
  const member = await database.selectFrom('standard_product_members').selectAll()
    .where('product_id', '=', current.id).forShare().skipLocked().executeTakeFirst();
  if (!member || member.publication_state !== 'published') return false;
  const standard = await database.selectFrom('standard_products').selectAll()
    .where('id', '=', member.standard_product_id).forShare().skipLocked().executeTakeFirst();
  if (!standard) return false;
  const identity = { family: standard.canonical_family ?? '', product: standard.canonical_product ?? '', tier: standard.canonical_tier ?? '' };
  // Only finite subscription identities independent of quantities/durations are covered by this proof.
  if (standard.verification_state !== 'verified' || standard.merged_into_id || standard.hidden
    || !['chatgpt', 'claude', 'gemini'].includes(identity.product)
    || !isValidCatalogIdentity(identity) || standard.standard_key !== buildCanonicalStandardKey(identity)
    || /\d|期限|时长|数量|天|月|年|小时|分钟|质保|交付时间|duration|days?|months?|years?|quantity|warranty/iu
      .test([identity.tier, standard.catalog_definition ?? ''].join(' '))) return false;
  const payload = buildExtractionPayload({ id: String(current.id), name: current.name, sourceName: current.source_name,
    description: current.source_description || undefined, spec: current.spec, category: current.source_category, sourceData: current.source_data });
  if (identityEvidenceConflict(identity, payload) || publicationEvidenceConflict(payload)) return false;
  const manual = (await readLatestManualDecisions(database, [current.id])).get(current.id);
  const context = {
    policy: 'bounded-offer-attributes-v1', standardProductId: String(member.standard_product_id),
    decisionVersion: String(member.decision_version), assignmentSource: member.assignment_source,
    catalogDefinition: standard.catalog_definition, standardKey: standard.standard_key,
    identityPolicyVersion: IDENTITY_POLICY_VERSION, manualDecisionId: manual ? String(manual.id) : null,
    identity, source: { url: shop.url, protocol: shop.protocol, platform: shop.platform },
    ...(member.assignment_source === 'ai' ? { standardizationVersions: taskResultVersions('standardization') } : {}),
  };
  const previousReuse = await database.selectFrom('product_change_events').select('id')
    .where('product_id', '=', previous.id).where('content_version', '=', previous.content_version)
    .where('fingerprint', '=', previous.content_fingerprint)
    .where(sql<boolean>`payload ? 'sourceChangeReuse'`)
    .where(sql<boolean>`payload->'sourceChangeReuse' @> ${JSON.stringify({ ...context, revision: String(previous.standardization_revision) })}::jsonb`)
    .orderBy('id', 'desc').executeTakeFirst();
  if (manual && ((!previousReuse && (!isManualDecisionForCurrentEvidence(manual, previous)
    || manual.standardization_revision !== previous.standardization_revision))
    || !manual.evidence_known || !['assign', 'merge', 'identity_update'].includes(manual.action)
    || manual.standard_product_id !== member.standard_product_id)) return false;
  if (member.assignment_source === 'human') {
    const target = manual?.target_snapshot as { family?: string; product?: string; tier?: string; standardKey?: string } | null;
    if (!target || target.family !== identity.family || target.product !== identity.product || target.tier !== identity.tier
      || target.standardKey !== standard.standard_key) return false;
  } else if (member.assignment_source === 'ai' && !previousReuse) {
    const result = await database.selectFrom('ai_standardization_results as r')
      .innerJoin('ai_job_input_members as m', join => join.onRef('m.job_id', '=', 'r.job_id').onRef('m.product_id', '=', 'r.product_id'))
      .innerJoin('ai_jobs as j', 'j.id', 'r.job_id').select('r.job_id')
      .where('r.product_id', '=', current.id).where('r.status', '=', 'classified').where('r.published_at', 'is not', null)
      .where('r.standard_product_id', '=', member.standard_product_id)
      .where('r.content_version', '=', previous.content_version).where('r.fingerprint', '=', previous.content_fingerprint)
      .where('m.content_version', '=', previous.content_version).where('m.fingerprint', '=', previous.content_fingerprint)
      .where('m.standardization_revision', '=', previous.standardization_revision)
      .where('j.prompt_version', '=', PIPELINE_VERSIONS.prompt).where('j.rule_version', '=', PIPELINE_VERSIONS.standardizationPolicy)
      .where(sql<boolean>`j.pipeline_versions @> ${JSON.stringify(taskResultVersions('standardization'))}::jsonb`).executeTakeFirst();
    if (!result) return false;
  } else if (member.assignment_source !== 'ai') return false;
  await database.insertInto('product_change_events').values({
    product_id: current.id, shop_id: current.shop_id, content_version: current.content_version,
    fingerprint: current.content_fingerprint, event_type: 'evidence_changed',
    payload: jsonb({ sourceChangeReuse: {
      ...context, previousVersion: String(previous.content_version),
      previousFingerprint: previous.content_fingerprint, revision: String(current.standardization_revision),
      previousReuseEventId: previousReuse ? String(previousReuse.id) : null, changes: change.changes,
    } }),
  }).execute();
  return true;
}

/** A retained membership only bypasses identity work while its complete audit context is current. */
export function currentSourceChangeReuse(product = 'p', member = 'assignment', standard = 'standard', shop = 's') {
  const p = sql.table(product), m = sql.table(member), sp = sql.table(standard), s = sql.table(shop);
  return sql<boolean>`(${p}.standardization_locked = false and ${p}.deleted_at is null
    and ${s}.enabled = true and ${s}.deleted_at is null
    and ${m}.publication_state = 'published' and ${sp}.verification_state = 'verified'
    and ${sp}.merged_into_id is null and ${sp}.hidden = false
    and exists (select 1 from product_change_events e
      where e.product_id = ${p}.id and e.content_version = ${p}.content_version and e.fingerprint = ${p}.content_fingerprint
        and e.payload ? 'sourceChangeReuse'
        and e.payload #>> '{sourceChangeReuse,policy}' = 'bounded-offer-attributes-v1'
        and e.payload #>> '{sourceChangeReuse,identityPolicyVersion}' = ${IDENTITY_POLICY_VERSION}
        and (${m}.assignment_source <> 'ai' or e.payload #> '{sourceChangeReuse,standardizationVersions}'
          @> ${JSON.stringify(taskResultVersions('standardization'))}::jsonb)
        and e.payload #>> '{sourceChangeReuse,standardKey}' = ${sp}.standard_key
        and e.payload #>> '{sourceChangeReuse,revision}' = ${p}.standardization_revision::text
        and e.payload #>> '{sourceChangeReuse,standardProductId}' = ${m}.standard_product_id::text
        and e.payload #>> '{sourceChangeReuse,decisionVersion}' = ${m}.decision_version::text
        and e.payload #>> '{sourceChangeReuse,assignmentSource}' = ${m}.assignment_source
        and e.payload #>> '{sourceChangeReuse,manualDecisionId}' is not distinct from (
          select d.id::text from product_standardization_decisions d where d.product_id = ${p}.id order by d.id desc limit 1)
        and e.payload #> '{sourceChangeReuse,catalogDefinition}' = coalesce(to_jsonb(${sp}.catalog_definition), 'null'::jsonb)
        and e.payload #> '{sourceChangeReuse,identity}' = jsonb_build_object(
          'family', ${sp}.canonical_family, 'product', ${sp}.canonical_product, 'tier', ${sp}.canonical_tier)
        and e.payload #> '{sourceChangeReuse,source}' = jsonb_build_object('url', ${s}.url, 'protocol', ${s}.protocol, 'platform', ${s}.platform)))`;
}

export async function readSourceChangeReusedProducts(database: Kysely<DatabaseSchema>, productIds: readonly bigint[]): Promise<bigint[]> {
  if (!productIds.length) return [];
  const rows = await database.selectFrom('products as p')
    .innerJoin('shops as s', 's.id', 'p.shop_id')
    .innerJoin('standard_product_members as m', 'm.product_id', 'p.id')
    .innerJoin('standard_products as sp', 'sp.id', 'm.standard_product_id')
    .select('p.id').where('p.id', 'in', productIds).where(currentSourceChangeReuse('p', 'm', 'sp', 's'))
    .orderBy('p.id').forShare(['m', 'sp']).skipLocked().execute();
  return rows.map(row => row.id);
}

/** Caller must own a transaction. Suppression only covers rows whose application
 * decision is recorded atomically, or whose membership is invalidated by new evidence. */
export async function suppressManualDecisionTrigger(database: Kysely<DatabaseSchema>, productIds: readonly bigint[]): Promise<void> {
  if (!productIds.length) return;
  await sql`select set_config('app.manual_decision_suppressed_products',
    (coalesce(nullif(current_setting('app.manual_decision_suppressed_products', true),''),'[]')::jsonb || ${JSON.stringify(productIds.map(String))}::jsonb)::text, true)`.execute(database);
}

export async function recordManualDecisions(database: Kysely<DatabaseSchema>, productIds: readonly bigint[], decision: {
  action: ManualStandardizationAction; standardProductId: bigint | null; reason: string; allowEvidenceConflict?: boolean;
  googleMailKind?: GoogleMailKind;
}): Promise<void> {
  if (!productIds.length) return;
  const ids = [...new Set(productIds)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const products = await database.selectFrom('products').innerJoin('shops', 'shops.id', 'products.shop_id')
    .selectAll('products').select(['shops.url as shop_url', 'shops.protocol as shop_protocol', 'shops.platform as shop_platform'])
    .where('products.id', 'in', ids).orderBy('products.id').forUpdate('products').execute();
  if (products.length !== ids.length) throw new Error('Manual decision products changed before review');
  if (decision.standardProductId !== null && ['assign', 'merge'].includes(decision.action) && !decision.allowEvidenceConflict) {
    for (const product of products) {
      const conflict = publicationEvidenceConflict({ name: product.name, spec: product.spec, sourceData: product.source_data });
      if (conflict) throw new DomainValidationError('CATALOG_PUBLICATION_BLOCKED', conflict);
    }
  }
  const memberships = await database.selectFrom('standard_product_members').select(['product_id', 'standard_product_id']).where('product_id', 'in', ids).execute();
  const previous = new Map(memberships.map(row => [row.product_id, row.standard_product_id]));
  if (decision.action === 'assign' && decision.standardProductId !== null) await establishReviewedServiceEvidence(database, decision.standardProductId, products.map(product => ({ name: product.name, spec: product.spec, sourceCategory: product.source_category, sourceData: product.source_data })), decision.allowEvidenceConflict);
  const target = decision.standardProductId === null ? undefined : await database.selectFrom('standard_products')
    .select(['canonical_family', 'canonical_product', 'canonical_tier', 'standard_key', 'service_evidence']).where('id', '=', decision.standardProductId).executeTakeFirstOrThrow();
  const targetSnapshot = target ? { family: target.canonical_family, product: target.canonical_product, tier: target.canonical_tier,
    standardKey: target.standard_key, serviceEvidence: target.service_evidence,
    ...(decision.googleMailKind ? { googleMailKind: decision.googleMailKind } : {}) } : null;
  const reason = sanitizeEvidenceText(decision.reason).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 2000);
  if (!reason) throw new Error('Manual decisions require a reason');
  const evidenceById = new Map(products.map(product => [product.id, normalizeProductEvidence({ name: product.name, spec: product.spec, sourceCategory: product.source_category, sourceData: product.source_data })]));
  await database.updateTable('products').set({ standardization_revision: sql`standardization_revision + 1`, updated_at: new Date() }).where('id', 'in', ids).execute();
  for (const product of products) {
    const features = readCurrentMembershipFeatures(product.membership_features, product);
    if (features) await database.updateTable('products').set({
      membership_features: jsonb({ ...features, revision: String(product.standardization_revision + 1n) } as unknown as JsonValue),
    }).where('id', '=', product.id).execute();
  }
  await database.insertInto('product_standardization_decisions').values(products.map(product => ({
    product_id: product.id, action: decision.action, standard_product_id: decision.standardProductId, previous_standard_product_id: previous.get(product.id) ?? null,
    target_snapshot: targetSnapshot === null ? null : jsonb(targetSnapshot), content_version: product.content_version, content_fingerprint: product.content_fingerprint,
    standardization_revision: product.standardization_revision + 1n, evidence_known: true,
    evidence_snapshot: jsonb(evidenceById.get(product.id)! as unknown as JsonValue),
    reason, source: 'application' as const,
  }))).execute();
  await suppressManualDecisionTrigger(database, ids);
}
