import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { Test, type TestingModule } from '@nestjs/testing';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import '../src/config/env.js';
import { createApp } from '../src/main.js';
import { AppModule } from '../src/app.module.js';
import { createPostgresPool, DATABASE } from '../src/database/database.providers.js';
import type { DatabaseSchema } from '../src/database/types.js';
import { migrateToLatest } from '../scripts/migrate.js';
import {
  adminSessionKey,
  AuthService,
  createSessionStore,
  SESSION_TTL_SECONDS,
} from '../src/auth/auth.service.js';

import { setupAdminFactors } from './admin-factors.js';

const ADMIN_PASSWORD = `task7-auth-${Date.now()}`;
const factors = setupAdminFactors();

describe('authentication over real PostgreSQL and Redis', () => {
  let postgresContainer: StartedPostgreSqlContainer | undefined;
  let redisContainer: StartedTestContainer | undefined;
  let adminPool: Pool;
  let migrationDatabase: Kysely<DatabaseSchema>;
  let testingModule: TestingModule;
  let app: Awaited<ReturnType<typeof createApp>>;
  let secondApp: Awaited<ReturnType<typeof createApp>> | undefined;
  let redisUrl: string;
  let controlRedis: Redis;
  let schemaName: string;
  let sessionToken = '';

  before(async () => {
    process.env.ADMIN_PASSWORD = ADMIN_PASSWORD;
    if (process.env.TEST_DATABASE_URL) {
      process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    } else {
      postgresContainer = await new PostgreSqlContainer('postgres:16-alpine').start();
      process.env.DATABASE_URL = postgresContainer.getConnectionUri();
    }

    if (process.env.TEST_REDIS_URL) {
      redisUrl = process.env.TEST_REDIS_URL;
    } else {
      redisContainer = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();
      redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
    }
    process.env.REDIS_URL = redisUrl;
    process.env.AUTH_SESSION_KEY_PREFIX = `task7-auth-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}:`;

    schemaName = `task7_auth_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
    adminPool = new Pool({ connectionString: process.env.DATABASE_URL });
    await adminPool.query(`create schema "${schemaName}"`);
    process.env.PG_SCHEMA = schemaName;
    process.env.PG_POOL_MAX = '4';
    process.env.API_CONNECTIONS = '2';
    process.env.CRAWLER_CONNECTIONS = '1';
    process.env.AI_CONNECTIONS = '1';
    process.env.STANDARDIZATION_CONNECTIONS = '';
    process.env.PG_IDLE_TIMEOUT_MS = '5000';
    process.env.PG_CONNECTION_TIMEOUT_MS = '5000';
    process.env.PG_STATEMENT_TIMEOUT_MS = '10000';

    const migrationPool = createPostgresPool();
    migrationDatabase = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: migrationPool }) });
    controlRedis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });

    await migrateToLatest(migrationDatabase);
    const afterUpgrade = await sql<{ exists: boolean }>`select to_regclass(current_schema() || '.admin') is not null as exists`.execute(migrationDatabase);
    assert.equal(afterUpgrade.rows[0]?.exists, true, 'migration 005 must upgrade a 004 database');

    testingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await createApp({ rewriteUrl: request => request.url === '/?ready' ? '/ready' : request.url! });
    await app.init();
  });

  after(async () => {
    await secondApp?.close();
    await app?.close();
    await testingModule?.close();
    await controlRedis?.del(adminSessionKey(sessionToken));
    await controlRedis?.quit();
    await migrationDatabase?.destroy();
    if (adminPool && schemaName) {
      await adminPool.query(`drop schema if exists "${schemaName}" cascade`);
      await adminPool.end();
    }
    await redisContainer?.stop();
    await postgresContainer?.stop();
    delete process.env.PG_SCHEMA;
  });

  test('an optional URL rewrite runs before public page routing', async () => {
    const response = await app.inject('/?ready');
    assert.deepEqual(response.json(), { ok: true });
  });

  test('missing Redis configuration fails closed instead of creating an in-process session map', () => {
    assert.throws(
      () => createSessionStore({ ...process.env, REDIS_URL: '' }),
      /REDIS_URL.*required/i,
    );
  });

  test('concurrent admin initialization is atomic, idempotent, and never stores the plaintext password', async () => {
    const database = testingModule.get<Kysely<DatabaseSchema>>(DATABASE);
    await database.deleteFrom('admin').execute();
    const services = [0, 1].map(() => new AuthService(database, createSessionStore()));
    await Promise.all(services.map((service) => service.onModuleInit()));
    const rows = await database.selectFrom('admin').select(['id', 'password_hash']).execute();
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0]?.password_hash, ADMIN_PASSWORD);
    assert.match(rows[0]?.password_hash ?? '', /^scrypt\$32768\$8\$1\$/);

    await Promise.all(services.map((service) => service.onApplicationShutdown()));
  });

  test('login validation, failure, HTTP-only CSRF-safe cookie, and protected identity route', async () => {
    const missing = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/v1/auth/login', payload: {} });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.headers['set-cookie'], undefined);

    const passwordOnly = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/v1/auth/login', payload: { password: ADMIN_PASSWORD } });
    assert.equal(passwordOnly.statusCode, 400);
    const wrong = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/v1/auth/login', payload: { password: 'wrong', otp: factors.current() } });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.headers['set-cookie'], undefined);

    const unauthorized = await app.getHttpAdapter().getInstance().inject({ method: 'GET', url: '/v1/auth/me' });
    assert.equal(unauthorized.statusCode, 401);

    const payload = { password: ADMIN_PASSWORD, otp: factors.current() };
    const response = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/v1/auth/login', payload });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal((await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/v1/auth/login', payload })).statusCode, 401);
    assert.deepEqual(JSON.parse(response.payload), { ok: true });
    const cookie = response.headers['set-cookie']?.[0];
    assert.match(cookie ?? '', /^admin_session=[A-Za-z0-9_-]+; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=28800$/);
    sessionToken = cookie?.match(/admin_session=([^;]+)/)?.[1] ?? '';
    assert.ok(sessionToken);
    assert.equal(await controlRedis.exists(adminSessionKey(sessionToken)), 1);

    const identity = await app.getHttpAdapter().getInstance().inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } });
    assert.equal(identity.statusCode, 200);
    assert.deepEqual(JSON.parse(identity.payload), { userId: '1' });
  });

  test('a second API instance validates the same Redis-backed session', async () => {
    secondApp = await createApp();
    await secondApp.init();
    const response = await secondApp.getHttpAdapter().getInstance().inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { cookie: `admin_session=${sessionToken}` },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.payload), { userId: '1' });
  });

  test('session TTL expiry rejects the cookie even when its syntactic token remains valid', async () => {
    await controlRedis.pexpire(adminSessionKey(sessionToken), 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const response = await app.getHttpAdapter().getInstance().inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { cookie: `admin_session=${sessionToken}` },
    });
    assert.equal(response.statusCode, 401);
  });

  test('Redis read failure is fail closed rather than treated as an authenticated session', async () => {
    const database = testingModule.get<Kysely<DatabaseSchema>>(DATABASE);
    const failingRedis = {
      get: async () => { throw new Error('redis unavailable'); },
      set: async () => 'OK',
      del: async () => 1,
    };
    assert.equal(await new AuthService(database, failingRedis).validate(sessionToken), null);
  });

  test('logout deletes the server session and expires the cookie consistently', async () => {
    const login = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/v1/auth/login', payload: { password: ADMIN_PASSWORD, otp: factors.codes[0] } });
    const cookie = login.headers['set-cookie']?.[0] ?? '';
    const token = cookie.match(/admin_session=([^;]+)/)?.[1] ?? '';
    assert.ok(token);
    assert.equal(await controlRedis.exists(adminSessionKey(token)), 1);

    const logout = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie } });
    assert.equal(logout.statusCode, 200);
    assert.deepEqual(JSON.parse(logout.payload), { ok: true });
    assert.match(logout.headers['set-cookie']?.[0] ?? '', /^admin_session=; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=0$/);
    assert.equal(await controlRedis.exists(adminSessionKey(token)), 0);

    const afterLogout = await app.getHttpAdapter().getInstance().inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } });
    assert.equal(afterLogout.statusCode, 401);
    sessionToken = '';
  });

  test('the cookie TTL is derived from the same source as the Redis session TTL', () => {
    assert.equal(SESSION_TTL_SECONDS, 8 * 60 * 60);
  });

  test('recovery is single use, credential changes and revocation invalidate every device', async () => {
    const auth = app.get(AuthService);
    const server = app.getHttpAdapter().getInstance();
    const attempts = await Promise.allSettled([1, 2].map(() => auth.login(ADMIN_PASSWORD, factors.codes[1])));
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    const first = await auth.login(ADMIN_PASSWORD, factors.codes[2]);
    const second = await auth.login(ADMIN_PASSWORD, factors.codes[3]);
    const revoke = (token: string) => server.inject({ method: 'POST', url: '/v1/auth/logout-all', headers: { cookie: `admin_session=${token}` } });
    assert.equal((await revoke(first.token)).statusCode, 200);
    assert.equal((await revoke(second.token)).statusCode, 401);
    assert.equal(await auth.validate(first.token), null);
    const current = await auth.login(ADMIN_PASSWORD, factors.codes[4]);
    const headers = { cookie: `admin_session=${current.token}` };
    const payload = { password: ADMIN_PASSWORD, newPassword: ADMIN_PASSWORD + '-updated', otp: factors.codes[5] };
    const rejected = await server.inject({ method: 'POST', url: '/v1/auth/password', headers, payload: { ...payload, otp: factors.codes[1] } });
    assert.equal(rejected.statusCode, 401);
    const crossSite = await server.inject({ method: 'POST', url: '/v1/auth/logout-all', headers: { ...headers, 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSite.statusCode, 400);
    const change = await server.inject({ method: 'POST', url: '/v1/auth/password', headers, payload });
    assert.equal(change.statusCode, 200, change.payload);
    assert.equal(await auth.validate(current.token), null);
    await assert.rejects(auth.login(ADMIN_PASSWORD, factors.codes[6]));
    const fresh = await auth.login(payload.newPassword, factors.codes[6]);
    assert.deepEqual(await auth.validate(fresh.token), { userId: '1' });
    await assert.rejects(auth.login(payload.newPassword, factors.codes[1]));
    const restore = process.env.ADMIN_TOTP_SECRET;
    process.env.ADMIN_TOTP_SECRET = 'A'.repeat(32);
    assert.equal(await auth.validate(fresh.token), null);
    process.env.ADMIN_TOTP_SECRET = restore;
  });

  test('repeated attempts are throttled without granting a session', async () => {
    const server = app.getHttpAdapter().getInstance();
    for (let attempt = 1; attempt <= 7; attempt++) {
      const response = await server.inject({ method: 'POST', url: '/v1/auth/login', remoteAddress: '192.0.2.8',
        payload: { password: 'invalid', otp: '123456' } });
      assert.equal(response.statusCode, attempt === 7 ? 429 : 401);
      assert.equal(response.headers['set-cookie'], undefined);
    }
  });
});

