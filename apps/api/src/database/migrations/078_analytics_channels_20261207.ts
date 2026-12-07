import { sql, type Kysely } from 'kysely';

export async function up(database: Kysely<unknown>): Promise<void> {
  await sql`create table analytics_channels (
    code varchar(32) primary key check (code ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
    name varchar(60) not null check (length(btrim(name)) > 0),
    enabled boolean not null default true
  )`.execute(database);
  await sql`alter table analytics_visits add column channel varchar(32) references analytics_channels(code)`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  // 先锁写入入口，再检查，禁止回退静默删除渠道配置或历史归因。
  await sql`lock table analytics_visits, analytics_channels in access exclusive mode`.execute(database);
  const existing = await sql`select 1 from analytics_channels limit 1`.execute(database);
  if (existing.rows.length) throw new Error('Cannot discard analytics channels or attribution history');
  await sql`alter table analytics_visits drop column channel`.execute(database);
  await sql`drop table analytics_channels`.execute(database);
}
