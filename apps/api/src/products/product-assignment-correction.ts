import { createHash } from 'node:crypto';
import { sql, type Kysely, type Selectable } from 'kysely';
import { isAiMembership, isGoogleMail, isGoogleMailKind, membershipGroupKinds, type GoogleMailKind } from '@price-comparison/catalog/membership-policy';
import { DomainConflictError, DomainValidationError } from '../common/errors.js';
import { parsePositiveBigint } from '../common/pagination.js';
import { jsonb, type DatabaseSchema, type JsonValue, type ProductTable, type StandardProductTable } from '../database/types.js';
import { buildCanonicalStandardKey, canonicalizeMatchText } from '../standardization/canonical-key.js';
import { isValidCatalogIdentity } from '../standardization/identity-policy.js';
import { buildMembershipFeatures, readCurrentMembershipFeatures } from '../standardization/membership-classification.js';
import { publicationEvidenceConflict } from '../standardization/publication-evidence.js';
import { buildExtractionPayload } from '../ai/adaptive-batching.js';
import { validateTagCitations } from '../ai/standardization-evidence.js';
import type { ProductAssignmentCorrectionDto } from './product-assignment-correction.dto.js';

type Product = Selectable<ProductTable>;
type Standard = Selectable<StandardProductTable>;

// Bigint IDs remain exact on the wire and in the durable audit.
function snapshot(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value, (_, item) => typeof item === 'bigint' ? String(item) : item)) as JsonValue;
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`).join(',')}}`;
  return JSON.stringify(value);
}

export function membershipCorrectionPayload(product: Product) {
  const payload = buildExtractionPayload({ id: String(product.id), name: product.name,
    sourceName: product.source_name, description: product.source_description || undefined,
    spec: product.spec, category: product.source_category, sourceData: product.source_data });
  return { ...payload, id: String(product.id), name: String(payload.name) };
}

export function assignmentContextFingerprint(context: { product: Product; source: unknown; member: unknown; target: Standard }) {
  // 更新时间本身不是审核依据，完整原文、来源、归属和目标定义均参与校验。
  const { updated_at: _updatedAt, ...product } = context.product;
  return createHash('sha256').update(canonicalJson(snapshot({ ...context, product }))).digest('hex');
}

