import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery, type DatabaseConnection, type QueryResult,
} from 'kysely';
import type { DatabaseSchema } from '../src/database/types.js';
import { JobsRepository } from '../src/jobs/jobs.repository.js';

function fixture(batch: Record<string, unknown>) {
  const queries: CompiledQuery[] = [];
  class Driver extends DummyDriver {
    async acquireConnection(): Promise<DatabaseConnection> {
      return {
        async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
          queries.push(query);
          const rows = query.sql.startsWith('select')
            ? [batch]
            : [];
          return { rows: rows as R[], numAffectedRows: 1n };
        },
        async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> { throw new Error('unexpected stream'); },
      };
    }
  }
  const database = new Kysely<DatabaseSchema>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  return { database, repository: new JobsRepository(database), queries };
}

const running = () => ({
  id: 1n, job_id: 10n, status: 'running', step: 'publish', claimed_by: 'worker',
  claim_token: 'new-claim', lease_until: new Date(Date.now() + 60_000),
  request_budget_used: 0, request_budget_limit: 2, confirmed_requests: 0, unknown_requests: 0,
});

test('fetch transitions fence SQL writes with the supplied claim token', async t => {
  const kind = 'fetch_run';
  for (const action of ['heartbeat', 'complete', 'fail', 'requeue']) {
    for (const token of ['old-claim', 'new-claim', undefined]) {
      await t.test(`${kind} ${action}: ${token}`, async () => {
        const { database, repository, queries } = fixture(running());
        try {
          if (action === 'heartbeat') await repository.heartbeat(kind, 1n, 'worker', 1000, token);
          else if (action === 'complete') await repository.complete(kind, 1n, 'worker', token);
          else if (action === 'fail') await repository.fail(kind, 1n, 'worker', 'failed', { claimToken: token });
          else await repository.requeue(kind, 1n, 'worker', 0, token);
          const update = queries.find(query => query.sql.trimStart().startsWith('update'))!;
          const predicate = update.sql.split('where')[1]!;
          const tokenParameter = /"?claim_token"? = \$(\d+)/.exec(predicate);
          assert.ok(tokenParameter, `${kind} ${action} must fence the write`);
          assert.equal(update.parameters[Number(tokenParameter[1]) - 1], token ?? '');
        } finally { await database.destroy(); }
      });
    }
  }
});
