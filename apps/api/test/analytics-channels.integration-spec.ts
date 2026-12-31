import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { migrationProvider } from '../scripts/migrate.js';
import { AnalyticsRepository } from '../src/analytics/analytics.repository.js';
import { analyticsPeriod } from '../src/analytics/analytics-input.js';
import type { AnalyticsCollection } from '../src/analytics/analytics-contract.js';

const connectionString = process.env.TEST_DATABASE_URL;
test('channel migration, registry, immutable attribution and distinct funnel counts', { skip: !connectionString }, async t => {
  const schema = 'channels_test_' + randomBytes(6).toString('hex');
  const admin = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  let db: Kysely<unknown> | undefined;
  try {
    await admin.query('create schema ' + schema);
    const pool = new Pool({ connectionString, options: '-c search_path=' + schema, max: 4 });
    db = new Kysely({ dialect: new PostgresDialect({ pool }) });
    const migrator = new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema });
    const previous = '077_team_subscription_protection_20261207';
    assert.equal((await migrator.migrateTo(previous)).error, undefined);
    const legacy = randomUUID();
    await pool.query(`insert into analytics_visits (id,visitor_id,session_id,page,device,browser,source)
      values ($1,$2,$3,'catalog','desktop','chrome','direct')`, [legacy, randomUUID(), randomUUID()]);
    assert.equal((await migrator.migrateTo('078_analytics_channels_20261207')).error, undefined);
    assert.equal((await pool.query('select channel from analytics_visits where id=$1', [legacy])).rows[0].channel, null);
    assert.equal((await migrator.migrateTo(previous)).error, undefined);
    assert.ifError((await migrator.migrateTo('114_admin_security_20261231')).error);
    assert.equal((await migrator.migrateTo('114_admin_security_20261231')).results?.length, 0);
    await pool.query('truncate analytics_visits cascade');
    const repository = new AnalyticsRepository(pool);
    const visit = (changes: Partial<AnalyticsCollection> = {}): AnalyticsCollection => ({
      visitId: randomUUID(), visitorId: randomUUID(), sessionId: randomUUID(), page: 'catalog',
      device: 'desktop', browser: 'chrome', source: 'direct', activeMs: 0, actions: [], ...changes,
    });
    await t.test('downgrade waits for concurrent channel creation before deciding it is safe', async () => {
      const writer = await pool.connect();
      let rollback: ReturnType<typeof migrator.migrateTo> | undefined;
      try {
        await writer.query('begin');
        await writer.query("insert into analytics_channels(code,name) values ('race','Concurrent creation')");
        rollback = migrator.migrateTo(previous);
        const deadline = Date.now() + 5000;
        let waiting = false;
        while (!waiting && Date.now() < deadline) {
          waiting = (await pool.query(`select 1 from pg_locks where relation='analytics_channels'::regclass
            and mode='AccessExclusiveLock' and not granted`)).rows.length > 0;
          if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.ok(waiting);
        await writer.query('commit');
        assert.match(String((await rollback).error), /Cannot discard analytics channels/);
        assert.equal((await repository.channels())[0].code, 'race');
        await pool.query("delete from analytics_channels where code='race'");
      } finally {
        await writer.query('rollback'); writer.release(); await rollback;
      }
    });
    await t.test('creates immutable codes and protects configuration on rollback', async () => {
      const generated = await Promise.all(Array.from({ length: 20 }, () => repository.createChannel({ name: '自动渠道' })));
      assert.equal(new Set(generated.map(item => item.code)).size, 20);
      for (const item of generated) {
        assert.match(item.code, /^[a-f0-9]{6}$/);
        assert.deepEqual(item, { code: item.code, name: '自动渠道', enabled: true });
      }
      await pool.query("insert into analytics_channels(code,name) values ('a','广告 A'),('b','广告 B'),('disabled','停用')");
      await assert.rejects(repository.updateChannel('missing', { name: 'x', enabled: false }), /渠道不存在/);
      assert.match(String((await migrator.migrateTo(previous)).error), /Cannot discard analytics channels/);
      await repository.updateChannel('disabled', { name: '停用', enabled: false });
      assert.equal((await repository.channels()).length, 23);
    });
    await t.test('unknown or disabled codes remain unmarked and heartbeats cannot overwrite attribution', async () => {
      const a = visit({ channel: 'a' });
      await repository.collect(a);
      await repository.updateChannel('a', { name: 'A 新名称', enabled: false });
      await repository.collect({ ...a, channel: 'b', actions: [{ id: randomUUID(), name: 'outbound' }] });
      assert.equal((await pool.query('select channel from analytics_visits where id=$1', [a.visitId])).rows[0].channel, 'a');
      for (const channel of ['unknown', 'disabled', 'a']) {
        const input = visit({ channel }); await repository.collect(input);
        assert.equal((await pool.query('select channel from analytics_visits where id=$1', [input.visitId])).rows[0].channel, null);
      }
      await assert.rejects(pool.query("update analytics_visits set channel='INVALID' where id=$1", [a.visitId]), /check constraint|foreign key/);
      await repository.updateChannel('a', { name: 'A 新名称', enabled: true });
      await pool.query('truncate analytics_visits cascade');
    });
    await t.test('deduplicates outbound people across normal and assistant events, retaining time and IP filters', async () => {
      const product = (await pool.query("insert into standard_products(name) values ('channel fixture') returning id::text")).rows[0].id;
      const visitor = randomUUID(), session = randomUUID();
      const a = visit({ channel: 'a', visitorId: visitor, sessionId: session, actions: [
        { id: randomUUID(), name: 'product_view', standardProductId: product },
        { id: randomUUID(), name: 'outbound' }, { id: randomUUID(), name: 'assistant_outbound' },
      ] });
      await repository.collect(a); await repository.collect(a);
      await repository.collect(visit({ channel: 'a', visitorId: visitor, sessionId: session }));
      await repository.collect(visit({ channel: 'b', visitorId: visitor }));
      await repository.collect(visit());
      const excluded = visit({ channel: 'a', actions: [{ id: randomUUID(), name: 'outbound' }] });
      await repository.collect(excluded, { ip: '127.0.0.1', geoStatus: 'local' } as any);
      const before = visit({ channel: 'a', actions: [{ id: randomUUID(), name: 'outbound' }] });
      await repository.collect(before);
      const period = analyticsPeriod(7);
      await pool.query("update analytics_visits set started_at=$1::timestamptz - interval '1 minute' where id=$2", [period.start, before.visitId]);
      const outside = visit({ channel: 'a', actions: [{ id: randomUUID(), name: 'outbound' }] });
      await repository.collect(outside);
      await pool.query('update analytics_visits set started_at=$1::timestamptz where id=$2', [period.end, outside.visitId]);
      await pool.query('update analytics_actions set created_at=$1::timestamptz where visit_id=$2', [period.end, outside.visitId]);
      const report = await repository.summary({ days: 7, page: 1, limit: 20 });
      assert.deepEqual(report.channels.find((row: any) => row.channel === 'a'), {
        channel: 'a', channelName: 'A 新名称', visitors: 2, sessions: 2, pageViews: 2, productViews: 1, outboundVisitors: 2,
      });
      assert.equal(report.channels.find((row: any) => row.channel === 'b').visitors, 1);
      assert.equal(report.channels.find((row: any) => row.channel === null).visitors, 1);
      const list = await repository.visits({ days: 7, page: 1, limit: 20 });
      assert.equal(list.items.find(row => row.id === a.visitId)?.channel, 'a');
      await repository.updateChannel('a', { name: '历史渠道', enabled: false });
      assert.equal((await repository.summary({ days: 7, page: 1, limit: 20 })).channels.find((row: any) => row.channel === 'a').channelName, '历史渠道');
    });
  } finally {
    await db?.destroy();
    await admin.query('drop schema if exists ' + schema + ' cascade');
    await admin.end();
  }
});
