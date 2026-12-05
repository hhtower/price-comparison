import { sql, type Kysely, type Transaction } from 'kysely';
import { jsonb, type DatabaseSchema } from '../database/types.js';
import { defaultQuotePolicy } from '../catalog/quote-policy.js';
import { settlementPayload, settlementBatchSize } from './settlement-retry.js';
import type { Shop } from '../shops/shops.repository.js';
import { platforms, platformForUrl } from '../platforms/index.js';

function dueSettlements(now: Date, ttlMs: number) {
  const freshAfter = new Date(now.getTime() - ttlMs);
  const refreshBefore = new Date(now.getTime() + Math.min(300_000, Math.floor(ttlMs / 10)));
  const verificationBefore = new Date(refreshBefore.getTime() - ttlMs);
  return sql`o.settlement_refresh_at <= ${refreshBefore} and not o.is_stale and o.stock_available
    and o.captured_at > ${freshAfter} and p.deleted_at is null
    and (o.settlement_price is null or o.settlement_kind = 'estimated' or o.settlement_verified_at <= ${verificationBefore})
    and exists (select 1 from standard_product_members m join standard_products sp on sp.id = m.standard_product_id
      where m.product_id = p.id and m.publication_state = 'published'
        and sp.verification_state = 'verified' and not sp.hidden and sp.merged_into_id is null)
    and not exists (select 1 from offers newer where newer.product_id = p.id
      and (newer.captured_at, newer.id) > (o.captured_at, o.id))`;
}

function settlementPriority(ttlMs: number) {
  return sql`case when o.settlement_kind = 'verified' and o.settlement_price is not null
    then least(o.settlement_refresh_at, o.settlement_verified_at + ${ttlMs} * interval '1 millisecond')
    else o.settlement_refresh_at end`;
}

async function queueShopSettlement(
  tx: Transaction<DatabaseSchema>, shop: Shop, now: Date, ttlMs: number, pendingId?: bigint,
): Promise<boolean> {
  const rows = (await sql<{
    id: bigint; content_version: bigint; content_fingerprint: string;
    offer_id: bigint; price: string; captured_at: Date; settlement_verified_at: Date | null;
  }>`select p.id, p.content_version, p.content_fingerprint, o.id as offer_id, o.price, o.captured_at, o.settlement_verified_at
    from products p join offers o on o.product_id = p.id
    where p.shop_id = ${shop.id} and ${dueSettlements(now, ttlMs)}
    order by ${settlementPriority(ttlMs)}, p.id
    limit ${settlementBatchSize(platformForUrl(shop.url, shop.protocol).id)}`.execute(tx)).rows;
  if (!rows.length) return false;
  const payload = jsonb(settlementPayload(shop, rows));
  if (pendingId !== undefined) {
    await tx.updateTable('fetch_runs').set({ settlement_payload: payload }).where('id', '=', pendingId).execute();
  } else {
    await tx.insertInto('fetch_runs').values({
      shop_id: shop.id, task_type: 'settlement', started_at: now, available_at: now,
      status: 'queued', settlement_payload: payload,
    }).execute();
  }
  await tx.updateTable('offers').set({ settlement_refresh_at: null })
    .where('id', 'in', rows.map(row => row.offer_id)).execute();
  return true;
}

/** 调用方持有店铺锁，最新列表与未执行任务的验价基线必须一同提交。 */
export async function refreshQueuedSettlements(
  tx: Transaction<DatabaseSchema>, shop: Shop, now = new Date(), ttlMs = defaultQuotePolicy().ttlMs,
): Promise<void> {
  const pending = await tx.selectFrom('fetch_runs')
    .select(['id', 'status', 'attempts', 'source_fetch_run_id'])
    .where('shop_id', '=', shop.id).where('task_type', '=', 'settlement')
    .where('status', 'in', ['queued', 'running']).orderBy('available_at').orderBy('id').forUpdate().execute();
  if (!pending.length) return;
  const adapter = platformForUrl(shop.url, shop.protocol);
  const unattempted = adapter.settle && adapter.canVerifySettlement !== false
    ? pending.find(row => row.status === 'queued' && row.attempts === 0n && row.source_fetch_run_id === null) : undefined;
  const retained = unattempted && await queueShopSettlement(tx, shop, now, ttlMs, unattempted.id)
    ? unattempted.id : undefined;
  const obsolete = pending.filter(row => row.id !== retained);
  if (obsolete.length) await tx.updateTable('fetch_runs').set({
    status: 'cancelled', finished_at: sql`now()`, claimed_by: null, claim_token: null, lease_until: null,
  }).where('id', 'in', obsolete.map(row => row.id)).execute();
}

export async function enqueueDueSettlements(
  db: Kysely<DatabaseSchema>, limit = 32, now = new Date(), ttlMs = defaultQuotePolicy().ttlMs,
): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('settlement scheduling limit must be positive');
  const adapters = platforms.filter(adapter => adapter.settle && adapter.canVerifySettlement !== false);
  const protocols = adapters.map(adapter => adapter.id);
  const hosts = adapters.flatMap(adapter => adapter.hosts);
  return db.transaction().setIsolationLevel('read committed').execute(async tx => {
    const shops = (await sql<Shop>`
      select sh.* from shops sh
      join lateral (select min(${settlementPriority(ttlMs)}) as due_at
        from products p join offers o on o.product_id = p.id
        where p.shop_id = sh.id and ${dueSettlements(now, ttlMs)}) due on due.due_at is not null
      where sh.enabled and sh.deleted_at is null and sh.last_error is null
        and (sh.protocol = any(${protocols}::text[]) or (sh.protocol is null
          and lower(split_part(sh.url, '/', 3)) = any(${hosts}::text[])))
        and not exists (select 1 from fetch_runs f where f.shop_id = sh.id
          and ((f.task_type = 'settlement' and f.status in ('queued', 'running'))
            or (f.status = 'running' and f.lease_until > ${now})))
      order by due.due_at, sh.id for no key update of sh skip locked limit ${limit}
    `.execute(tx)).rows;
    let enqueued = 0;
    for (const shop of shops) {
      // Recheck after acquiring the shop lock; another poll may have committed since the selection snapshot.
      const active = await tx.selectFrom('fetch_runs').select('id')
        .where('shop_id', '=', shop.id).where('task_type', '=', 'settlement')
        .where('status', 'in', ['queued', 'running']).executeTakeFirst();
      if (active) continue;
      if (await queueShopSettlement(tx, shop, now, ttlMs)) enqueued++;
    }
    return enqueued;
  });
}
