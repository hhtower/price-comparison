import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import * as clocks from '../src/database/migrations/112_offer_clock_projection_20261229.js';
import { publishNextCatalogChange } from '../src/catalog/catalog-projection.js';
import { createPostgresPool } from '../src/database/database.providers.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { buildMembershipFeatures, membershipGroupingFingerprint } from '../src/standardization/membership-classification.js';

describe('catalog sales projection', { skip: !process.env.TEST_DATABASE_URL, concurrency: false }, () => {
  const schema = `sales_projection_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let db: Kysely<DatabaseSchema>;
  let shop: bigint;

  before(async () => {
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: createPostgresPool({
      DATABASE_URL: process.env.TEST_DATABASE_URL, PG_SCHEMA: schema,
    }) }) });
    const migrator = new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema });
    assert.ifError((await migrator.migrateToLatest()).error);
    shop = (await db.insertInto('shops').values({
      name: 'Sales projection', platform: 'test', url: 'https://sales-projection.invalid',
    }).returning('id').executeTakeFirstOrThrow()).id;
  });

  after(async () => {
    await db?.destroy();
    if (admin) {
      await admin.query(`drop schema if exists "${schema}" cascade`);
      await admin.end();
    }
  });

  async function standard() {
    return (await db.insertInto('standard_products').values({
      name: randomUUID(), verification_state: 'verified',
    }).returning('id').executeTakeFirstOrThrow()).id;
  }

  async function product(standardId: bigint, count: number | null, price: string, options: {
    kind?: 'account' | 'rental' | null; stock?: boolean; quantity?: number | null; currency?: string;
  } = {}) {
    const key = randomUUID();
    const row = await db.insertInto('products').values({
      shop_id: shop, external_id: key, normalized_key: key, name: key,
      url: `https://sales-projection.invalid/${key}`,
    }).returningAll().executeTakeFirstOrThrow();
    const kind = options.kind === undefined ? 'account' : options.kind;
    if (kind) {
      const features = buildMembershipFeatures([], {
        ...row, shop_url: 'https://sales-projection.invalid', shop_protocol: null, shop_platform: 'test',
      }, [], kind);
      await db.updateTable('products').set({ membership_features: jsonb(features as unknown as JsonValue) })
        .where('id', '=', row.id).execute();
    }
    await db.insertInto('standard_product_members').values({
      product_id: row.id, standard_product_id: standardId, assignment_source: 'ai', publication_state: 'published',
    }).execute();
    await db.insertInto('offers').values({
      product_id: row.id, idempotency_key: key, price, sold_count: count,
      currency: options.currency ?? 'CNY', captured_at: new Date('2026-12-03T00:00:00Z'),
      stock_available: options.stock ?? true, stock_quantity: options.quantity ?? null, is_stale: false,
    }).execute();
    return row.id;
  }

  async function publish() {
    // Keep this suite independent of optional shop-rating computation.
    await sql`delete from catalog_projection_changes where standard_product_id is null`.execute(db);
    while (await publishNextCatalogChange(db)) {}
    assert.equal((await sql`select 1 from catalog_shop_ratings`.execute(db)).rows.length, 0);
  }

  async function totals(table: string, id: bigint) {
    return (await sql<{ value: Record<string, unknown> }>`select to_jsonb(t) as value
      from ${sql.table(table)} t where standard_product_id = ${id}
      order by currency, shop_id`.execute(db)).rows.map(row => row.value);
  }

  test('confirmation advances both clocks without losing mixed changes or a newer competing offer', async () => {
    const id = await standard();
    const stable = await product(id, 2, '8');
    const repriced = await product(id, 3, '9');
    await publish();
    await sql`create function reject_rewrite() returns trigger language plpgsql as $$
      begin raise exception 'unexpected business rewrite'; end $$;
      create trigger stable_clock before update of listed_price on catalog_read_offers
      for each row when (old.product_id=${sql.lit(String(stable))}) execute function reject_rewrite()`.execute(db);
    await sql`update offers set captured_at='2026-12-04', price=case when product_id=${repriced} then 7 else price end
      where product_id in (${stable},${repriced})`.execute(db);
    await sql`drop trigger stable_clock on catalog_read_offers`.execute(db);
    const read = async () => (await sql`select r.product_id, r.listed_price::int as price,
      r.captured_at=q.captured_at and r.captured_at=o.captured_at as current
      from catalog_read_offers r join catalog_read_offer_prices q using(product_id)
      join lateral (select captured_at from offers where product_id=r.product_id order by captured_at desc,id desc limit 1) o on true
      where r.standard_product_id=${id} order by r.product_id`.execute(db)).rows;
    assert.deepEqual(await read(), [{ product_id: stable, price: 8, current: true }, { product_id: repriced, price: 7, current: true }]);
    await publish();
    assert.equal((await totals('catalog_read_shop_totals', id))[0]?.min_price, 7);
    await sql`insert into offers(product_id,idempotency_key,price,captured_at) values(${stable},${randomUUID()},6,'2026-12-06')`.execute(db);
    await sql`update offers set captured_at='2026-12-05' where product_id=${stable} and price=8`.execute(db);
    assert.deepEqual((await read())[0], { product_id: stable, price: 6, current: true });
    const migration = await import('../src/database/migrations/113_offer_deltas_20261230.js');
    await migration.down(db);
    await migration.up(db);
  });

  test('dual confirmations and price edits patch only offer fields and retain verified history', async () => {
    const id = await standard();
    const stable = await product(id, 2, '8');
    const changed = await product(id, 3, '9');
    await sql`update offers set settlement_price=price,settlement_total_amount=price,settlement_quantity=1,
      settlement_payment_method='card',settlement_kind='verified',settlement_verified_at='2026-12-03'
      where product_id in (${stable},${changed})`.execute(db);
    await publish();
    await db.transaction().execute(async transaction => {
      await sql`create function reject_metadata() returns trigger language plpgsql as $$
        begin raise exception 'unexpected product rewrite'; end $$;
        create trigger keep_product before update of product_name on catalog_read_offers
          for each row execute function reject_metadata();
        create trigger keep_price before update of listed_price on catalog_read_offer_prices
          for each row when (old.product_id=${sql.lit(String(stable))}) execute function reject_metadata()`.execute(transaction);
      await sql`update offers set captured_at='2026-12-04',settlement_verified_at='2026-12-04',
        settlement_price=case when product_id=${changed} then 7 else settlement_price end,
        settlement_total_amount=case when product_id=${changed} then 7 else settlement_total_amount end
        where product_id in (${stable},${changed})`.execute(transaction);
      await sql`update offers set settlement_verified_at='2026-12-05' where product_id=${stable}`.execute(transaction);
      await sql`drop trigger keep_product on catalog_read_offers; drop trigger keep_price on catalog_read_offer_prices;
        drop function reject_metadata()`.execute(transaction);
    });
    assert.deepEqual((await sql`select prices.price::int,prices.verification_at='2026-12-04' as current,
      (prices.captured_at,prices.settlement_verified_at,wide.captured_at,wide.settlement_verified_at)=
        (source.captured_at,source.settlement_verified_at,source.captured_at,source.settlement_verified_at) as matches
      from catalog_read_offer_prices prices join catalog_read_offers wide using(product_id) join offers source using(product_id)
      where prices.standard_product_id=${id} order by product_id`.execute(db)).rows,
    [{ price: 8, current: true, matches: true }, { price: 7, current: true, matches: true }]);
    assert.deepEqual((await sql<{ price: number }>`select price::int from offer_price_history where standard_product_id=${id}
      order by product_id,verified_at`.execute(db)).rows.map(row => row.price), [8, 8, 8, 9, 7]);
    await publish();
    assert.equal((await totals('catalog_read_shop_totals', id))[0]?.min_price, 7);
  });

  test('confirmation batches advance only matching summaries and never supersede business changes', async () => {
    const id = await standard();
    const account = await product(id, 1, '4');
    const rental = await product(id, 2, '5', { kind: 'rental' });
    const other = await standard();
    const separate = await product(other, 3, '6');
    await publish();
    await sql`update offers set captured_at='2026-12-05' where product_id in (${account},${separate})`.execute(db);
    const confirmations = async () => (await sql<{ standard_product_id: bigint }>`select standard_product_id from catalog_projection_changes
      where confirmed_products is not null order by standard_product_id`.execute(db)).rows.map(row => row.standard_product_id);
    assert.deepEqual(await confirmations(), [id, other]);
    await sql`create function reject_rerank() returns trigger language plpgsql as $$
      begin raise exception 'unexpected price ranking'; end $$;
      create trigger no_rerank before update of min_price on catalog_read_shop_totals
      for each row when (old.standard_product_id=${sql.lit(String(id))}) execute function reject_rerank()`.execute(db);
    try {
      assert.ok(await publishNextCatalogChange(db, Date.now(), id));
      assert.deepEqual(await confirmations(), [other]);
      await publish();
      await sql`update offers set price=2 where product_id=${separate}`.execute(db);
      await sql`update offers set captured_at='2026-12-04' where product_id=${rental}`.execute(db);
      assert.ok(await publishNextCatalogChange(db));
      assert.deepEqual(await confirmations(), []);
      assert.equal((await totals('catalog_read_shop_totals', other))[0]?.min_price, 2);
    } finally {
      await sql`drop trigger no_rerank on catalog_read_shop_totals`.execute(db);
    }
    const membershipClocks = async () => (await sql`select membership_kind,latest_captured_at='2026-12-05' as advanced
      from catalog_read_membership_totals where standard_product_id=${id} order by membership_kind`.execute(db)).rows;
    assert.deepEqual(await membershipClocks(), [{ membership_kind: 'account', advanced: true }, { membership_kind: 'rental', advanced: false }]);
    assert.equal((await sql`select 1 from catalog_read_shop_totals where standard_product_id in (${id},${other})
      and latest_captured_at='2026-12-05'`.execute(db)).rows.length, 2);
    await sql`update offers set captured_at='2026-12-08' where product_id=${account}`.execute(db);
    await sql`update offers set captured_at='2026-12-04',price=3 where product_id=${account}`.execute(db);
    await sql`update offers set captured_at='2026-12-06' where product_id=${rental}`.execute(db);
    await publish();
    assert.equal((await sql`select 1 from catalog_read_shop_totals where standard_product_id=${id}
      and latest_captured_at='2026-12-06' and min_price=3 and winner_id=${account}`.execute(db)).rows.length, 1);
  });

  test('repricing does not consume confirmations outside the claimed window for the same standard', async () => {
    const id = await standard();
    const sku = await product(id, 1, '4');
    await publish();
    await sql`update offers set price=3 where product_id=${sku}`.execute(db);
    await sql`insert into catalog_projection_changes (standard_product_id, affected_shop_id, confirmed_products)
      select ${id}, ${shop}, array[${sku}::bigint] from generate_series(1,4096)`.execute(db);
    assert.ok(await publishNextCatalogChange(db, Date.now(), id));
    assert.equal((await totals('catalog_read_shop_totals', id))[0]?.min_price, 3);
    assert.equal((await sql`select 1 from catalog_projection_changes where standard_product_id=${id}
      and confirmed_products is not null`.execute(db)).rows.length, 1);
    await publish();
  });

  test('rolling back clock storage preserves pending work as ordinary shop events', async () => {
    const id = await standard();
    const sku = await product(id, 1, '2');
    await publish();
    await sql`update offers set captured_at='2026-12-07' where product_id=${sku}`.execute(db);
    await clocks.down(db);
    await sql`update offers set captured_at='2026-12-08' where product_id=${sku}`.execute(db);
    await clocks.up(db);
    assert.equal((await sql`select 1 from catalog_projection_changes where standard_product_id=${id}
      and affected_shop_id=${shop} and confirmed_products is null`.execute(db)).rows.length, 2);
    await publish();
    assert.equal((await sql`select 1 from catalog_read_shop_totals where standard_product_id=${id}
      and latest_captured_at='2026-12-08'`.execute(db)).rows.length, 1);
  });

  test('same-shop sales representative uses the highest count, then price and product ID', async () => {
    const id = await standard();
    const cheapest = await product(id, 1, '1');
    await product(id, 100, '12');
    const winner = await product(id, 100, '10');
    await product(id, 100, '10');
    await product(id, 999, '0.5', { stock: false });
    await publish();
    for (const table of ['catalog_read_shop_totals', 'catalog_read_membership_totals']) {
      const [row] = await totals(table, id);
      assert.equal(row?.sales_winner_id, Number(winner));
      assert.equal(row.sales_count, 100);
      assert.equal(row.sales_price, 10);
      assert.equal(row.winner_id, Number(cheapest));
      assert.equal(row.min_price, 1);
      assert.equal(row.product_count, 4);
    }
  });

  test('zero precedes unknown sales and all-unknown groups still publish a representative', async () => {
    const zero = await standard();
    await product(zero, null, '1');
    const zeroWinner = await product(zero, 0, '20');
    const unknown = await standard();
    await product(unknown, null, '5');
    const unknownWinner = await product(unknown, null, '2');
    await product(unknown, null, '2');
    await publish();
    for (const table of ['catalog_read_shop_totals', 'catalog_read_membership_totals']) {
      for (const [id, winner, count, price] of [
        [zero, zeroWinner, 0, 20], [unknown, unknownWinner, null, 2],
      ] as const) {
        const [row] = await totals(table, id);
        assert.equal(row?.sales_winner_id, Number(winner));
        assert.equal(row.sales_count, count);
        assert.equal(row.sales_price, price);
      }
    }
  });

  test('membership winners keep existing eligibility, kind and currency boundaries', async () => {
    const id = await standard();
    const account = await product(id, 12, '8');
    const rental = await product(id, 20, '5', { kind: 'rental' });
    const pending = await product(id, 999, '1', { kind: null });
    const dollars = await product(id, 50, '3', { currency: 'USD' });
    const failed = await product(id, 30, '4', { kind: null });
    await publish();
    const job = await db.insertInto('ai_jobs').values({
      status: 'running', total: 1n, model: 'test', job_type: 'membership_features',
    }).returning('id').executeTakeFirstOrThrow();
    await sql`insert into ai_job_inputs (job_id, input_id, fingerprint, payload)
      select ${job.id}, id, content_fingerprint, '{}'::jsonb from products where id = ${failed}`.execute(db);
    await sql`insert into ai_job_input_members (job_id, input_id, product_id, content_version,
      fingerprint, standardization_revision, payload, status)
      select ${job.id}, p.id, p.id, p.content_version, p.content_fingerprint, p.standardization_revision,
        jsonb_build_object('shopSource', jsonb_build_object('url', sh.url, 'protocol', sh.protocol,
          'platform', sh.platform)), 'failed'
      from products p join shops sh on sh.id = p.shop_id where p.id = ${failed}`.execute(db);
    assert.deepEqual((await sql`select distinct standard_product_id, affected_shop_id from catalog_projection_changes
      where standard_product_id is not null`.execute(db)).rows, [{ standard_product_id: id, affected_shop_id: shop }]);
    await publish();
    const all = await totals('catalog_read_shop_totals', id);
    assert.deepEqual(all.map(row => [row.currency, row.sales_winner_id]), [
      ['CNY', Number(pending)], ['USD', Number(dollars)],
    ]);
    const membership = await totals('catalog_read_membership_totals', id);
    assert.deepEqual(membership.map(row => [row.currency, row.membership_kind, row.sales_winner_id])
      .sort((a, b) => String(a).localeCompare(String(b))), [
      ['CNY', 'account', Number(account)], ['CNY', 'rental', Number(rental)],
      ['CNY', 'unclassified', Number(failed)], ['USD', 'account', Number(dollars)],
    ]);
  });

  test('sales-only changes enqueue, replace the full tuple and remove exhausted groups', async () => {
    const id = await standard();
    const first = await product(id, 100, '10');
    const second = await product(id, 1, '3');
    await publish();
    const tables = ['catalog_read_shop_totals', 'catalog_read_membership_totals'];
    await db.updateTable('offers').set({ sold_count: 101 }).where('product_id', '=', second).execute();
    assert.ok((await sql`select 1 from catalog_projection_changes
      where standard_product_id = ${id}`.execute(db)).rows.length > 0);
    for (const table of tables) assert.equal((await totals(table, id))[0]?.sales_winner_id, Number(first));
    await publish();
    for (const table of tables) {
      const [row] = await totals(table, id);
      assert.deepEqual([row?.sales_winner_id, row?.sales_count, row?.sales_price], [Number(second), 101, 3]);
    }
    await db.updateTable('offers').set({ sold_count: null }).where('product_id', '=', first).execute();
    await db.updateTable('offers').set({ sold_count: null, price: '2' }).where('product_id', '=', second).execute();
    await publish();
    for (const table of tables) {
      const [row] = await totals(table, id);
      assert.deepEqual([row?.sales_winner_id, row?.sales_count, row?.sales_price], [Number(second), null, 2]);
    }
    await db.updateTable('offers').set({ stock_available: false }).where('product_id', '=', second).execute();
    await publish();
    for (const table of tables) assert.equal((await totals(table, id))[0]?.sales_winner_id, Number(first));
    await db.deleteFrom('products').where('id', '=', first).execute();
    await publish();
    for (const table of tables) assert.deepEqual(await totals(table, id), []);
  });

  test('failed publication rolls back both summaries and leaves its event pending', async () => {
    const id = await standard();
    const winner = await product(id, 10, '4');
    await publish();
    const beforeShop = await totals('catalog_read_shop_totals', id);
    const beforeMembership = await totals('catalog_read_membership_totals', id);
    await db.updateTable('offers').set({ sold_count: 11 }).where('product_id', '=', winner).execute();
    await sql`alter table catalog_read_membership_totals add constraint reject_sales_probe
      check (sales_count <> 11)`.execute(db);
    try {
      await assert.rejects(publishNextCatalogChange(db), { code: '23514' });
      assert.deepEqual(await totals('catalog_read_shop_totals', id), beforeShop);
      assert.deepEqual(await totals('catalog_read_membership_totals', id), beforeMembership);
      assert.ok((await sql`select 1 from catalog_projection_changes
        where standard_product_id = ${id}`.execute(db)).rows.length > 0);
    } finally {
      await sql`alter table catalog_read_membership_totals drop constraint reject_sales_probe`.execute(db);
    }
    await publish();
    assert.equal((await totals('catalog_read_shop_totals', id))[0]?.sales_count, 11);
  });

  test('recovers old-worker sales gaps before shop and coverage events without consuming them', async () => {
    const id = await standard();
    await product(id, 12, '8');
    await product(id, null, '3', { currency: 'USD' });
    const otherShop = await db.insertInto('shops').values({
      name: 'Pending rating', platform: 'test', url: 'https://pending-rating.invalid',
    }).returning('id').executeTakeFirstOrThrow();
    await publish();
    const tables = ['catalog_read_shop_totals', 'catalog_read_membership_totals'];
    const expected = await Promise.all(tables.map(table => totals(table, id)));
    assert.ok(expected[0]!.every(row => row.membership_policy_version === membershipGroupingFingerprint()));
    assert.equal(await publishNextCatalogChange(db), false);
    for (const withAuxiliaryEvents of [false, true]) {
      for (const table of tables) {
        await sql`update ${sql.table(table)} set sales_winner_id = null, sales_count = null,
          sales_price = null where standard_product_id = ${id}`.execute(db);
      }
      if (withAuxiliaryEvents) {
        await sql`insert into catalog_projection_changes (shop_id) values (${otherShop.id})`.execute(db);
        await sql`insert into catalog_projection_changes (coverage) values (true)`.execute(db);
      }
      const pending = (await sql`select * from catalog_projection_changes order by id`.execute(db)).rows;
      assert.equal(pending.length, withAuxiliaryEvents ? 2 : 0);
      assert.equal((await sql`select 1 from catalog_projection_changes
        where standard_product_id = ${id}`.execute(db)).rows.length, 0);
      assert.equal(await publishNextCatalogChange(db), true);
      assert.deepEqual(await Promise.all(tables.map(table => totals(table, id))), expected);
      assert.deepEqual((await sql`select * from catalog_projection_changes order by id`.execute(db)).rows, pending);
      assert.equal((await sql`select 1 from catalog_shop_ratings`.execute(db)).rows.length, 0);
      if (withAuxiliaryEvents) {
        assert.equal(await publishNextCatalogChange(db), true);
        assert.deepEqual((await sql`select * from catalog_projection_changes order by id`.execute(db)).rows, [pending[0]]);
        assert.equal((await sql`select 1 from catalog_shop_ratings`.execute(db)).rows.length, 0);
        assert.equal(await publishNextCatalogChange(db), true);
        assert.equal((await sql`select 1 from catalog_shop_ratings
          where shop_id = ${otherShop.id}`.execute(db)).rows.length, 1);
        await sql`delete from catalog_shop_ratings where shop_id = ${otherShop.id}`.execute(db);
      }
      assert.equal(await publishNextCatalogChange(db), false, 'computed unknown sales must not requeue forever');
    }
  });

  test('migration round trip preserves historical data and events, queues backfill and refreshes cache', async () => {
    const snapshot = async (table: string) => (await sql<{ row: Record<string, unknown> }>`
      select to_jsonb(t) - 'sales_winner_id' - 'sales_count' - 'sales_price'
        || jsonb_build_object('_xmin', t.xmin::text) as row
      from ${sql.table(table)} t order by to_jsonb(t)::text`.execute(db)).rows;
    const objects = async () => (await sql<{ name: string; definition: string }>`
      select indexname as name, indexdef as definition from pg_indexes
      where schemaname = ${schema} and indexname <> 'catalog_read_offer_prices_sales'
      union all
      select p.proname, pg_get_functiondef(p.oid) from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = ${schema} and p.proname = 'catalog_summary_changes_update'
      order by name`.execute(db)).rows;
    const migration = await import('../src/database/migrations/074_catalog_sales_ranking_20261203.js');
    await clocks.down(db);
    await migration.down(db as Kysely<unknown>);
    const originalObjects = await objects();
    const archived = await standard();
    await sql`insert into catalog_read_shop_totals
      (standard_product_id, shop_id, currency, min_price, latest_captured_at, product_count, winner_id)
      values (${archived}, ${shop}, 'CNY', 9, now(), 1, 999999)`.execute(db);
    const membershipOnly = await standard();
    await sql`insert into catalog_read_membership_totals (standard_product_id, shop_id, currency,
      membership_kind, min_price, max_price, latest_captured_at, product_count, winner_id)
      values (${membershipOnly}, ${shop}, 'CNY', 'account', 9, 9, now(), 1, 999998)`.execute(db);
    const pending = await standard();
    await product(pending, 5, '7');
    const projectionOnly = await standard();
    await product(projectionOnly, null, '6');
    await sql`delete from catalog_projection_changes where standard_product_id = ${projectionOnly}`.execute(db);
    const sourceTables = ['offers', 'products', 'catalog_read_offer_prices', 'catalog_read_shop_totals',
      'catalog_read_membership_totals', 'catalog_shop_ratings'];
    const snapshots = await Promise.all(sourceTables.map(snapshot));
    const events = (await sql`select * from catalog_projection_changes order by id`.execute(db)).rows;
    const version = (await db.selectFrom('catalog_cache_versions').select('version')
      .where('id', '=', 1).executeTakeFirstOrThrow()).version;
    await migration.up(db as Kysely<unknown>);
    assert.deepEqual(await Promise.all(sourceTables.map(snapshot)), snapshots);
    assert.equal((await db.selectFrom('catalog_cache_versions').select('version')
      .where('id', '=', 1).executeTakeFirstOrThrow()).version, version + 1n);
    const afterEvents = (await sql`select * from catalog_projection_changes order by id`.execute(db)).rows;
    assert.deepEqual(afterEvents.slice(0, events.length), events);
    for (const id of [archived, membershipOnly, pending, projectionOnly]) {
      assert.equal((await sql`select 1 from catalog_projection_changes
        where standard_product_id = ${id}`.execute(db)).rows.length, 1);
    }
    for (const table of ['catalog_read_shop_totals', 'catalog_read_membership_totals']) {
      assert.equal((await sql`select 1 from ${sql.table(table)} where sales_winner_id is not null
        or sales_count is not null or sales_price is not null`.execute(db)).rows.length, 0);
    }
    const index = (await sql<{ indexdef: string }>`select indexdef from pg_indexes
      where schemaname = ${schema} and indexname = 'catalog_read_offer_prices_sales'`.execute(db)).rows[0]!;
    assert.match(index.indexdef, /\(currency, standard_product_id, sold_count DESC NULLS LAST, price, shop_id, product_id\) INCLUDE \(captured_at\) WHERE available/);
    await migration.down(db as Kysely<unknown>);
    assert.deepEqual(await objects(), originalObjects);
    assert.deepEqual(await Promise.all(sourceTables.map(snapshot)), snapshots);
    assert.deepEqual((await sql`select * from catalog_projection_changes order by id`.execute(db)).rows, afterEvents);
    assert.equal((await sql`select 1 from information_schema.columns where table_schema = ${schema}
      and table_name in ('catalog_read_shop_totals', 'catalog_read_membership_totals')
      and column_name in ('sales_winner_id', 'sales_count', 'sales_price')`.execute(db)).rows.length, 0);
    assert.equal((await sql`select 1 from pg_indexes
      where schemaname = ${schema} and indexname = 'catalog_read_offer_prices_sales'`.execute(db)).rows.length, 0);
    await migration.up(db as Kysely<unknown>);
    await clocks.up(db);
    await publish();
    assert.deepEqual(await totals('catalog_read_shop_totals', archived), []);
    assert.deepEqual(await totals('catalog_read_membership_totals', membershipOnly), []);
    assert.equal((await totals('catalog_read_shop_totals', projectionOnly))[0]?.sales_count, null);
    assert.ok((await totals('catalog_read_shop_totals', projectionOnly))[0]?.sales_winner_id);
  });
});
