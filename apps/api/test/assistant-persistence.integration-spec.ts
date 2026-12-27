import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { up } from '../src/database/migrations/027_assistant_20261031.js';
import { up as upgradeSteps, down as downgradeSteps } from '../src/database/migrations/065_assistant_steps_20261128.js';
import { up as upgradeBackground, down as downgradeBackground } from '../src/database/migrations/066_assistant_background_20261128.js';
import { up as upgradeResponseMode, down as downgradeResponseMode } from '../src/database/migrations/069_assistant_response_mode_20261130.js';
import { up as upgradeRecovery, down as downgradeRecovery } from '../src/database/migrations/070_assistant_recovery_budget_20261130.js';
import { up as upgradeExecution } from '../src/database/migrations/103_assistant_execution_20261225.js';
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
  await upgradeResponseMode(db);
  await upgradeRecovery(db);
  await upgradeExecution(db);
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

test('response mode migration backfills old turns and enforces default, non-null and allowed values', async () => {
  const session = await repository.createSession();
  await db.transaction().execute(async tx => {
    await downgradeResponseMode(tx);
    const legacy = await sql<{ id: bigint }>`insert into assistant_turns
      (session_id, client_message_id, expected_revision, input_text, status, deadline_at)
      values (${session.sessionId}::uuid, ${randomUUID()}::uuid, 0, 'legacy original', 'cancelled', now())
      returning id`.execute(tx);
    await upgradeResponseMode(tx);
    const row = await tx.selectFrom('assistant_turns').selectAll().where('id', '=', legacy.rows[0]!.id).executeTakeFirstOrThrow();
    assert.equal(row.response_mode, 'assistant');
    assert.equal(row.input_text, 'legacy original');
    assert.deepEqual(row.background, []);
    const inserted = await sql<{ response_mode: string }>`insert into assistant_turns
      (session_id, client_message_id, expected_revision, input_text, status, deadline_at)
      values (${session.sessionId}::uuid, ${randomUUID()}::uuid, 0, 'new default', 'cancelled', now())
      returning response_mode`.execute(tx);
    assert.equal(inserted.rows[0]!.response_mode, 'assistant');
    await sql`update assistant_turns set response_mode = 'chat' where id = ${row.id}`.execute(tx);
    assert.equal((await tx.selectFrom('assistant_turns').select('response_mode')
      .where('id', '=', row.id).executeTakeFirstOrThrow()).response_mode, 'chat');
    for (const value of ['', 'CHAT', 'system', null]) {
      await sql`savepoint invalid_response_mode`.execute(tx);
      await assert.rejects(sql`update assistant_turns set response_mode = ${value} where id = ${row.id}`.execute(tx),
        value === null ? /null value/u : /assistant_turns_response_mode_check/u);
      await sql`rollback to savepoint invalid_response_mode`.execute(tx);
      await sql`release savepoint invalid_response_mode`.execute(tx);
    }
  });
  await repository.deleteSession(session.sessionId, session.accessToken);
});

