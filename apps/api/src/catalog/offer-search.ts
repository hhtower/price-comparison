import { sql, type RawBuilder } from 'kysely';
import { CATALOG_DISPLAY_SEARCH_LABELS } from '@price-comparison/catalog/catalog-display';

const PRODUCT_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.products);
const FAMILY_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.families);
const TIER_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.tiers);
const IDENTITY_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.identities);
const TIER_TERM_SEARCH_LABELS = JSON.stringify(CATALOG_DISPLAY_SEARCH_LABELS.tierTerms);

export const searchWords = (text: string) => [...new Set(text.normalize('NFKC').trim().split(/[\s/]+/u).filter(Boolean))];

export const standardSearchText = sql`lower(normalize(concat_ws(' ', sp.name, sp.platform,
  sp.canonical_family, sp.canonical_product, sp.canonical_tier,
  ${PRODUCT_SEARCH_LABELS}::jsonb ->> lower(btrim(sp.canonical_product)),
  ${FAMILY_SEARCH_LABELS}::jsonb ->> lower(btrim(sp.canonical_family)),
  ${IDENTITY_SEARCH_LABELS}::jsonb ->> concat_ws('/', lower(btrim(sp.canonical_family)), lower(btrim(sp.canonical_product)), lower(btrim(sp.canonical_tier))),
  coalesce(${TIER_SEARCH_LABELS}::jsonb ->> lower(btrim(sp.canonical_tier)),
    (select string_agg(coalesce(${TIER_TERM_SEARCH_LABELS}::jsonb ->> term, term), ' ' order by ordinal)
      from regexp_split_to_table(lower(btrim(sp.canonical_tier)), '[_[:space:]]+')
        with ordinality as tier_terms(term, ordinal))),
  array_to_string(sp.aliases, ' ')), NFKC))`;

export function offerDetailText(spec: RawBuilder<unknown>, description: RawBuilder<unknown>) {
  return sql`lower(normalize(concat_ws(' ', ${spec}, regexp_replace(regexp_replace(regexp_replace(${description},
    '<(script|style)([[:space:]][^>]*)?>.*?</\\1>', '', 'gi'), '<[^>]+>', '', 'g'), '&nbsp;|&#160;', ' ', 'gi')), NFKC))`;
}

export function wordCondition(word: string, identity: RawBuilder<unknown>, title?: RawBuilder<unknown>, shop?: RawBuilder<unknown>) {
  const term = `%${word.replace(/[\\%_]/gu, '\\$&')}%`;
  const matches = sql`${identity} like lower(${term})`;
  if (!title) return matches;
  const normalized = sql`lower(normalize(${title}, NFKC))`;
  const searchable = word.startsWith('支持')
    ? sql`regexp_replace(${normalized}, '(不|未|暂不|暂未)[[:space:]]*支持', '', 'g')` : normalized;
  return sql`(${matches} or ${searchable} like lower(${term})${shop ? sql` or ${shop} like lower(${term})` : sql``})`;
}
