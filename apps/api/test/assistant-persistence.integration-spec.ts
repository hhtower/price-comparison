import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { up } from '../src/database/migrations/027_assistant_20261031.js';
import { up as upgradeSteps, down as downgradeSteps } from '../src/database/migrations/065_assistant_steps_20261128.js';
import { up as upgradeBackground, down as downgradeBackground } from '../src/database/migrations/066_assistant_background_20261128.js';
import { AssistantRepository } from '../src/assistant/assistant.repository.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';
import { AssistantService } from '../src/assistant/assistant.service.js';
import { createStreamingCall } from '../src/ai/llm-runtime.js';
import type { CatalogService } from '../src/catalog/catalog.service.js';
import { ASSISTANT_LIMITS, emptyShoppingNeeds, validateSessionSnapshot, type AssistantReply } from '@price-comparison/catalog/assistant-contract';

const schema = `assistant_${randomUUID().replaceAll('-', '')}`;
let admin: Pool;
let db: Kysely<DatabaseSchema>;
let repository: AssistantRepository;
let jobs: JobsRepository;

before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL is required; never use the production database');
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`, max: 5 });
  db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
  await up(db);
  await upgradeSteps(db);
  await upgradeBackground(db);
  repository = new AssistantRepository(db);
  jobs = new JobsRepository(db);
});

after(async () => {
  await db?.destroy();
  await admin?.query(`drop schema if exists "${schema}" cascade`);
  await admin?.end();
});

const input = (text = '便宜一点') => ({ clientMessageId: randomUUID(), expectedRevision: 0, text });
const reply = (): AssistantReply => ({
  kind: 'question', text: '主要用来做什么？', options: ['学习', '写代码'],
  needs: emptyShoppingNeeds(), cards: [],
});

test('background migration backfills legacy turns and defaults subsequent inserts to an empty array', async () => {
  const session = await repository.createSession();
  await db.transaction().execute(async tx => {
    await downgradeBackground(tx);
    const legacy = await sql<{ id: bigint }>`insert into assistant_turns
      (session_id, client_message_id, expected_revision, input_text, deadline_at)
      values (${session.sessionId}::uuid, ${randomUUID()}::uuid, 0, 'legacy', now()) returning id`.execute(tx);
    await upgradeBackground(tx);
    const row = await tx.selectFrom('assistant_turns').selectAll().where('id', '=', legacy.rows[0]!.id).executeTakeFirstOrThrow();
    assert.deepEqual(row.background, []);
    assert.equal(row.input_text, 'legacy');
    await tx.deleteFrom('assistant_turns').where('id', '=', row.id).execute();
  });
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
  const row = await db.selectFrom('assistant_turns').select('background').where('id', '=', BigInt(accepted.snapshot.id)).executeTakeFirstOrThrow();
  assert.deepEqual(row.background, []);
  await repository.deleteSession(session.sessionId, session.accessToken);
});

test('background is atomic, private to worker context and part of duplicate acceptance identity', async () => {
  const session = await repository.createSession();
  const message = input('继续聊聊');
  const background = [{ speaker: 'member-a', text: '我累了' }, { speaker: 'member-b', text: '歇会儿吧' }];
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, message, background);
  assert.equal(Object.hasOwn(accepted.snapshot, 'background'), false);
  const stored = await db.selectFrom('assistant_turns').selectAll().where('id', '=', BigInt(accepted.snapshot.id)).executeTakeFirstOrThrow();
  assert.deepEqual(stored.background, background);
  const repeated = await repository.acceptTurn(session.sessionId, session.accessToken, message,
    background.map(({ speaker, text }) => ({ text, speaker })));
  assert.equal(repeated.created, false);
  assert.equal(repeated.snapshot.id, accepted.snapshot.id);
  for (const different of [
    [], [...background].reverse(),
    [{ ...background[0]!, speaker: 'member-c' }, background[1]!],
    [{ ...background[0]!, text: '取消预算' }, background[1]!],
  ]) {
    await assert.rejects(repository.acceptTurn(session.sessionId, session.accessToken, message, different),
      error => Reflect.get(error as object, 'code') === 'ASSISTANT_REVISION_CONFLICT');
  }
  await assert.rejects(repository.acceptTurn(session.sessionId, session.accessToken, message),
    error => Reflect.get(error as object, 'code') === 'ASSISTANT_REVISION_CONFLICT');
  const claim = await claimTurn(accepted.snapshot.id);
  const context = await repository.readTurnContext(accepted.snapshot.id, claim.claimed_by, String(claim.row.claim_token));
  assert.deepEqual(context.background, background);
  assert.equal(Object.hasOwn(context.snapshot, 'background'), false);
  assert.equal(Object.hasOwn(await repository.readTurn(session.sessionId, accepted.snapshot.id, session.accessToken), 'background'), false);
  const snapshot = await repository.readSession(session.sessionId, session.accessToken);
  assert.equal(Object.hasOwn(snapshot.turns[0]!, 'background'), false);
  assert.deepEqual(validateSessionSnapshot(snapshot), snapshot);
  await repository.deleteSession(session.sessionId, session.accessToken);
});

test('agent requests share a database-enforced budget and migration never discards multi-step history', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
  const claim = await claimTurn(accepted.snapshot.id);
  const args = [claim.id.toString(), claim.claimed_by, String(claim.row.claim_token)] as const;
  for (let step = 0; step < ASSISTANT_LIMITS.requestsMax; step++) {
    await repository.reserveModelRequest(...args, 'mock');
    await assert.rejects(repository.reserveModelRequest(...args, 'mock'));
    await repository.finishModelRequest(...args, null);
  }
  await assert.rejects(repository.reserveModelRequest(...args, 'mock'));
  await assert.rejects(sql`update assistant_turns set requests_started = 5 where id = ${claim.id}`.execute(db));
  await assert.rejects(db.transaction().execute(tx => downgradeSteps(tx)));
  const stored = await db.selectFrom('assistant_turns').selectAll().where('id', '=', claim.id).executeTakeFirstOrThrow();
  assert.equal(stored.requests_started, ASSISTANT_LIMITS.requestsMax);
  assert.equal(stored.reply, null);
  assert.equal(stored.request_in_flight, false);
  await repository.completeTurn({ turnId: args[0], workerId: args[1], claimToken: args[2], expectedRevision: 0, reply: reply() });
  assert.equal((await repository.readSession(session.sessionId, session.accessToken)).revision, 1);
  await repository.deleteSession(session.sessionId, session.accessToken);
  await downgradeSteps(db);
  await upgradeSteps(db);
});

test('session credentials are hashed and cannot access another session', async () => {
  const session = await repository.createSession();
  const other = await repository.createSession();
  const row = await db.selectFrom('assistant_sessions').selectAll().where('id', '=', session.sessionId).executeTakeFirstOrThrow();
  assert.notEqual(row.access_hash, session.accessToken);
  assert.equal(row.access_hash.length, 64);
  await assert.rejects(repository.readSession(session.sessionId, other.accessToken), error => Reflect.get(error as object, 'getStatus')?.call(error) === 404);
  assert.equal((await repository.readSession(session.sessionId, session.accessToken)).revision, 0);
});

test('message idempotency survives duplicate submission and rejects conflicting content', async () => {
  const session = await repository.createSession();
  const message = input();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, message);
  const repeated = await repository.acceptTurn(session.sessionId, session.accessToken, message);
  assert.equal(repeated.snapshot.id, accepted.snapshot.id);
  assert.equal(repeated.created, false);
  assert.equal((await repository.acceptTurn(session.sessionId, session.accessToken, message, [])).created, false);
  await assert.rejects(repository.acceptTurn(session.sessionId, session.accessToken, { ...message, text: '另一个问题' }));
});

test('only one concurrent turn is accepted per session', async () => {
  const session = await repository.createSession();
  const results = await Promise.allSettled([
    repository.acceptTurn(session.sessionId, session.accessToken, input('预算50元')),
    repository.acceptTurn(session.sessionId, session.accessToken, input('不要共享')),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
});

test('conversations beyond thirty turns can continue and restore their complete history', async () => {
  const session = await repository.createSession();
  await sql`insert into assistant_turns
    (session_id, client_message_id, expected_revision, input_text, status, phase, reply, deadline_at)
    select ${session.sessionId}::uuid, gen_random_uuid(), i, '继续推荐', 'succeeded', 'understanding',
      ${JSON.stringify(reply())}::jsonb, now() from generate_series(0, 39) i`.execute(db);
  await db.updateTable('assistant_sessions').set({ revision: 40 }).where('id', '=', session.sessionId).execute();
  const message = { ...input(), expectedRevision: 40 };
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, message);
  assert.equal(accepted.created, true);
  assert.equal(accepted.snapshot.expectedRevision, 40);
  assert.equal((await repository.acceptTurn(session.sessionId, session.accessToken, message)).created, false);
  await assert.rejects(repository.acceptTurn(session.sessionId, session.accessToken, { ...input(), expectedRevision: 40 }));
  await repository.cancelTurn(session.sessionId, accepted.snapshot.id, session.accessToken);
  await repository.acceptTurn(session.sessionId, session.accessToken, { ...input(), expectedRevision: 40 });
  const restored = validateSessionSnapshot(await repository.readSession(session.sessionId, session.accessToken));
  assert.equal(restored.revision, 40);
  assert.equal(restored.turns.length, 42);
  assert.equal(restored.turns[40]?.status, 'cancelled');
  assert.equal(restored.turns[41]?.status, 'queued');
});

test('complete reply and needs commit together and duplicate completion is idempotent', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
  const claim = await claimTurn(accepted.snapshot.id);
  await repository.reserveModelRequest(claim.id.toString(), claim.claimed_by, String(claim.row.claim_token), 'mock');
  await repository.finishModelRequest(claim.id.toString(), claim.claimed_by, String(claim.row.claim_token), null);
  const finalReply = reply();
  finalReply.needs.preferences = ['lower_price'];
  const completion = { turnId: claim.id.toString(), workerId: claim.claimed_by, claimToken: String(claim.row.claim_token), expectedRevision: 0, reply: finalReply };
  await repository.completeTurn(completion);
  await repository.completeTurn(completion);
  const stored = await repository.readSession(session.sessionId, session.accessToken);
  assert.equal(stored.revision, 1);
  assert.deepEqual(stored.needs.preferences, ['lower_price']);
  assert.deepEqual(stored.turns[0]?.reply, finalReply);
  await assert.rejects(repository.acceptTurn(session.sessionId, session.accessToken, input()), error => Reflect.get(error as object, 'code') === 'ASSISTANT_REVISION_CONFLICT');
  await jobs.complete('assistant_turn', claim.id, claim.claimed_by);
});

test('obsolete filters keep raw chat history and complete an explicit invalidation without spending a model request', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input('Original user message'));
  const claim = await claimTurn(accepted.snapshot.id);
  await repository.reserveModelRequest(claim.id.toString(), claim.claimed_by, String(claim.row.claim_token), 'mock');
  await repository.finishModelRequest(claim.id.toString(), claim.claimed_by, String(claim.row.claim_token), null);
  await repository.completeTurn({ turnId: claim.id.toString(), workerId: claim.claimed_by,
    claimToken: String(claim.row.claim_token), expectedRevision: 0, reply: reply() });
  const obsolete = { ...emptyShoppingNeeds(), warrantyDaysMin: 30 };
  const oldReply = { ...reply(), needs: obsolete };
  await db.updateTable('assistant_sessions').set({ needs: jsonb(obsolete as unknown as JsonValue) }).where('id', '=', session.sessionId).execute();
  await db.updateTable('assistant_turns').set({ reply: jsonb(oldReply as unknown as JsonValue) }).where('id', '=', claim.id).execute();
  const restored = validateSessionSnapshot(await repository.readSession(session.sessionId, session.accessToken));
  assert.equal(restored.needsInvalidated, true);
  assert.equal(restored.turns[0]?.reply?.needsInvalidated, true);
  assert.equal(restored.turns[0]?.inputText, 'Original user message');
  assert.equal(restored.turns[0]?.reply?.text, oldReply.text);
  const next = await repository.acceptTurn(session.sessionId, session.accessToken, { ...input('继续推荐'), expectedRevision: 1 });
  const nextClaim = await claimTurn(next.snapshot.id);
  const service = new AssistantService(repository, {} as CatalogService,
    async () => { throw new Error('no model calls for invalid filters'); }, 'mock');
  await service.runTurn(nextClaim, new AbortController().signal);
  const result = validateSessionSnapshot(await repository.readSession(session.sessionId, session.accessToken));
  assert.equal(result.revision, 2);
  assert.equal(result.turns.length, 2);
  assert.equal(result.turns[1]?.reply?.needsInvalidated, true);
  assert.equal(result.turns[1]?.reply?.kind, 'question');
  assert.deepEqual(result.needs, emptyShoppingNeeds());
  const saved = await db.selectFrom('assistant_turns').selectAll().where('id', '=', nextClaim.id).executeTakeFirstOrThrow();
  assert.equal(saved.requests_started, 0);
  const original = await db.selectFrom('assistant_turns').select('reply').where('id', '=', claim.id).executeTakeFirstOrThrow();
  assert.deepEqual(original.reply, oldReply, 'historical JSON must not be rewritten');
});

test('the invalidation path cannot bypass model accounting for a valid session', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
  const claim = await claimTurn(accepted.snapshot.id);
  await assert.rejects(repository.completeTurn({ turnId: claim.id.toString(), workerId: claim.claimed_by,
    claimToken: String(claim.row.claim_token), expectedRevision: 0, reply: { ...reply(), needsInvalidated: true } }));
  assert.equal((await repository.readSession(session.sessionId, session.accessToken)).revision, 0);
  await repository.cancelTurn(session.sessionId, claim.id.toString(), session.accessToken);
});

test('failure while updating needs rolls back the previously written complete reply', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
  const claim = await claimTurn(accepted.snapshot.id);
  await repository.reserveModelRequest(claim.id.toString(), claim.claimed_by, String(claim.row.claim_token), 'mock');
  await repository.finishModelRequest(claim.id.toString(), claim.claimed_by, String(claim.row.claim_token), null);
  await sql`create function reject_assistant_revision() returns trigger language plpgsql as $$
    begin raise exception 'test commit failure'; end $$`.execute(db);
  await sql`create trigger reject_assistant_revision before update on assistant_sessions
    for each row execute function reject_assistant_revision()`.execute(db);
  try {
    await assert.rejects(repository.completeTurn({
      turnId: claim.id.toString(), workerId: claim.claimed_by, claimToken: String(claim.row.claim_token),
      expectedRevision: 0, reply: reply(),
    }), /test commit failure/u);
    const stored = await repository.readSession(session.sessionId, session.accessToken);
    assert.equal(stored.revision, 0);
    assert.equal(stored.turns[0]?.reply, null);
    assert.equal(stored.turns[0]?.status, 'running');
  } finally {
    await sql`drop trigger reject_assistant_revision on assistant_sessions; drop function reject_assistant_revision()`.execute(db);
  }
});

test('invalid understanding persists no reply or needs and permits an explicit retry at the same revision', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input('读论文'));
  const claim = await claimTurn(accepted.snapshot.id);
  const model = createStreamingCall({ AI_BASE_URL: 'http://model.invalid/v1', AI_API_KEY: 'local-mock' }, async () =>
    new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"intent":"clarify"}' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }));
  const service = new AssistantService(repository, {} as CatalogService, model, 'mock');
  await assert.rejects(service.runTurn(claim, new AbortController().signal), {
    message: 'MODEL_INVALID_RESPONSE', retryable: false, validationReason: 'understanding_fields',
  });
  await jobs.fail('assistant_turn', claim.id, claim.claimed_by, 'MODEL_INVALID_RESPONSE', {
    retry: false, retryClass: 'invalid_response', claimToken: String(claim.row.claim_token),
  });
  const stored = validateSessionSnapshot(await repository.readSession(session.sessionId, session.accessToken));
  assert.equal(stored.revision, 0);
  assert.equal(stored.turns[0]?.status, 'failed');
  assert.equal(stored.turns[0]?.errorCode, 'MODEL_INVALID_RESPONSE');
  assert.equal(stored.turns[0]?.reply, null);
  assert.deepEqual(stored.needs, emptyShoppingNeeds());
  const row = await db.selectFrom('assistant_turns').select(['request_in_flight', 'requests_started'])
    .where('id', '=', claim.id).executeTakeFirstOrThrow();
  assert.equal(row.request_in_flight, false);
  assert.equal(Number(row.requests_started), 1);
  const next = await repository.acceptTurn(session.sessionId, session.accessToken, input('读论文'));
  const nextClaim = await claimTurn(next.snapshot.id);
  const context = await repository.readTurnContext(next.snapshot.id, nextClaim.claimed_by, String(nextClaim.row.claim_token));
  assert.deepEqual(context.history, []);
  assert.equal(context.snapshot.expectedRevision, 0);
  await repository.cancelTurn(session.sessionId, next.snapshot.id, session.accessToken);
});

test('validated clarification saves a question and accepts the next selection at the new revision', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input('读论文'));
  const claim = await claimTurn(accepted.snapshot.id);
  const understanding = { intent: 'clarify', patch: {}, evidence: [],
    question: '你想了解哪个平台或套餐？', options: ['Claude'] };
  const model = createStreamingCall({ AI_BASE_URL: 'http://model.invalid/v1', AI_API_KEY: 'local-mock' }, async () =>
    new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: JSON.stringify(understanding) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }));
  const service = new AssistantService(repository, {} as CatalogService, model, 'mock');
  await service.runTurn(claim, new AbortController().signal);
  const stored = validateSessionSnapshot(await repository.readSession(session.sessionId, session.accessToken));
  assert.equal(stored.revision, 1);
  assert.equal(stored.turns[0]?.status, 'succeeded');
  assert.equal(stored.turns[0]?.reply?.kind, 'question');
  assert.ok(stored.turns[0]?.reply?.options.includes('Claude'));
  assert.deepEqual(stored.needs, emptyShoppingNeeds());
  const row = await db.selectFrom('assistant_turns').select(['request_in_flight', 'requests_started'])
    .where('id', '=', claim.id).executeTakeFirstOrThrow();
  assert.equal(row.request_in_flight, false);
  assert.equal(Number(row.requests_started), 1);
  await jobs.complete('assistant_turn', claim.id, claim.claimed_by);
  const next = await repository.acceptTurn(session.sessionId, session.accessToken, { ...input('Claude'), expectedRevision: 1 });
  const nextClaim = await claimTurn(next.snapshot.id);
  const context = await repository.readTurnContext(next.snapshot.id, nextClaim.claimed_by, String(nextClaim.row.claim_token));
  assert.equal(context.history[0]?.text, '读论文');
  assert.equal(context.history[0]?.reply.kind, 'question');
  await repository.cancelTurn(session.sessionId, next.snapshot.id, session.accessToken);
});

test('cancelled turns cannot commit late replies or be resurrected by runtime requeue', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
  const claim = await claimTurn(accepted.snapshot.id);
  await repository.cancelTurn(session.sessionId, claim.id.toString(), session.accessToken);
  await assert.rejects(repository.completeTurn({
    turnId: claim.id.toString(), workerId: claim.claimed_by, claimToken: String(claim.row.claim_token),
    expectedRevision: 0, reply: reply(),
  }));
  await jobs.requeue('assistant_turn', claim.id, claim.claimed_by);
  const stored = await repository.readSession(session.sessionId, session.accessToken);
  assert.equal(stored.turns[0]?.status, 'cancelled');
  assert.equal(stored.revision, 0);
  assert.equal(stored.turns[0]?.reply, null);
});

test('expired sessions reject access and cleanup deletes content', async () => {
  const session = await repository.createSession();
  await repository.acceptTurn(session.sessionId, session.accessToken, input());
  await sql`update assistant_sessions set expires_at = now() - interval '1 second' where id = ${session.sessionId}::uuid`.execute(db);
  await assert.rejects(repository.readSession(session.sessionId, session.accessToken));
  assert.ok(await repository.cleanupExpired() >= 1);
  assert.equal((await db.selectFrom('assistant_turns').select('id').where('session_id', '=', session.sessionId).execute()).length, 0);
});

test('sent requests with expired worker leases fail instead of being sent again', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
  const claim = await claimTurn(accepted.snapshot.id);
  await repository.reserveModelRequest(claim.id.toString(), claim.claimed_by, String(claim.row.claim_token), 'mock');
  await sql`update assistant_turns set lease_until = now() - interval '1 second' where id = ${claim.id}`.execute(db);
  await jobs.claimAvailable('assistant', 'recovery', 5);
  const stored = await repository.readTurn(session.sessionId, claim.id.toString(), session.accessToken);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.errorCode, 'REQUEST_OUTCOME_UNKNOWN');
});

test('deleting a session revokes credentials and removes turns', async () => {
  const session = await repository.createSession();
  await repository.acceptTurn(session.sessionId, session.accessToken, input());
  await repository.deleteSession(session.sessionId, session.accessToken);
  await assert.rejects(repository.readSession(session.sessionId, session.accessToken));
});

async function claimTurn(id: string) {
  const claims = await jobs.claimAvailable('assistant', `worker-${id}`, 30);
  const claim = claims.find(row => row.id.toString() === id);
  assert.ok(claim);
  return claim;
}
