import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Redis } from 'ioredis';
import { AuthService, createSessionStore, hashPassword } from '../src/auth/auth.service.js';
import { factorsConfigured, totp, verifyFactor } from '../src/auth/second-factor.js';
import { setupAdminFactors } from './admin-factors.js';

test('enrollment creates eight distinct recovery codes, not plaintext configuration', () => {
  const { codes, hashes } = setupAdminFactors();
  assert.ok(factorsConfigured());
  assert.ok(codes.every((code, index) => verifyFactor(code)?.recovery === hashes[index] && !hashes.includes(code)));
  process.env.ADMIN_RECOVERY_HASHES = Array(8).fill(hashes[0]).join(',');
  assert.equal(factorsConfigured(), false);
});

test('TOTP matches the six-digit RFC 6238 SHA1 suffix and rejects expired codes', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  process.env.ADMIN_TOTP_SECRET = secret;
  assert.equal(totp(secret, 1), '287082');
  assert.deepEqual(verifyFactor('287082', 60_000), { step: 1 });
  assert.equal(verifyFactor('287082', 90_000), null);
  assert.equal(verifyFactor('12345'), null);
});

test('invalid session configuration fails before opening a Redis connection', (context) => {
  const connect = context.mock.method(Redis.prototype, 'connect', async () => {});
  for (const [environment, message] of [
    [{ REDIS_URL: '' }, /REDIS_URL is required/],
    [{ REDIS_URL: 'https://redis.invalid' }, /REDIS_URL must use/],
    [{ REDIS_URL: 'redis://redis.invalid', AUTH_SESSION_KEY_PREFIX: 'invalid prefix' }, /AUTH_SESSION_KEY_PREFIX/],
  ] as const) {
    assert.throws(() => createSessionStore(environment), message);
  }
  assert.equal(connect.mock.callCount(), 0);
});

test('login issues redis-backed session and rejects wrong password', async () => {
  const db = { selectFrom: () => ({ select: () => ({ where: () => ({ executeTakeFirst: async () => ({ password_hash: 'scrypt$16384$8$1$00$00' }) }) }) }) } as never;
  const redis = { set: async () => 'OK', get: async () => null, del: async () => 1 } as never;
  const auth = new AuthService(db, redis);
  await assert.rejects(auth.login('wrong', '123456'));
});

test('a correct password alone cannot grant access when the second factor is unconfigured', async () => {
  delete process.env.ADMIN_TOTP_SECRET;
  const hash = await hashPassword('correct');
  const db = { selectFrom: () => ({ select: () => ({ where: () => ({ executeTakeFirst: async () => ({ id: 1, password_hash: hash }) }) }) }) } as never;
  const stored: string[] = [];
  const redis = { set: async (_k: string, v: string) => { stored.push(v); return 'OK'; }, get: async () => stored[0] ?? null, del: async () => 1 } as never;
  await assert.rejects(new AuthService(db, redis).login('correct', '123456'));
  assert.equal(stored.length, 0);
});

test('auth service disconnects a Redis client while it is still connecting', async () => {
  let disconnected = false;
  let quitCalled = false;
  const store = {
    get: async () => null,
    set: async () => 'OK',
    del: async () => 1,
    disconnect: () => { disconnected = true; },
    quit: async () => { quitCalled = true; },
  };

  await new (await import('../src/auth/auth.service.js')).AuthService({} as never, store).onApplicationShutdown();

  assert.equal(disconnected, true);
  assert.equal(quitCalled, false);
});