for (const responseMode of [undefined, 'assistant', 'chat'] as const) {
  test(`response mode ${responseMode ?? 'default'} persists unchanged through duplicate acceptance and worker context`, async () => {
    const session = await repository.createSession();
    const message = { ...input('Original user message\nwith unchanged context'),
      ...(responseMode === undefined ? {} : { responseMode }) };
    const background = [{ speaker: 'member', text: 'Original background' }];
    const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, message, background);
    const mode = responseMode ?? 'assistant';
    const stored = await db.selectFrom('assistant_turns').selectAll()
      .where('id', '=', BigInt(accepted.snapshot.id)).executeTakeFirstOrThrow();
    assert.equal(stored.response_mode, mode);
    assert.equal(stored.input_text, message.text);
    assert.deepEqual(stored.background, background);
    const repeated = await repository.acceptTurn(session.sessionId, session.accessToken,
      { ...message, responseMode: mode }, background);
    assert.equal(repeated.created, false);
    assert.deepEqual(repeated.snapshot, accepted.snapshot);
    if (mode === 'assistant') {
      const { responseMode: _mode, ...withoutMode } = { ...message, responseMode: mode };
      assert.equal((await repository.acceptTurn(session.sessionId, session.accessToken, withoutMode, background)).created, false);
    }
    await assert.rejects(repository.acceptTurn(session.sessionId, session.accessToken,
      { ...message, responseMode: mode === 'assistant' ? 'chat' : 'assistant' }, background),
    error => Reflect.get(error as object, 'code') === 'ASSISTANT_REVISION_CONFLICT');
    if (mode === 'chat') {
      const { responseMode: _mode, ...withoutMode } = message;
      await assert.rejects(repository.acceptTurn(session.sessionId, session.accessToken, withoutMode, background),
        error => Reflect.get(error as object, 'code') === 'ASSISTANT_REVISION_CONFLICT');
    }
    const claim = await claimTurn(accepted.snapshot.id);
    const context = await repository.readTurnContext(accepted.snapshot.id, claim.claimed_by, String(claim.row.claim_token));
    assert.equal(context.responseMode, mode);
    assert.equal(context.snapshot.inputText, message.text);
    assert.deepEqual(context.background, background);
    assert.deepEqual(context.needs, emptyShoppingNeeds());
    assert.equal(Object.hasOwn(context.snapshot, 'responseMode'), false);
    assert.equal((await db.selectFrom('assistant_turns').select('id').where('session_id', '=', session.sessionId).execute()).length, 1);
    assert.deepEqual(validateSessionSnapshot(await repository.readSession(session.sessionId, session.accessToken)).needs,
      emptyShoppingNeeds());
    await repository.deleteSession(session.sessionId, session.accessToken);
  });
}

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

test('six physical requests succeed and a seventh cannot pass repository or database limits', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
  const claim = await claimTurn(accepted.snapshot.id);
  const args = [claim.id.toString(), claim.claimed_by, String(claim.row.claim_token)] as const;
  assert.equal(ASSISTANT_LIMITS.requestsMax, 4);
  assert.equal(ASSISTANT_LIMITS.recoveryRequestsMax, 2);
  for (let step = 0; step < 6; step++) {
    await repository.reserveModelRequest(...args, 'mock');
    await assert.rejects(repository.reserveModelRequest(...args, 'mock'));
    await repository.finishModelRequest(...args, null);
  }
  await assert.rejects(repository.reserveModelRequest(...args, 'mock'));
  await assert.rejects(sql`update assistant_turns set requests_started = 7 where id = ${claim.id}`.execute(db),
    /assistant_turns_requests_started_check/u);
  await assert.rejects(db.transaction().execute(tx => downgradeRecovery(tx)),
    /assistant_turns_requests_started_check/u);
  await assert.rejects(db.transaction().execute(tx => downgradeSteps(tx)));
  const stored = await db.selectFrom('assistant_turns').selectAll().where('id', '=', claim.id).executeTakeFirstOrThrow();
  assert.equal(stored.requests_started, 6);
  assert.deepEqual(stored.usage, Array(6).fill(null));
  assert.equal(stored.reply, null);
  assert.equal(stored.request_in_flight, false);
  await repository.completeTurn({ turnId: args[0], workerId: args[1], claimToken: args[2], expectedRevision: 0, reply: reply() });
  assert.equal((await repository.readSession(session.sessionId, session.accessToken)).revision, 1);
  await repository.deleteSession(session.sessionId, session.accessToken);
  await downgradeRecovery(db);
  await downgradeSteps(db);
  await upgradeSteps(db);
  await upgradeRecovery(db);
});

