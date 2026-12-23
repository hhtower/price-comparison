import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`alter table analytics_visits drop constraint analytics_visits_source_check,
    add constraint analytics_visits_source_check check (source in ('direct','internal','external',
      'google','bing','baidu','duckduck','sogou','chatgpt','gemini','claude','perplex','deepseek',
      'doubao','kimi','yuanbao','grok','copilot')) not valid`.execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`lock table analytics_visits in access exclusive mode`.execute(database);
  const existing = await sql`select 1 from analytics_visits where source not in ('direct','internal','external') limit 1`.execute(database);
  if (existing.rows.length) throw new Error('Cannot discard referrer classification history');
  await sql`alter table analytics_visits drop constraint analytics_visits_source_check,
    add constraint analytics_visits_source_check check (source in ('direct','internal','external'))`.execute(database);
}
