import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely';
import type { DatabaseSchema } from '../src/database/types.js';
import { IDENTITY_POLICY_VERSION } from '../src/standardization/identity-policy.js';
import { recordCandidateCatalogChanges } from '../src/catalog/catalog-version.repository.js';

type QueryResult = { rows?: unknown[]; numAffectedRows?: bigint };

function fixture(execute: (query: CompiledQuery) => QueryResult | Promise<QueryResult>) {
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<any> {
      return {
        executeQuery: async (query: CompiledQuery) => {
          queries.push(query);
          if (query.sql.includes('as member_names')) return { rows: [], numAffectedRows: 1n };
          const result = await execute(query);

          return { rows: result.rows ?? [], numAffectedRows: result.numAffectedRows ?? 1n };
        },
      };
    }
  }
  const db = new Kysely<DatabaseSchema>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new Driver(),
      createIntrospector: database => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, queries };
}


test('candidate catalog changes include approved standards without members and isolate quarantined standards', async () => {
  const f = fixture((query) => {
    if (query.sql.includes('from standard_products sp')) return { rows: [{ standard_product_id: 1n, aliases: ['ChatGPT Plus'], active: true }] };
    if (query.sql.includes('update standardization_catalog_versions')) {
      return { rows: [{ version: 8n, alias_policy_version: IDENTITY_POLICY_VERSION }] };
    }
    if (query.sql.includes('from "standard_products" as "sp"')) {
      return { rows: [
        {
          id: 1n,
          name: 'ChatGPT Plus',
          canonical_family: 'openai',
          canonical_product: 'chatgpt',
          canonical_tier: 'plus',
          catalog_definition: 'ChatGPT Plus subscription',
          verification_state: 'verified',
          has_published_member: true,
        },
        {
          id: 2n,
          name: 'ChatGPT Team',
          canonical_family: 'openai',
          canonical_product: 'chatgpt',
          canonical_tier: 'team',
          catalog_definition: 'ChatGPT Team subscription',
          verification_state: 'verified',
          has_published_member: false,
        },
        {
          id: 3n,
          canonical_family: 'openai',
          canonical_product: 'chatgpt',
          canonical_tier: 'pro',
          catalog_definition: 'ChatGPT Pro subscription',
          verification_state: 'quarantined',
          has_published_member: true,
        },
      ] };
    }
    return {};
  });

  const result = await recordCandidateCatalogChanges(
    f.db,
    [3n, 1n, 2n, 1n],
    IDENTITY_POLICY_VERSION,
  );

  assert.equal(result.version, 8n);
  assert.equal(result.changeCount, 3);
  const versionUpdate = f.queries.find(query => query.sql.includes('update standardization_catalog_versions'));
  const changeInsert = f.queries.find(query => query.sql.startsWith('insert into "catalog_index_changes"'));
  assert.ok(versionUpdate);
  assert.ok(changeInsert);
  assert.ok(f.queries.indexOf(changeInsert) > f.queries.indexOf(versionUpdate));
  assert.deepEqual(changeInsert.parameters.filter(value => ['upsert', 'delete', 'isolate'].includes(String(value))), ['upsert', 'upsert', 'isolate']);
  const document = changeInsert.parameters.find(value => typeof value === 'string' && value.includes('ChatGPT Plus'));
  assert.deepEqual(JSON.parse(String(document)), {
    id: '1', family: 'openai', product: 'chatgpt', tier: 'plus', displayName: 'ChatGPT Plus', aliases: ['ChatGPT Plus'], definition: 'ChatGPT Plus subscription',
  });
  await f.db.destroy();
});

test('candidate catalog changes refresh both owners when an alias becomes ambiguous', async () => {
  const f = fixture((query) => {
    if (query.sql.includes('from standard_products sp')) return { rows: [
      { standard_product_id: 1n, aliases: ['Shared Plus'], active: true },
      { standard_product_id: 2n, aliases: ['Shared Plus'], active: true },
    ] };
    if (query.sql.includes('update standardization_catalog_versions')) {
      return { rows: [{ version: 9n, alias_policy_version: IDENTITY_POLICY_VERSION }] };
    }
    if (query.sql.includes('from "standard_products" as "sp"')) {
      return { rows: [
        {
          id: 1n,
          name: 'First Plus',
          canonical_family: 'openai',
          canonical_product: 'chatgpt',
          canonical_tier: 'plus',
          catalog_definition: 'ChatGPT Plus subscription',
          verification_state: 'verified',
          has_published_member: true,
        },
        {
          id: 2n,
          name: 'Other Plus',
          canonical_family: 'other',
          canonical_product: 'assistant',
          canonical_tier: 'plus',
          catalog_definition: 'Other Plus subscription',
          verification_state: 'verified',
          has_published_member: true,
        },
      ] };
    }
    return {};
  });

  const result = await recordCandidateCatalogChanges(f.db, [1n], IDENTITY_POLICY_VERSION);

  assert.equal(result.changeCount, 2);
  const insert = f.queries.find(query => query.sql.startsWith('insert into "catalog_index_changes"'));
  assert.ok(insert);
  assert.ok(insert.parameters.includes(1n));
  assert.ok(insert.parameters.includes(2n));
  const documents = insert.parameters
    .filter(value => typeof value === 'string' && value.startsWith('{'))
    .map(value => JSON.parse(String(value)) as { id?: string; aliases?: string[] })
    .filter(value => value.id);
  assert.deepEqual(documents, [
    { id: '1', family: 'openai', product: 'chatgpt', tier: 'plus', displayName: 'First Plus', aliases: [], definition: 'ChatGPT Plus subscription' },
    { id: '2', family: 'other', product: 'assistant', tier: 'plus', displayName: 'Other Plus', aliases: [], definition: 'Other Plus subscription' },
  ]);
  await f.db.destroy();
});
