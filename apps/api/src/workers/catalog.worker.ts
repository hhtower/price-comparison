import '../config/env.js';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import { createPostgresPool } from '../database/database.providers.js';
import type { DatabaseSchema } from '../database/types.js';
import { publishNextCatalogChange } from '../catalog/catalog-projection.js';

export async function runCatalogWorker(publish: (oldestFirst: boolean) => Promise<boolean>, signal: AbortSignal,
  logger: Pick<Console, 'error'> = console): Promise<void> {
  let published = 0;
  while (!signal.aborted) {
    let delay = 1000;
    try {
      if (await publish(published % 4 === 3)) {
        published++;
        continue;
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === '40001') delay = 100;
      else { logger.error('catalog.projection_failed'); delay = 5000; }
    }
    await setTimeout(delay, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
  }
}

async function main() {
  const database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: createPostgresPool() }) });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await runCatalogWorker(oldestFirst => publishNextCatalogChange(database, Date.now(), undefined, oldestFirst), controller.signal); }
  finally { await database.destroy(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) void main();
