import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Test } from '@nestjs/testing';
import { VersioningType } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AdminAnalyticsController } from '../src/analytics/analytics.controller.js';
import { AnalyticsRepository } from '../src/analytics/analytics.repository.js';
import { AuthService } from '../src/auth/auth.service.js';

test('channel administration requires authentication and validates every write', async t => {
  const writes: unknown[] = [];
  const channel = { code: 'a', name: 'A 广告', enabled: true };
  const module = await Test.createTestingModule({ controllers: [AdminAnalyticsController], providers: [
    { provide: AnalyticsRepository, useValue: {
      channels: async () => [channel],
      createChannel: async (input: unknown) => { writes.push(input); return channel; },
      updateChannel: async (code: string, input: unknown) => { writes.push({ code, input }); return channel; },
    } },
    { provide: AuthService, useValue: { validate: async (token: string) => token === 'admin-token' ? { id: 1 } : null } },
  ] }).compile();
  const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app.enableVersioning({ type: VersioningType.URI }); await app.init(); await app.getHttpAdapter().getInstance().ready();
  t.after(() => app.close());
  const http = app.getHttpAdapter().getInstance();
  const url = '/v1/admin/analytics/channels';
  const headers = { cookie: 'admin_session=admin-token' };
  for (const request of [
    { method: 'GET' as const, url }, { method: 'POST' as const, url, payload: channel },
    { method: 'PATCH' as const, url: url + '/a', payload: channel },
  ]) assert.equal((await http.inject(request)).statusCode, 401);
  const list = await http.inject({ method: 'GET', url, headers });
  assert.equal(list.statusCode, 200); assert.equal(list.headers['cache-control'], 'no-store');
  assert.deepEqual(list.json(), { items: [channel] });
  const created = await http.inject({ method: 'POST', url, headers, payload: { name: ' A 广告 ' } });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.json(), channel); assert.deepEqual(writes, [{ name: 'A 广告' }]);
  const updated = await http.inject({ method: 'PATCH', url: url + '/a', headers, payload: { name: '改名', enabled: false } });
  assert.equal(updated.statusCode, 200);
  assert.deepEqual(writes.at(-1), { code: 'a', input: { name: '改名', enabled: false } });
  for (const payload of [
    {}, { code: 'a', name: '名称' }, { name: ' ' }, { name: 'x'.repeat(61) },
    { name: '名称\n换行' }, { name: '名称', enabled: false }, { name: '名称', extra: true },
  ]) assert.equal((await http.inject({ method: 'POST', url, headers, payload })).statusCode, 400);
  for (const payload of [{ name: '名称' }, { name: '名称', enabled: 'false' }, { name: '名称', enabled: true, code: 'b' }]) {
    assert.equal((await http.inject({ method: 'PATCH', url: url + '/a', headers, payload })).statusCode, 400);
  }
  assert.equal((await http.inject({ method: 'PATCH', url: url + '/INVALID', headers, payload: { name: '名称', enabled: true } })).statusCode, 400);
  assert.equal(writes.length, 2);
});
