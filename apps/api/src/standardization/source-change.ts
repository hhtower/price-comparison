import { isDeepStrictEqual } from 'node:util';
import { normalizeProductEvidence, productContentEvidence, productContentFingerprint, type ProductEvidenceInput } from './fingerprint.js';

export type SourceChange = { kind: 'unchanged' | 'identity_review' }
  | { kind: 'attributes_only'; changes: Array<{ path: string; before: string; after: string }> };

/** A whole dedicated field must contain just one bounded promise, never a SKU condition. */
const attribute = /^(质保期限|交付时间): ?([1-9]\d{0,3})(分钟|小时|天)$/u;
const fields = ['evidence', 'content', 'warranty_info'] as const;

export function classifySourceChange(before: ProductEvidenceInput, after: ProductEvidenceInput): SourceChange {
  if (productContentFingerprint(before) === productContentFingerprint(after)) return { kind: 'unchanged' };
  const evidence = (input: ProductEvidenceInput) => {
    const normalized = normalizeProductEvidence(input);
    const content = productContentEvidence(input);
    const rawBody = productContentEvidence({ ...input, description: undefined }).sourceData?.evidence ?? '';
    return { ...normalized, name: content.name, spec: content.spec,
      supplementalEvidence: input.description !== undefined && rawBody !== content.sourceData?.evidence ? rawBody : '',
      sourceData: { ...normalized.sourceData, ...Object.fromEntries(fields.map(key => [key, content.sourceData?.[key] ?? ''])) } };
  };
  const old = evidence(before), next = evidence(after);
  const changes: Array<{ path: string; before: string; after: string }> = [];
  for (const key of fields) {
    const a = old.sourceData[key], b = next.sourceData[key];
    if (a === b) continue;
    if (typeof a !== 'string' || typeof b !== 'string') return { kind: 'identity_review' };
    const prior = attribute.exec(a), current = attribute.exec(b);
    if (!prior || !current || prior[1] !== current[1] || prior[3] !== current[3]) return { kind: 'identity_review' };
    changes.push({ path: `sourceData.${key}`, before: a, after: b });
    old.sourceData[key] = '';
    next.sourceData[key] = '';
  }
  // Cross-field references can make an apparent warranty/delivery value an identity condition.
  const remainder = JSON.stringify([next.name, next.spec, next.sourceCategory, next.supplementalEvidence, Object.values(next.sourceData)]);
  if (!changes.length || !isDeepStrictEqual(old, next) || /正式|档位|取决|等同|就是/u.test(remainder) || changes.some(change =>
    (change.before.startsWith('质保') ? /质保|保修|保障|warranty/iu : /交付时间|发货时间|delivery\s*time/iu).test(remainder))) {
    return { kind: 'identity_review' };
  }
  return { kind: 'attributes_only', changes };
}
