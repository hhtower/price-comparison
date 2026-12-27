import { sql } from 'kysely';
import type { FetchPolicy } from '../jobs/jobs.repository.js';

export const fetchFields = sql`q.id, q.shop_id, s.url, s.protocol`;

type ActiveTask = { shop_id: bigint; host: string };
type ReadyTask = ActiveTask & { id: bigint; limit: number };

export function selectFetchTasks(candidates: ReadyTask[], running: ActiveTask[], limit: number, _policy?: FetchPolicy): bigint[] {
  const occupied = new Set(running.map(row => row.shop_id));
  const load = new Map<string, number>();
  for (const { host } of running) load.set(host, (load.get(host) ?? 0) + 1);
  const selected: bigint[] = [];
  for (const task of candidates) {
    const count = load.get(task.host) ?? 0;
    if (occupied.has(task.shop_id) || count >= task.limit) continue;
    selected.push(task.id);
    occupied.add(task.shop_id);
    load.set(task.host, count + 1);
    if (selected.length === limit) break;
  }
  return selected;
}
