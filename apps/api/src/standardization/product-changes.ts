import { sql, type Transaction } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';

export async function notifyProductChanges(transaction: Transaction<DatabaseSchema>, ids: readonly bigint[]) {
  for (let start = 0; start < ids.length; start += 256) {
    await sql`select pg_notify('product_evidence_changed', ${ids.slice(start, start + 256).join(',')})`.execute(transaction);
  }
}