for (const count of [5, 6]) {
  test(`recovery migration downgrade preserves a completed turn with ${count} physical requests`, async () => {
    const session = await repository.createSession();
    const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input());
    const claim = await claimTurn(accepted.snapshot.id);
    const args = [claim.id.toString(), claim.claimed_by, String(claim.row.claim_token)] as const;
    for (let index = 0; index < count; index++) {
      await repository.reserveModelRequest(...args, 'mock');
      await repository.finishModelRequest(...args, { promptTokens: index + 1, completionTokens: 1, totalTokens: index + 2 });
    }
    await repository.completeTurn({ turnId: args[0], workerId: args[1], claimToken: args[2], expectedRevision: 0, reply: reply() });
    const before = await db.selectFrom('assistant_turns').select(['requests_started', 'usage', 'reply', 'status'])
      .where('id', '=', claim.id).executeTakeFirstOrThrow();
    assert.equal(before.requests_started, count);
    assert.equal(before.status, 'succeeded');
    await assert.rejects(db.transaction().execute(tx => downgradeRecovery(tx)), /assistant_turns_requests_started_check/u);
    const after = await db.selectFrom('assistant_turns').select(['requests_started', 'usage', 'reply', 'status'])
      .where('id', '=', claim.id).executeTakeFirstOrThrow();
    assert.deepEqual(after, before);
    await assert.rejects(sql`update assistant_turns set requests_started = 7 where id = ${claim.id}`.execute(db),
      /assistant_turns_requests_started_check/u);
    await repository.deleteSession(session.sessionId, session.accessToken);
  });
}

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

test('same-question recovery only flags the last failed invalid response in this session', async () => {
  for (const [text, code, expected] of [['同题', 'MODEL_INVALID_RESPONSE', true], ['换题', 'MODEL_INVALID_RESPONSE', false],
    ['同题', 'MODEL_UNAVAILABLE', false]] as const) {
    const session = await repository.createSession();
    await sql`insert into assistant_turns (session_id,client_message_id,expected_revision,input_text,status,phase,error_code,deadline_at)
      values (${session.sessionId}::uuid,gen_random_uuid(),0,'同题','failed','explaining',${code},now())`.execute(db);
    const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input(text));
    const claim = await claimTurn(accepted.snapshot.id);
    const context = await repository.readTurnContext(accepted.snapshot.id, claim.claimed_by, String(claim.row.claim_token));
    assert.equal(context.repeatedInvalid, expected);
    assert.deepEqual(context.history, []);
    await repository.deleteSession(session.sessionId, session.accessToken);
  }
});

