import { sql, type RawBuilder } from 'kysely';
import { ANTIGRAVITY_SUPPORT, minimumDaysDimension } from '@price-comparison/catalog/purchase-attributes';
import type { CatalogTag } from './catalog.repository.js';

export function tagConditions(tags: readonly CatalogTag[], column: RawBuilder<unknown>, supportsAntigravity?: RawBuilder<unknown>): { name: string; condition: RawBuilder<unknown> }[] {
  const dimensions = new Map<string, CatalogTag[]>();
  for (const tag of tags) dimensions.set(tag.name, [...(dimensions.get(tag.name) ?? []), tag]);
  return [...dimensions].map(([name, values]) => {
    const dimension = minimumDaysDimension(name);
    if (name === 'duration') return { name, condition: sql`(${column} @> '[{"name":"duration"}]'::jsonb and not exists (
      select 1 from jsonb_array_elements(${column}) period where period->>'name' = 'duration'
        and not (${JSON.stringify(values)}::jsonb @> jsonb_build_array(period))))` };
    if (!dimension) return { name, condition: sql`(${sql.join(values.map(tag => supportsAntigravity && tag.name === ANTIGRAVITY_SUPPORT.name && tag.value === ANTIGRAVITY_SUPPORT.value
      ? supportsAntigravity : sql`${column} @> ${JSON.stringify([tag])}::jsonb`), sql` or `)})` };
    const minimum = Math.max(...values.map(tag => Number(tag.value)));
    const days = dimension === 'duration' ? sql`case
      when jsonb_typeof(t->'value') = 'number' then (t->>'value')::numeric
      when t->'value'->>'kind' = 'permanent' then 'Infinity'::numeric
      when t->'value'->>'kind' = 'range' and jsonb_typeof(t->'value'->'min') = 'number' then (t->'value'->>'min')::numeric
      when t->'value'->>'kind' = 'min' and jsonb_typeof(t->'value'->'days') = 'number' then (t->'value'->>'days')::numeric end`
      : sql`case when t->>'value' ~ '^质保 [0-9]+([.][0-9]+)?(e[+-]?[0-9]+)? (小时|天)$' then
        split_part(t->>'value', ' ', 2)::numeric / case split_part(t->>'value', ' ', 3) when '小时' then 24 else 1 end end`;
    return { name, condition: sql`(${column} @> ${JSON.stringify([{ name: dimension }])}::jsonb and exists (
      select 1 from jsonb_array_elements(${column}) t where t->>'name' = ${dimension} and (${days}) >= ${minimum}::numeric))` };
  });
}
