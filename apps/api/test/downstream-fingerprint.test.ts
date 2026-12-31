import assert from 'node:assert/strict';
import test from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, InsertQueryNode, ValuesNode, ValueNode, type CompiledQuery } from 'kysely';
import { productFingerprint } from '../src/ai/ai.repository.js';
import { recordManualDecisions } from '../src/standardization/decision-history.js';
import type { DatabaseSchema, JsonValue } from '../src/database/types.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';

const source = {
  name: 'ChatGPT Free', source_name: 'ChatGPT Free', source_description: '', spec: 'monthly',
  source_category: '', source_data: {} as Record<string, JsonValue>,
};
const fingerprint = (p: typeof source) => productContentFingerprint({
  name: p.source_name || p.name, description: p.source_description || undefined,
  spec: p.spec, sourceCategory: p.source_category, sourceData: p.source_data,
});
const product = (id: bigint, overrides: Partial<typeof source> = {}) => ({
  id, ...source, ...overrides,
  content_fingerprint: fingerprint({ ...source, ...overrides }), content_version: 1n, standardization_revision: 0n,
  standardization_locked: false, deleted_at: null, enabled: true, shop_deleted_at: null,
  standard_product_id: 9n, published: true, ai_membership: false, human: false, manual: false,
  shop_url: 'https://shop.invalid', shop_protocol: 'test', shop_platform: 'test',
});

function fixture(products = [product(1n)], manual: unknown[] = []) {
  const queries: CompiledQuery[] = [];
  const inserts = new Map<string, Record<string, unknown>[]>();
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<any> {
      return { executeQuery: async (query: CompiledQuery) => {
        queries.push(query);
        const node = query.query;
        if (InsertQueryNode.is(node) && node.values && ValuesNode.is(node.values)) {
          const table = query.sql.match(/^insert into "([^"]+)"/)![1]!;
          const rows = node.values.values.map(row => Object.fromEntries(node.columns!.map((column, index) => [
            column.column.name, row.kind === 'PrimitiveValueListNode' ? row.values[index]
              : row.values[index] && ValueNode.is(row.values[index]) ? row.values[index].value : undefined,
          ])));
          inserts.set(table, [...inserts.get(table) ?? [], ...rows]);
        }
        if (query.sql.trimStart().startsWith('select')) {
          if (query.sql.includes('from "product_standardization_decisions"')) return { rows: manual };
          if (query.sql.includes('from "products"')) return { rows: products };
        }
        return { rows: [], numAffectedRows: 1n };
      } };
    }
  }
  const db = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  return { db, queries, inserts };
}

test('downstream fingerprint uses the stored source hash despite processed evidence changes', () => {
  const original = product(1n);
  const processed = { ...original, name: 'Processed title', spec: 'annual', source_data: { model: 'processed' } };
  assert.equal(productFingerprint(original), original.content_fingerprint);
  assert.equal(productFingerprint(processed), original.content_fingerprint);
});

test('manual review records the stored source hash without rewriting products hash', async () => {
  const f = fixture();
  await recordManualDecisions(f.db, [1n], { action: 'exclude', standardProductId: null, reason: 'reviewed' });
  assert.equal(f.inserts.get('product_standardization_decisions')?.[0]?.content_fingerprint, product(1n).content_fingerprint);
  const updates = f.queries.filter(query => query.sql.startsWith('update "products"'));
  assert.equal(updates.length, 1);
  assert.ok(!updates[0]!.sql.includes('content_fingerprint'));
});