test('history window preserves its preceding needs without exposing another historical message', async () => {
  const session = await repository.createSession();
  const product = 'ChatGPT Plus';
  for (let index = 0; index < 7; index++) {
    const saved = { ...reply(), needs: { ...emptyShoppingNeeds(), product: index ? null : product } };
    const text = index === 0 ? 'hidden earlier message' : index === 1 ? `取消${product}的商品限定` : '聊一下';
    await sql`insert into assistant_turns
      (session_id,client_message_id,expected_revision,input_text,status,phase,reply,deadline_at)
      values (${session.sessionId}::uuid,gen_random_uuid(),${index},${text},'succeeded','explaining',
        ${JSON.stringify(saved)}::jsonb,now())`.execute(db);
  }
  await db.updateTable('assistant_sessions').set({ revision: 7 }).where('id', '=', session.sessionId).execute();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, { ...input('找便宜的'), expectedRevision: 7 });
  const claim = await claimTurn(accepted.snapshot.id);
  const context = await repository.readTurnContext(accepted.snapshot.id, claim.claimed_by, String(claim.row.claim_token));
  assert.equal(context.history.length, 6);
  assert.equal(context.history[0]!.text, `取消${product}的商品限定`);
  assert.equal(context.historyBaseNeeds?.product, product);
  assert.doesNotMatch(JSON.stringify(context.history), /hidden earlier message/u);
  await repository.deleteSession(session.sessionId, session.accessToken);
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
  await repository.recordIssue(accepted.snapshot.id, claim.claimed_by, String(claim.row.claim_token), 'consultation_schema', true);
  finalReply.needs.preferences = ['lower_price'];
  const completion = { turnId: claim.id.toString(), workerId: claim.claimed_by, claimToken: String(claim.row.claim_token), expectedRevision: 0, reply: finalReply };
  await repository.completeTurn(completion);
  await repository.completeTurn(completion);
  const stored = await repository.readSession(session.sessionId, session.accessToken);
  assert.equal(stored.revision, 1);
  assert.deepEqual(stored.needs.preferences, ['lower_price']);
  assert.deepEqual(stored.turns[0]?.reply, finalReply);
  assert.deepEqual(stored.turns[0]?.steps?.map(event => event.step), ['queued', 'planning', 'fallback', 'succeeded']);
  assert.doesNotMatch(JSON.stringify(stored), /consultation_schema/u);
  assert.equal(stored.turns[0]?.received, false);
  await assert.rejects(repository.acknowledgeTurn(session.sessionId, accepted.snapshot.id, 'wrong'));
  await repository.acknowledgeTurn(session.sessionId, accepted.snapshot.id, session.accessToken);
  await repository.acknowledgeTurn(session.sessionId, accepted.snapshot.id, session.accessToken);
  assert.equal((await repository.readTurn(session.sessionId, accepted.snapshot.id, session.accessToken)).received, true);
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
  const row = await db.selectFrom('assistant_turns').select(['request_in_flight', 'requests_started', 'execution'])
    .where('id', '=', claim.id).executeTakeFirstOrThrow();
  assert.match(JSON.stringify(row.execution), /understanding_fields/u);
  assert.doesNotMatch(JSON.stringify(stored), /understanding_fields/u);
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
  let modelRequests = 0;
  const model = createStreamingCall({ AI_BASE_URL: 'http://model.invalid/v1', AI_API_KEY: 'local-mock' }, async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    const prompt = JSON.parse(request.messages.at(-2).content);
    assert.equal(request.stream, true);
    assert.equal(++modelRequests, prompt.review ? 2 : 1);
    if (prompt.review) {
      assert.deepEqual(request.response_format, { type: 'json_object' });
      assert.equal(prompt.review.draft, understanding.question);
      assert.deepEqual(prompt.review.draftOptions, understanding.options);
      const pending = await repository.readSession(session.sessionId, session.accessToken);
      assert.equal(pending.revision, 0);
      assert.equal(pending.turns[0]?.reply, null);
      assert.deepEqual(pending.needs, emptyShoppingNeeds());
    }
    const content = JSON.stringify(prompt.review ? { supported: true, feedback: '', correction: null } : understanding);
    return new Response(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const service = new AssistantService(repository, {} as CatalogService, model, 'mock');
  await service.runTurn(claim, new AbortController().signal);
  const stored = validateSessionSnapshot(await repository.readSession(session.sessionId, session.accessToken));
  assert.equal(stored.revision, 1);
  assert.equal(stored.turns[0]?.status, 'succeeded');
  assert.equal(stored.turns[0]?.reply?.kind, 'question');
  assert.ok(stored.turns[0]?.reply?.options.includes('Claude'));
  assert.deepEqual(stored.needs, emptyShoppingNeeds());
  const row = await db.selectFrom('assistant_turns').select(['request_in_flight', 'requests_started', 'usage'])
    .where('id', '=', claim.id).executeTakeFirstOrThrow();
  assert.equal(row.request_in_flight, false);
  assert.equal(Number(row.requests_started), 2);
  assert.equal(modelRequests, 2);
  assert.deepEqual(row.usage, [
    { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
  ]);
  await jobs.complete('assistant_turn', claim.id, claim.claimed_by);
  const next = await repository.acceptTurn(session.sessionId, session.accessToken, { ...input('Claude'), expectedRevision: 1 });
  const nextClaim = await claimTurn(next.snapshot.id);
  const context = await repository.readTurnContext(next.snapshot.id, nextClaim.claimed_by, String(nextClaim.row.claim_token));
  assert.equal(context.history[0]?.text, '读论文');
  assert.equal(context.history[0]?.reply.kind, 'question');
  await repository.cancelTurn(session.sessionId, next.snapshot.id, session.accessToken);
});

test('recovered length keeps separate failure usage and commits only the independently approved reply', async () => {
  const session = await repository.createSession();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, input('读论文'));
  const claim = await claimTurn(accepted.snapshot.id);
  const understanding = { intent: 'clarify', patch: {}, evidence: [],
    question: '你想了解哪个平台或套餐？', options: ['Claude'] };
  let requests = 0;
  const failedUsage = { promptTokens: 10, completionTokens: 8192, totalTokens: 8202 };
  const model = createStreamingCall({ AI_BASE_URL: 'http://model.invalid/v1', AI_API_KEY: 'local-mock' }, async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    const prompt = JSON.parse(request.messages.at(-2).content);
    const attempt = ++requests;
    assert.ok(attempt <= 3);
    assert.equal(request.stream, true);
    assert.equal(request.max_tokens, attempt === 2 ? 16384 : 8192);
    assert.equal(Boolean(prompt.review), attempt === 3);
    const pending = await repository.readSession(session.sessionId, session.accessToken);
    assert.equal(pending.revision, 0);
    assert.equal(pending.turns[0]?.reply, null);
    assert.deepEqual(pending.needs, emptyShoppingNeeds());
    if (attempt === 2) {
      const row = await db.selectFrom('assistant_turns').select(['requests_started', 'request_in_flight', 'usage'])
        .where('id', '=', claim.id).executeTakeFirstOrThrow();
      assert.equal(row.requests_started, 2);
      assert.equal(row.request_in_flight, true);
      assert.deepEqual(row.usage, [failedUsage]);
    }
    const content = attempt === 1 ? '' : JSON.stringify(prompt.review
      ? { supported: true, feedback: '', correction: null } : understanding);
    return new Response(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content }, finish_reason: attempt === 1 ? 'length' : 'stop' }],
      usage: attempt === 1 ? { prompt_tokens: 10, completion_tokens: 8192, total_tokens: 8202 }
        : { prompt_tokens: attempt, completion_tokens: 1, total_tokens: attempt + 1 },
    })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  await new AssistantService(repository, {} as CatalogService, model, 'mock').runTurn(claim, new AbortController().signal);
  const row = await db.selectFrom('assistant_turns').selectAll().where('id', '=', claim.id).executeTakeFirstOrThrow();
  assert.equal(requests, 3);
  assert.equal(row.requests_started, 3);
  assert.equal(row.request_in_flight, false);
  assert.equal(row.status, 'succeeded');
  assert.deepEqual(row.usage, [
    failedUsage, { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
    { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
  ]);
  const stored = await repository.readSession(session.sessionId, session.accessToken);
  assert.equal(stored.revision, 1);
  assert.equal(stored.turns[0]?.reply?.text, understanding.question);
  await repository.deleteSession(session.sessionId, session.accessToken);
});