export async function prepareAssignmentCorrection(
  db: Kysely<DatabaseSchema>, product: Product, standard: Standard | undefined,
  correction: ProductAssignmentCorrectionDto, confirmEvidenceConflict: boolean,
) {
  const applying = correction.mode === 'apply';
  if (!standard || !['preview', 'apply'].includes(correction.mode) || !correction.reason?.trim()
    || correction.reason.length > 2000 || (applying && !/^[a-f0-9]{64}$/u.test(correction.fingerprint ?? ''))) {
    throw new DomainValidationError('INVALID_ASSIGNMENT_CORRECTION', '纠正需要目标、审核理由及应用时的预览摘要');
  }
  const selected = correction.history ?? [];
  if ((correction.history !== undefined && !selected.length) || selected.length > 100
    || new Set(selected.map(item => item.id)).size !== selected.length) {
    throw new DomainValidationError('INVALID_CORRECTION_HISTORY', '历史记录必须明确选择 1 到 100 条且不能重复');
  }
  const historyIds = selected.map(item => parsePositiveBigint(item.id, 'history.id'));
  if (historyIds.some(id => id > 9223372036854775807n)) {
    throw new DomainValidationError('INVALID_CORRECTION_HISTORY', '历史记录 ID 超出有效范围');
  }
  const conflict = confirmEvidenceConflict ? null : publicationEvidenceConflict({ name: product.name, spec: product.spec, sourceData: product.source_data });
  if (conflict) throw new DomainValidationError('CATALOG_PUBLICATION_BLOCKED', conflict);
  const shop = await db.selectFrom('shops').select(['id', 'url', 'protocol', 'platform', 'enabled', 'deleted_at'])
    .where('id', '=', product.shop_id)
    .$if(applying, q => q.forShare().skipLocked()).executeTakeFirst();
  if (!shop) throw new DomainConflictError('CORRECTION_SOURCE_CHANGED', '商品来源正在变更，请重新预览');
  const member = await db.selectFrom('standard_product_members').selectAll()
    .where('product_id', '=', product.id).$if(applying, q => q.forUpdate()).executeTakeFirst();
  const tags = await db.selectFrom('product_tags').selectAll().where('product_id', '=', product.id)
    .orderBy('id').$if(applying, q => q.forShare()).execute();
  const history = historyIds.length ? await db.selectFrom('offer_price_history').selectAll()
    .select([sql<string>`verified_at::text`.as('verified_at'), sql<string>`recorded_at::text`.as('recorded_at')])
    .where('id', 'in', historyIds).orderBy('id').$if(applying, q => q.forUpdate()).execute() : [];
  if (history.length !== historyIds.length || history.some(row => row.product_id !== product.id)) {
    throw new DomainConflictError('CORRECTION_HISTORY_CHANGED', '历史记录不存在或不属于当前商品');
  }
  for (const row of history) {
    const evidence = selected.find(item => BigInt(item.id) === row.id)!.historicalEvidence;
    if (evidence && (!evidence.reason?.trim() || !canonicalizeMatchText(evidence.name)
      || typeof evidence.spec !== 'string'
      || canonicalizeMatchText(evidence.name) !== canonicalizeMatchText(row.name)
      || canonicalizeMatchText(evidence.spec) !== canonicalizeMatchText(row.spec))) {
      throw new DomainValidationError('INVALID_HISTORICAL_EVIDENCE', '历史审核必须包含对应历史标题和理由');
    }
    if ((!canonicalizeMatchText(row.name) || canonicalizeMatchText(row.name) !== canonicalizeMatchText(product.name)
      || canonicalizeMatchText(row.spec) !== canonicalizeMatchText(product.spec)
      || row.content_version !== product.content_version) && !evidence) {
      throw new DomainConflictError('CORRECTION_HISTORY_EVIDENCE_REQUIRED', '历史标题、规格或内容版本不同，必须逐条提供已审核的历史证据');
    }
  }
  const source = { ...product, shop_url: shop.url, shop_protocol: shop.protocol, shop_platform: shop.platform };
  let features: JsonValue | undefined;
  let googleMailKind: GoogleMailKind | undefined;
  if (correction.membershipKind !== undefined) {
    const evidence = correction.membershipEvidence;
    if (!Array.isArray(evidence) || !evidence.length || evidence.length > 3) {
      throw new DomainValidationError('INVALID_CORRECTION_MEMBERSHIP_EVIDENCE', '特性纠正需要当前商品的审核引文');
    }
    try {
      validateTagCitations(evidence, membershipCorrectionPayload(product));
    } catch {
      throw new DomainValidationError('INVALID_CORRECTION_MEMBERSHIP_EVIDENCE', '特性审核引文必须来自当前商品原文');
    }
    const identity = { family: standard.canonical_family ?? '', product: standard.canonical_product ?? '', tier: standard.canonical_tier ?? '' };
    if (standard.verification_state !== 'verified' || standard.hidden || standard.merged_into_id
      || !isValidCatalogIdentity(identity) || (!isAiMembership(identity) && !isGoogleMail(identity))
      || standard.standard_key !== buildCanonicalStandardKey(identity)
      || !membershipGroupKinds(identity).includes(correction.membershipKind)) {
      throw new DomainValidationError('CORRECTION_MEMBERSHIP_TARGET_INVALID', '所选特性不适用于当前标准商品');
    }
    const kind = correction.membershipKind;
    if (isGoogleMailKind(kind)) {
      googleMailKind = kind;
    } else {
      const current = readCurrentMembershipFeatures(product.membership_features, source);
      const next = buildMembershipFeatures([], { ...source, standardization_revision: product.standardization_revision + 1n }, [], kind);
      const updated = { ...(current ?? next), decision: next.decision, revision: next.revision,
        evidence: [...(current?.evidence ?? []).filter(item => item.name !== 'membership_kind'),
          ...evidence.map(citation => ({ name: 'membership_kind', value: kind, ...citation }))] };
      delete updated.topUpPolicyVersion;
      if (next.topUpPolicyVersion) updated.topUpPolicyVersion = next.topUpPolicyVersion;
      delete updated.teamSubscriptionPolicyVersion;
      if (next.teamSubscriptionPolicyVersion) updated.teamSubscriptionPolicyVersion = next.teamSubscriptionPolicyVersion;
      features = snapshot(updated);
    }
  }
  const before = snapshot({ product, source: shop, member: member ?? null, target: standard, tags, history });
  const changes = snapshot({
    standardProductId: standard.id, membershipKind: correction.membershipKind ?? null,
    ...(googleMailKind ? { membershipEvidence: correction.membershipEvidence } : {}),
    membershipFeatures: features ?? null, revision: String(product.standardization_revision + 1n),
    history: [...selected].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1),
    reason: correction.reason, confirmEvidenceConflict,
  });
  const fingerprint = createHash('sha256').update(canonicalJson({ before, changes })).digest('hex');
  if (applying && fingerprint !== correction.fingerprint) {
    throw new DomainConflictError('ASSIGNMENT_CORRECTION_STALE', '预览状态或纠正范围已变化，请重新审核');
  }
  return { fingerprint, before, changes, features, googleMailKind, historyIds,
    contextFingerprint: assignmentContextFingerprint({ product, source: shop, member: member ?? null, target: standard }) };
}

export async function applyAssignmentCorrection(
  db: Kysely<DatabaseSchema>, product: Product, standardProductId: bigint,
  prepared: Awaited<ReturnType<typeof prepareAssignmentCorrection>>,
) {
  if (prepared.features !== undefined) await db.updateTable('products')
    .set({ membership_features: jsonb(prepared.features) }).where('id', '=', product.id).execute();
  if (prepared.historyIds.length) await db.updateTable('offer_price_history')
    .set({ standard_product_id: standardProductId }).where('product_id', '=', product.id)
    .where('id', 'in', prepared.historyIds).execute();
  const event = await db.insertInto('product_change_events').values({
    product_id: product.id, shop_id: product.shop_id, content_version: product.content_version,
    fingerprint: product.content_fingerprint, event_type: 'evidence_changed',
    payload: jsonb({ assignmentCorrection: {
      version: 1, fingerprint: prepared.fingerprint, before: prepared.before, changes: prepared.changes,
      revision: String(product.standardization_revision + 1n),
    } }),
  }).returning('id').executeTakeFirstOrThrow();
  return { mode: 'apply' as const, fingerprint: prepared.fingerprint, auditEventId: String(event.id),
    historyIds: prepared.historyIds.map(String) };
}
