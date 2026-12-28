import '../config/env.js';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import { createPostgresPool } from '../database/database.providers.js';
import type { DatabaseSchema } from '../database/types.js';
import { publishCatalogBatch, type CatalogQueue } from '../catalog/catalog-projection.js';

export async function runCatalogWorker(publish: (queue: CatalogQueue) => Promise<boolean>, signal: AbortSignal,
  logger: Pick<Console, 'error'> = console): Promise<void> {
  await Promise.all([drain('products'), drain('ratings')]);

  async function drain(queue: CatalogQueue) {
    while (!signal.aborted) {
      let delay = 1000;
      try {
        if (await publish(queue)) continue;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === '40001') delay = 100;
        else {
          logger.error(queue === 'products' ? 'catalog.projection_failed' : 'catalog.rating_failed');
          delay = 5000;
        }
      }
      await setTimeout(delay, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  }
}

async function main() {
  const database = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: createPostgresPool() }) });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { await runCatalogWorker(queue => publishCatalogBatch(database, queue), controller.signal); }
  finally { await database.destroy(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) void main();