test('price enquiry commits its reply without persisting temporary query conditions', async () => {
  const session = await repository.createSession();
  const needs = { ...emptyShoppingNeeds(), product: 'Claude Pro', platform: 'anthropic',
    requiredTags: [{ name: 'duration', value: 30 }] };
  await db.updateTable('assistant_sessions').set({ needs: jsonb(needs) })
    .where('id', '=', session.sessionId).execute();
  const accepted = await repository.acceptTurn(session.sessionId, session.accessToken, {
    ...input('年卡呢'), responseMode: 'chat',
  });
  const claim = await claimTurn(accepted.snapshot.id);
  const plan = { intent: 'quote', patch: { requiredTags: [{ name: 'duration', value: 365 }] },
    evidence: [{ field: 'requiredTags', quote: '年卡' }], question: null, options: [] };
  let calls = 0;
  const model = createStreamingCall({ AI_BASE_URL: 'http://model.invalid/v1', AI_API_KEY: 'local-mock' }, async () => {
    assert.equal(++calls, 1);
    assert.deepEqual((await repository.readSession(session.sessionId, session.accessToken)).needs, needs);
    return new Response(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: JSON.stringify(plan) }, finish_reason: 'stop' }],
    })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const catalog = { resolvePublicProductIdentities: async () => [], getProducts: async () => ({ items: [] }) };
  await new AssistantService(repository, catalog as unknown as CatalogService, model, 'mock')
    .runTurn(claim, new AbortController().signal);
  const stored = await repository.readSession(session.sessionId, session.accessToken);
  assert.equal(stored.revision, 1);
  assert.equal(stored.turns[0]?.status, 'succeeded');
  assert.equal(stored.turns[0]?.reply?.kind, 'no_match');
  assert.deepEqual(stored.needs, needs);
  assert.deepEqual(stored.turns[0]?.reply?.needs, needs);
  await repository.deleteSession(session.sessionId, session.accessToken);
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
