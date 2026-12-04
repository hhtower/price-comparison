import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { DatabaseRedirectOrigins } from '../src/crawler/redirect-origins.js';
import { createRunFetchFactory } from '../src/crawler/fetch-client.js';
import { ProxyPool } from '../src/crawler/proxy-pool.js';
import { up, down } from '../src/database/migrations/075_crawler_redirect_origins_20261204.js';
import type { DatabaseSchema } from '../src/database/types.js';

test('durable routes survive closing every worker connection and invalidation cannot delete a newer destination',
  { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const connectionString = process.env.TEST_DATABASE_URL!;
    assert.equal(new URL(connectionString).searchParams.has('options'), false, 'URL cannot override the isolated schema');
    const schema = `redirect_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString, max: 1 });
    const databases: Kysely<DatabaseSchema>[] = [];
    const connect = () => {
      const database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({
        pool: new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` }),
      }) });
      databases.push(database);
      return database;
    };
    const source = 'https://www.16688.store', target = 'https://www.16688.com.cn';
    const sent: string[] = [];
    const worker = (database: Kysely<DatabaseSchema>) => createRunFetchFactory({
      redirectOrigins: new DatabaseRedirectOrigins(database), pool: new ProxyPool([]),
      limiter: { acquire: async () => {}, pause: async () => {} } as never,
      lookup: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchImpl: (async (input: string) => {
        sent.push(String(input));
        const url = new URL(input);
        return url.origin === source
          ? new Response(null, { status: 301, headers: { location: target + url.pathname } })
          : Response.json({ code: 1 });
      }) as never,
    })(new AbortController().signal);
    await admin.query(`create schema "${schema}"`);
    try {
      const first = connect();
      await up(first);
      await worker(first)(source + '/shopApi/goods/list', { method: 'POST', body: '{"shop_no":"S1"}' });
      assert.deepEqual(sent, [source + '/shopApi/goods/list', target + '/shopApi/goods/list']);
      await first.destroy();
      databases.splice(databases.indexOf(first), 1);
      const second = connect(), other = connect();
      await worker(second)(source + '/shopApi/payment/list', { method: 'POST', body: '{"shop_no":"S2"}' });
      await worker(other)(source + '/shopApi/shop/detail', { method: 'POST', body: '{"shop_no":"S3"}' });
      assert.deepEqual(sent.slice(2), [target + '/shopApi/payment/list', target + '/shopApi/shop/detail']);
      const store = new DatabaseRedirectOrigins(second), concurrent = new DatabaseRedirectOrigins(other);
      await store.set(target, source);
      await concurrent.delete(source, target);
      assert.equal(await store.get(source), source);
      assert.equal(await concurrent.get(target), source);
      await store.delete(target, source);
      assert.equal(await concurrent.get(source), null);
      await down(second);
      assert.equal((await admin.query('select to_regclass($1) as relation', [`${schema}.crawler_redirect_origins`])).rows[0].relation, null);
    } finally {
      await Promise.all(databases.map(database => database.destroy()));
      await admin.query(`drop schema "${schema}" cascade`);
      await admin.end();
    }
  });
