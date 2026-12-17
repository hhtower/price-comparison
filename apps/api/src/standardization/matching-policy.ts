import type { buildCanonicalStandardKey } from './canonical-key.js';
import type { CandidateSearchQuery } from './candidate-index.js';
import type { assessProductEvidence } from './identity-policy.js';

export const policyVersion = 'public-20261217-v7';

export const CREDIT_DELIVERY = /官方充值|代充|充值/gu;
export const DISCOUNT_PURCHASE = /(?:开通|购买)[^,，。;；\n]{0,30}$/u;
export const tutorialSubjectHint: (value: string, fallback: boolean) => string | undefined = () => undefined;

export const adjustPlanQuotas: (multipliers: Set<string>, context:
  | { amount: string | undefined }
  | { claudePremium: true }
  | { selectedTeamText: string; sources: () => string[]; quotaMultipliers: (text: string) => Set<string> }
) => Set<string> = multipliers => multipliers;

export function accountEvidence(title: string, offer: string, nonAccount: boolean, _sources: () => string[]) {
  const registrationOnly = /(?:注册|绑定)/u.test(title) && /(?:不是|不含|不提供|不带)(?:谷歌号|谷歌账号|邮箱使用权)/u.test(title);
  const standalone = !nonAccount && /(?:反重力|anti[ -]?gravity)\s*(?:账号|成品号)/u.test(title)
    && !/(?:注册|可用|不包|不含|不提供|已封|代过|代充|支持|激活服务)/u.test(offer);
  if (registrationOnly) return 'registration';
  return standalone ? 'standalone' : null;
}

export function expandPlanAliases(title: string): string {
  return title.replace(/(?<!升级\s*)(?<![a-z])gpt[\s\-–·]*(?=(?:free|go|plus|pro|team|business|premium)(?![a-z]))/giu, 'ChatGPT ');
}

export const SOLD_IDENTITY_EVIDENCE_POLICY = `Determine the sold identity before reading candidate names or the proposal, using this title-first evidence policy:
Identify what the title sells. Separate the purchased plan from credentials, payment methods, prerequisites and comparisons. A seat count is not a quota multiplier.
Use the applicable specification and source to resolve missing facts. Never infer a brand from a generic plan name or candidate order. Cite the decisive evidence. Preserve unresolved alternatives and conflicts.
Compare the established identity with the allowed definitions. Return candidate_unavailable when it has no allowed candidate. During review judge the exact proposal independently.`;

export const inferProduct: (title: string, plans: ReadonlySet<string>) => string | undefined = () => undefined;

export function candidateQuerySupplement(query: CandidateSearchQuery, key: typeof buildCanonicalStandardKey,
  assess: typeof assessProductEvidence): string | undefined {
  if (!query.primaryText || query.canonicalKeyConfidence !== 'heuristic' || !query.canonicalKey) return undefined;
  const { identity } = assess({ name: query.primaryText }, 'text');
  return identity && key(identity) === query.canonicalKey ? query.canonicalKey : undefined;
}
