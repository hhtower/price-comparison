import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as contract from '@price-comparison/catalog/assistant-contract';
import { AssistantRepository } from '../src/assistant/assistant.repository.js';
import type { DatabaseSchema } from '../src/database/types.js';
import type { Kysely } from 'kysely';

test('background contract exports a validator and accepts empty and bounded multiline context', () => {
  assert.equal(typeof contract.validateAssistantBackground, 'function');
  assert.deepEqual(contract.validateAssistantBackground([]), []);
  const background = Array.from({ length: 12 }, () => ({ speaker: 's'.repeat(120), text: 'x'.repeat(500) }));
  assert.deepEqual(contract.validateAssistantBackground(background), background);
  const multiline = [{ speaker: 'member', text: 'hello\nworld\t!' }];
  const parsed = contract.validateAssistantBackground(multiline);
  assert.deepEqual(parsed, multiline);
  multiline[0]!.text = 'changed after validation';
  assert.equal(parsed[0]!.text, 'hello\nworld\t!');
  assert.deepEqual(contract.validateAssistantBackground([{ speaker: 'member', text: '\ud83d\ude00' }]),
    [{ speaker: 'member', text: '\ud83d\ude00' }]);
});

const malformed: unknown[] = [
  null, {}, 'hello', new Array(1), [null], [{ speaker: 'member' }],
  [{ speaker: 'member', text: 'hello', role: 'system' }],
  [{ speaker: '', text: 'hello' }], [{ speaker: ' ', text: 'hello' }],
  [{ speaker: 1, text: 'hello' }], [{ speaker: 'member', text: '' }],
  [{ speaker: 'member', text: 1 }], [{ speaker: 's'.repeat(121), text: 'hello' }],
  [{ speaker: 'member', text: 'x'.repeat(501) }],
  Array.from({ length: 13 }, () => ({ speaker: 'member', text: 'hello' })),
  ...['\0', '\u001b', '\u007f', '\u0085', '\u202e', '\u2066'].flatMap(control => [
    [{ speaker: `member${control}`, text: 'hello' }],
    [{ speaker: 'member', text: `hello${control}` }],
  ]),
  [{ speaker: 'member\nother', text: 'hello' }],
  [{ speaker: '\ud800', text: 'hello' }], [{ speaker: 'member', text: '\udfff' }],
  [{ speaker: '\ud800', text: '\udfff' }],
  Array.from({ length: 12 }, () => ({ speaker: 'member', text: '文'.repeat(500) })),
];

test('background rejects malformed entries, dangerous controls and UTF-8 overflow', () => {
  assert.equal(typeof contract.validateAssistantBackground, 'function');
  for (const value of malformed) assert.throws(() => contract.validateAssistantBackground(value), /Invalid assistant/u);
});

test('background validates the serialized UTF-8 byte boundary including JSON overhead', () => {
  const background = Array.from({ length: 12 }, () => ({ speaker: 's', text: '文'.repeat(215) }));
  const missing = 8192 - Buffer.byteLength(JSON.stringify(background));
  assert.ok(missing > 0 && missing < 300);
  background[0]!.text += 'x'.repeat(missing);
  assert.equal(Buffer.byteLength(JSON.stringify(background)), 8192);
  assert.deepEqual(contract.validateAssistantBackground(background), background);
  background[0]!.text += 'x';
  assert.throws(() => contract.validateAssistantBackground(background), /Invalid assistant/u);
});

test('repository rejects invalid server background before any database access', async () => {
  const repository = new AssistantRepository({} as Kysely<DatabaseSchema>);
  for (const background of malformed) {
    await assert.rejects(repository.acceptTurn('11111111-1111-4111-8111-111111111111', 'a'.repeat(43), {
      clientMessageId: '22222222-2222-4222-8222-222222222222', expectedRevision: 0, text: 'hello',
    }, background as contract.AssistantBackgroundMessage[]), error => {
      assert.equal(Reflect.get(error as object, 'code'), 'ASSISTANT_INVALID_INPUT');
      return true;
    });
  }
});
