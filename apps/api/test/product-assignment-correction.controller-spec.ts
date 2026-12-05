import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { VersioningType } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { AuthService } from '../src/auth/auth.service.js';
import { ProductsController } from '../src/products/products.controller.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { ProductsService } from '../src/products/products.service.js';

async function setup(t: TestContext) {
  const calls: unknown[][] = [];
  const module = await Test.createTestingModule({
    controllers: [ProductsController],
    providers: [ProductsService, AuthGuard,
      { provide: AuthService, useValue: { validate: async (token: string) => token === 'test-session' ? { id: 'admin' } : null } },
      { provide: ProductsRepository, useValue: {
        membershipEditContext: async (id: bigint) => ({ productId: String(id), allowedKinds: ['account', 'short_term'] }),
        assignStandardProduct: async (...args: unknown[]) => {
          calls.push(args);
          return args[4] ? { mode: 'preview', fingerprint: 'a'.repeat(64), before: {} } : undefined;
        },
      } },
    ],
  }).compile();
  const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false }));
  app.enableVersioning({ type: VersioningType.URI });
  t.after(() => app.close());
  await app.init();
  return { calls, get: (authenticated = true) => app.getHttpAdapter().getInstance().inject({
    method: 'GET', url: '/v1/admin/products/9007199254740993/membership-features',
    headers: authenticated ? { cookie: 'admin_session=test-session' } : {},
  }), put: (payload: object, authenticated = true) => app.getHttpAdapter().getInstance().inject({
    method: 'PUT', url: '/v1/admin/products/9007199254740993/standard-product', payload,
    headers: authenticated ? { cookie: 'admin_session=test-session' } : {},
  }) };
}

test('membership editor context requires authentication and preserves large product IDs', async t => {
  const { get, calls } = await setup(t);
  assert.equal((await get(false)).statusCode, 401);
  const response = await get();
  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(response.json().productId, '9007199254740993');
  assert.equal(calls.length, 0);
});

test('assignment correction preview passes reviewed scope through the existing authenticated route', async t => {
  const { put, calls } = await setup(t);
  const correction = { mode: 'preview', reason: 'Reviewed wrong assignment', membershipKind: 'top_up',
    membershipEvidence: [{ path: 'name', quote: 'Reviewed offer' }],
    history: [{ id: '8', historicalEvidence: { name: 'Previous title', spec: '', reason: 'Reviewed original sale evidence' } }] };
  const response = await put({ standardProductId: '2', correction });
  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(response.json().mode, 'preview');
  assert.deepEqual(calls[0]?.slice(0, 4), [9007199254740993n, 2n, undefined, false]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0]?.[4])), correction);
  assert.equal((await put({ standardProductId: '2', correction }, false)).statusCode, 401);
});

test('ordinary assignment keeps its response and defaults', async t => {
  const { put, calls } = await setup(t);
  assert.deepEqual((await put({ standardProductId: '2' })).json(), { ok: true });
  assert.deepEqual(calls[0]?.slice(0, 4), [9007199254740993n, 2n, undefined, false]);
});

for (const correction of [
  null,
  [],
  { mode: 'preview', reason: 'review', history: [] },
  { mode: 'preview', reason: 'review', history: [[]] },
  { mode: 'preview', reason: 'review', history: [{ id: '1', historicalEvidence: [] }] },
  { mode: 'preview', reason: 'review', history: Array.from({ length: 101 }, (_, i) => ({ id: String(i + 1) })) },
  { mode: 'preview', reason: 'review', history: [{ id: '0' }] },
  { mode: 'preview', reason: 'review', history: [{ id: '1', price: '4' }] },
  { mode: 'preview', reason: 'review', history: [{ id: '1', historicalEvidence: { name: 'old', reason: '' } }] },
  { mode: 'preview', reason: 'review', membershipKind: 'unknown' },
  { mode: 'apply', reason: 'review' },
  { mode: 'apply', reason: 'review', fingerprint: 'invalid' },
  { mode: 'preview', reason: '', membershipKind: 'top_up' },
  { mode: 'other', reason: 'review' },
]) test(`invalid correction scope is rejected: ${JSON.stringify(correction).slice(0, 180)}`, async t => {
  const { put, calls } = await setup(t);
  const response = await put({ standardProductId: '2', correction });
  assert.equal(response.statusCode, 400, response.payload);
  assert.equal(calls.length, 0);
});
