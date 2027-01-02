import assert from 'node:assert/strict';
import test from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { AdminRepository } from '../src/admin/admin.repository.js';
import { decodeIdCursor, encodeIdCursor } from '../src/common/pagination.js';
import type { DatabaseSchema } from '../src/database/types.js';

function fixture(rows: Record<string, unknown>[]) {
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<any> {
      return { executeQuery: async (query: CompiledQuery) => {
        queries.push(query);
        if (query.sql.includes('from "offers"')) return { rows: [{ product_id: 11n, price: '15.50', currency: 'CNY' }] };
        return { rows };
      } };
    }
  }
  const database = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  return { database, queries };
}

test('product numbered pages reuse a narrow materialized filter scope for exact counts and page IDs', async () => {
  const f = fixture([{ id: 11n, _total: '53' }]);
  try {
    const page = await new AdminRepository(f.database).listProducts({
      page: 2, limit: 10, shopId: 7n, standardProductId: 9n,
      keyword: 'sale_%', standardized: false, deleted: true, cursor: encodeIdCursor(3n),
    });
    assert.deepEqual(page, { items: [{ id: 11n, latest_price: '15.50', latest_currency: 'CNY' }], total: 53, page: 2, pageSize: 10 });
    assert.equal(f.queries.length, 2);
    assert.deepEqual(f.queries[1]!.parameters, [11n]);
    const { sql, parameters } = f.queries[0]!;
    assert.match(sql, /with "product_scope" as materialized \(select "products"\."id" from "products"/u);
    const scope = sql.slice(0, sql.indexOf('), "product_page"'));
    assert.doesNotMatch(scope, /join "shops"/u);
    assert.ok(!scope.includes('source_data'));
    assert.ok(!scope.includes('jsonb_agg'));
    assert.match(scope, /"products"\."deleted_at" is not null/u);
    assert.match(scope, /"products"\."shop_id"\s*=/u);
    assert.match(scope, /member\.standard_product_id\s*=/u);
    assert.match(scope, /not exists \(select 1 from standard_product_members assignment/u);
    assert.match(scope, /assignment\.publication_state = 'published'/u);
    assert.match(scope, /standard\.verification_state = 'verified'/u);
    assert.match(scope, /"products"\."id" > /u);
    assert.match(sql, /select count\(\*\) as "_total" from "product_scope"/u);
    assert.match(sql, /"product_page" as \(select "id" from "product_scope" order by "id" asc limit .* offset/u);
    assert.ok(!sql.includes('count(*) over'));
    assert.ok(parameters.includes('%sale\\_\\%%'));
  } finally { await f.database.destroy(); }
});

for (const total of [0, 53]) {
  test(`an empty product page preserves total ${total} without a second eligibility query`, async () => {
    const f = fixture([{ id: null, _total: String(total) }]);
    try {
      const page = await new AdminRepository(f.database).listProducts({ page: 100, limit: 20 });
      assert.deepEqual(page, { items: [], total, page: 100, pageSize: 20 });
      assert.equal(f.queries.length, 1);
      assert.match(f.queries[0]!.sql, /"product_scope" as not materialized/u);
    } finally { await f.database.destroy(); }
  });
}

test('product cursor pagination retains ascending IDs and does not count the entire scope', async () => {
  const f = fixture([{ id: 11n }, { id: 12n }, { id: 13n }]);
  try {
    const page = await new AdminRepository(f.database).listProducts({ cursor: encodeIdCursor(10n), limit: 2 });
    assert.deepEqual(page.items.map(row => row.id), [11n, 12n]);
    assert.equal(decodeIdCursor(page.nextCursor!), 12n);
    assert.equal(page.total, undefined);
    assert.ok(!f.queries[0]!.sql.includes('count(*)'));
    assert.match(f.queries[0]!.sql, /order by "products"\."id" asc limit/u);
  } finally { await f.database.destroy(); }
});

test('pending pages share eligibility and reasons with exact queue statistics', async () => {
  const f = fixture([]);
  try {
    await new AdminRepository(f.database).listProducts({ pending: true, page: 1, limit: 20 });
    assert.equal(f.queries[0]!.sql, 'set local jit = off');
    assert.equal(f.queries.length, 2);
    const query = f.queries[1]!.sql;
    assert.equal(query.match(/from product_identity_results result/gu)?.length, 1);
    assert.match(query, /"product_scope" as materialized/u);
    assert.match(query, /null as "standardization_outcome"/u);
    assert.match(query, /"queue_states" as materialized/u);
    assert.match(query, /as "_processing_stats"/u);
  } finally { await f.database.destroy(); }
});

test('reason filtering and queue counts do not materialize response citations for every product', async () => {
  const f = fixture([]);
  try {
    await new AdminRepository(f.database).listProducts({ pending: true, processingReason: 'invalid_response', page: 1, limit: 10 });
    const page = f.queries.find(q => q.sql.includes('"product_scope"'))!.sql;
    const scope = page.slice(0, page.indexOf('), "product_page"'));
    const stats = f.queries.find(q => q.sql.includes('"queue_states"'))!.sql;
    assert.doesNotMatch(scope, /'evidence'\s*,\s*r\.evidence/u);
    assert.doesNotMatch(stats, /'evidence'\s*,\s*r\.evidence/u);
    assert.equal(f.queries.filter(q => q.sql.includes('"queue_states"')).length, 1);
    assert.match(page, /from "queue_states"/u);
  } finally { await f.database.destroy(); }
});

test('pending eligibility exposes anti joins and queue reasons join history once by product', async () => {
  const f = fixture([]);
  try {
    await new AdminRepository(f.database).listProducts({ pending: true, page: 1, limit: 20 });
    const page = f.queries.find(q => q.sql.includes('"product_scope"'))!.sql;
    const scope = page.slice(0, page.indexOf('), "product_page"'));
    assert.doesNotMatch(scope, /case when exists \(select 1 from standard_product_members assignment/u);
    assert.match(scope, /not exists \(select 1 from standard_product_members assignment/u);
    const stats = f.queries.find(q => q.sql.includes('"queue_states"'))!.sql;
    assert.match(stats, /left join "queue_results" as "r" on "r"\."product_id" = "p"\."id"/u);
    assert.doesNotMatch(stats, /select \* from queue_lost_results where product_id=p.id/u);
    const candidates = stats.slice(0, stats.indexOf('), "queue_scope"'));
    assert.doesNotMatch(candidates, /from product_identity_results/u,
      'published products must be removed before probing current relay results');
    assert.match(stats, /scoped_results as materialized/u,
      'result policy and member versions must be joined after restricting history to the queue');
    assert.match(stats, /join lateral\(select prompt_version,rule_version,pipeline_versions,content_version,fingerprint,standardization_revision from product_ai_context/u);
    assert.match(stats, /where job_id=result.job_id and product_id=result.product_id offset 0/u,
      'bounded queue history must not trigger full scans of historical jobs and members');
  } finally { await f.database.destroy(); }
});
