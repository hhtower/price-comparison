import { tagRows } from './tag-fixtures.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, sql, type KyselyPlugin } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import * as facets from '../src/database/migrations/105_nonempty_facet_counts_20261228.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { DiagnosticsRepository } from '../src/crawler/diagnostics.repository.js';
import { ShopsRepository } from '../src/shops/shops.repository.js';
import { ProductsRepository, prepareCrawlSnapshot, productMapKey, type FetchedProduct } from '../src/products/products.repository.js';
import { softDeleteProductNames } from '../src/products/product-name-deletion.js';
import { normalizeSourceEvidence, productContentFingerprint } from '../src/standardization/fingerprint.js';

describe('crawler product batch persistence', () => {
  let db: Kysely<DatabaseSchema>;
  let admin: Pool;
  let schema: string;
  let queries = 0;
  let sampleQueries = 0;
  let rejectNotification = false;

  before(async () => {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
    schema = `crawler_batch_${randomUUID().replaceAll('-', '')}`;
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`create schema "${schema}"`);
    process.env.PG_SCHEMA = schema;
    const plugin: KyselyPlugin = {
      transformQuery({ node }) {
        queries++;
        if (node.kind === 'RawNode' && node.sqlFragments.join('').includes('as list_metrics')) sampleQueries++;
        if (rejectNotification && node.kind === 'RawNode' && node.sqlFragments.join('').includes('product_evidence_changed')) {
          throw new Error('abort evidence notification');
        }
        return node;
      },
      async transformResult({ result }) { return result; },
    };
    db = new Kysely<DatabaseSchema>({
      dialect: new PostgresDialect({ pool: new Pool({
        connectionString: process.env.TEST_DATABASE_URL,
        options: `-c search_path="${schema}",public`,
        max: 4,
      }) }),
      plugins: [plugin],
    });
    await migrateToLatest(db);
  });

  after(async () => {
    await db?.destroy();
    await admin?.query(`drop schema if exists "${schema}" cascade`);
    await admin?.end();
    delete process.env.PG_SCHEMA;
  });

  async function shop() {
    return db.insertInto('shops').values({
      platform: 'market-a', url: `https://example.invalid/${randomUUID()}`,
      name: randomUUID(), enabled: true,
    }).returning('id').executeTakeFirstOrThrow();
  }

  test('partial progress resets backoff without renewing complete list or failure timestamps', async () => {
    const { id } = await shop();
    const shops = new ShopsRepository(db);
    const diagnostics = new DiagnosticsRepository(db);
    const old = new Date(Date.now() - 86_400_000);
    await db.updateTable('shops').set({ url: 'https://partial.example/', last_success_at: old, fetch_backoff_level: 12 }).where('id', '=', id).execute();
    await shops.markFetchFailed(id, 'timeout');
    const failed = await shops.findById(id);
    assert.ok(failed?.last_failure_at);
    await db.transaction().execute(tx => shops.markFetchPartial(id, 'incomplete snapshot', 300_000, tx));
    const updated = await shops.findById(id);
    assert.ok(updated?.last_partial_at);
    assert.deepEqual(updated.last_success_at, old);
    assert.deepEqual(updated.last_failure_at, failed.last_failure_at);
    assert.equal(Number(updated.fetch_backoff_level), 0);
    assert.equal(updated.next_fetch_at.getTime() - updated.last_partial_at.getTime(), 300_000);
    await db.insertInto('fetch_runs').values({ shop_id: id, status: 'succeeded', item_count: 2n,
      started_at: new Date(), finished_at: new Date(), settlement_report: jsonb({ listStatus: 'partial' }), error: 'incomplete snapshot' }).execute();
    const read = async () => (await diagnostics.snapshot()).health.find(entry => entry.host === 'partial.example')!;
    const progress = await read();
    assert.equal(progress.status, 'partial');
    assert.deepEqual([progress.listSucceeded, progress.listPartial, progress.listFailed], [0, 1, 0]);
    assert.equal(progress.topErrors[0].cause, '商品列表不完整');
    await db.updateTable('shops').set({ last_partial_at: old }).where('id', '=', id).execute();
    assert.equal((await read()).status, 'no_success');
    await shops.markFetchSucceeded(id);
    assert.equal((await read()).status, 'fresh');
  });

  test('budget samples reuse unchanged shops, refresh on success and expire without a new timestamp', async context => {
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { id } = await shop();
    const diagnostics = new DiagnosticsRepository(db);
    const read = async () => (await diagnostics.snapshot()).budgets.find(entry => entry.host === 'budget.example')?.requests;
    const insert = (requests: number) => db.insertInto('fetch_runs').values({ shop_id: id, status: 'succeeded', item_count: 1n,
      started_at: new Date(), finished_at: new Date(), crawl_metrics: jsonb({ version: 1, hosts: { 'budget.example': { requests } } }) }).execute();
    sampleQueries = 0;
    assert.equal(await read(), undefined);
    await insert(3);
    assert.equal(await read(), undefined);
    assert.equal(sampleQueries, 1);
    await new ShopsRepository(db).markFetchSucceeded(id);
    assert.equal(await read(), 3);
    await insert(5);
    assert.equal(await read(), 3);
    assert.equal(sampleQueries, 2);
    context.mock.timers.tick(60_000);
    assert.equal(await read(), 5);
    await db.updateTable('shops').set({ enabled: false }).where('id', '=', id).execute();
    assert.equal(await read(), undefined);
    assert.equal(sampleQueries, 3);
  });

  function row(shopId: bigint, externalId: string, extras: Partial<FetchedProduct> = {}): FetchedProduct {
    return { shopId, externalId, name: `Product ${externalId}`, description: `Original body ${externalId}`, spec: 'monthly',
      sourceData: { sku: externalId }, normalizedKey: externalId,
      url: `https://example.invalid/${externalId}`, price: '10.00', stockAvailable: true, ...extras };
  }

  async function upsert(rows: readonly FetchedProduct[]) {
    return db.transaction().execute(tx => new ProductsRepository(db).upsertFetchedProducts(tx, rows));
  }

  test('persists original title and complete body independently of display and evidence normalization', async () => {
    const { id: shopId } = await shop();
    const input = row(shopId, 'raw-bytes', {
      name: 'Displayed Plus monthly', sourceName: '  Ｐｌｕｓ\n', description: ' <p>Full  raw body</p>\n',
    });
    const created = await upsert([input]);
    const id = created.productIds.get(productMapKey(shopId, input.externalId))!;
    const original = await db.selectFrom('products').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    assert.equal(original.source_name, input.sourceName);
    assert.equal(original.source_description, input.description);
    assert.equal(original.content_fingerprint, productContentFingerprint({ name: input.sourceName!, description: input.description, spec: input.spec }));
    const repeated = await upsert([{ ...input, name: 'Different processed display', spec: ' monthly ',
      sourceData: { serviceEvidence: { brands: ['Derived'], endpoints: [] }, evidence: 'Changed projection' } }]);
    assert.deepEqual(repeated.changedProducts, []);
    const current = await db.selectFrom('products').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    assert.equal(current.content_fingerprint, original.content_fingerprint);
    assert.equal(current.content_version, original.content_version);
    assert.equal(current.source_name, original.source_name);
    assert.equal(current.source_description, original.source_description);
    assert.equal(current.spec, original.spec);
  });

  test('rating evidence survives product writes without a second update or content invalidation', async () => {
    const { id: shopId } = await shop();
    const input = row(shopId, 'rating');
    await upsert([input]);
    const ratingText = { unitId: 'unit', name: 'Source', description: '  Raw body  ', hash: 'a'.repeat(64) };
    const refreshed = { ...input, sourceData: { ratingText } };
    const result = await upsert([refreshed]);
    assert.deepEqual(result.changedProducts, []);
    const read = () => db.selectFrom('products').select(['source_data', 'content_version', sql<string>`xmin::text`.as('version')])
      .where('shop_id', '=', shopId).executeTakeFirstOrThrow();
    const before = await read();
    assert.equal(before.content_version, 1n);
    assert.deepEqual(before.source_data, { evidence: input.description, ratingText });
    await upsert([refreshed]);
    assert.deepEqual(await read(), before);
    await upsert([input]);
    assert.deepEqual((await read()).source_data, { evidence: input.description });
  });

  test('mixed snapshots restore, block and retire only the intended listings', async () => {
    const { id: shopId } = await shop();
    const repository = new ProductsRepository(db);
    const save = (keys: string[], partial: boolean, blocked: string[] = []) => db.transaction().execute(tx =>
      repository.persistCrawlSnapshot(tx, shopId, prepareCrawlSnapshot(keys.map(key => row(shopId, key))), new Set(blocked), partial));
    const created = await save(['active', 'absent', 'blocked'], false);
    await save(['active'], true, ['blocked']);
    const state = async () => (await db.selectFrom('products').select(['deletion_source']).where('shop_id', '=', shopId)
      .orderBy('external_id').execute()).map(product => product.deletion_source);
    assert.deepEqual(await state(), [null, null, 'order_blocked']);
    const result = await save(['active', 'blocked'], false);
    assert.deepEqual(result.restoredProducts, [created.productIds.get(productMapKey(shopId, 'blocked'))]);
    assert.deepEqual(await state(), ['crawler_missing', null, null]);
    await save([], false);
    assert.deepEqual(await state(), ['crawler_missing', 'crawler_missing', 'crawler_missing']);
  });

  test('empty facets have no shared counter and downgrade restores their exact count', async () => {
    const { id } = await shop();
    await upsert([row(id, 'untagged')]);
    const empty = () => sql`select product_count from catalog_read_facet_counts where facet_tags = '[]'`.execute(db);
    assert.deepEqual((await empty()).rows, []);
    await facets.down(db);
    try {
      const actual = await sql`select count(*) as product_count from catalog_product_facts where facet_tags = '[]'`.execute(db);
      assert.deepEqual((await empty()).rows, actual.rows);
    } finally { await facets.up(db); }
    assert.deepEqual((await empty()).rows, []);
  });

  for (const mode of ['insert', 'update']) test(`same-name shops can ${mode} together but manual deletion still waits`, async () => {
    const first = await shop(), second = await shop();
    const repository = new ProductsRepository(db);
    if (mode === 'update') await upsert([row(first.id, 'shared-new'), row(second.id, 'shared-new')]);
    const snapshot = (id: bigint) => prepareCrawlSnapshot([row(id, 'shared-new', { description: 'updated' })]);
    await db.transaction().execute(async owner => {
      const saved = await repository.persistCrawlSnapshot(owner, first.id, snapshot(first.id), new Set(), false);
      await db.transaction().execute(async peer => {
        await sql`set local lock_timeout='500ms'`.execute(peer);
        await repository.persistCrawlSnapshot(peer, second.id, snapshot(second.id), new Set(), false);
        const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_xact_lock(
          hashtextextended('product-name:product shared-new',0)) as acquired`.execute(peer);
        assert.equal(lock.rows[0]!.acquired, false);
      });
      assert.equal(saved.changedProducts.length, 1);
    });
  });

  for (const mode of ['missing', 'blocked', 'restore']) test(`same-name crawler ${mode} is local to the shop`, async () => {
    const first = await shop(), second = await shop();
    const repository = new ProductsRepository(db);
    const save = (tx: Parameters<typeof repository.persistCrawlSnapshot>[0], id: bigint, retire: boolean) =>
      repository.persistCrawlSnapshot(tx, id, prepareCrawlSnapshot(retire ? [] : [row(id, 'shared-status')]),
        new Set(retire && mode === 'blocked' ? ['shared-status'] : []), false);
    for (const { id } of [first, second]) {
      await db.transaction().execute(tx => save(tx, id, false));
      if (mode === 'restore') await db.transaction().execute(tx => save(tx, id, true));
    }
    await db.transaction().execute(async owner => {
      await save(owner, first.id, mode !== 'restore');
      await db.transaction().execute(async peer => {
        await sql`set local lock_timeout='500ms'`.execute(peer);
        await save(peer, second.id, mode !== 'restore');
        const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_xact_lock(
          hashtextextended('product-name:product shared-status',0)) as acquired`.execute(peer);
        assert.equal(lock.rows[0]!.acquired, false);
      });
    });
    const state = await db.selectFrom('products').select('deletion_source').where('shop_id', 'in', [first.id, second.id]).execute();
    assert.deepEqual(state.map(product => product.deletion_source), Array(2).fill(
      mode === 'restore' ? null : mode === 'blocked' ? 'order_blocked' : 'crawler_missing'));
  });

  for (const sameName of [true, false]) test(`concurrent first import requires the locked name: ${sameName}`, async () => {
    const { id: shopId } = await shop();
    const anchor = row(shopId, 'anchor');
    const input = row(shopId, 'concurrent');
    await upsert([anchor]);
    let imported = false;
    const concurrent = db.withPlugin({
      transformQuery: args => args.node,
      async transformResult(args) {
        if (!imported && args.result.rows.some(product => 'blocked' in product)) {
          imported = true;
          await upsert([{ ...input, name: sameName ? input.name : 'Different' }]);
        }
        return args.result;
      },
    });
    const crawl = concurrent.transaction().execute(tx => new ProductsRepository(db).persistCrawlSnapshot(tx,
      shopId, prepareCrawlSnapshot([anchor, input]), new Set(), false));
    if (sameName) assert.deepEqual((await crawl).changedProducts, []);
    else await assert.rejects(crawl, { code: 'PRODUCT_NAME_CHANGED' });
    assert.equal(imported, true);
  });

  test('a concurrent rename invalidates the snapshot before metadata can overwrite it', async () => {
    const { id: shopId } = await shop();
    const input = row(shopId, 'race');
    await upsert([input]);
    let renamed = false;
    const concurrent = db.withPlugin({
      transformQuery: args => args.node,
      async transformResult(args) {
        if (!renamed && args.result.rows.some(product => 'blocked' in product)) {
          renamed = true;
          await db.updateTable('products').set({ name: 'Renamed' }).where('shop_id', '=', shopId).execute();
        }
        return args.result;
      },
    });
    await assert.rejects(concurrent.transaction().execute(tx => new ProductsRepository(db).persistCrawlSnapshot(tx,
      shopId, prepareCrawlSnapshot([input]), new Set(), false)), { code: 'PRODUCT_NAME_CHANGED' });
    assert.equal((await db.selectFrom('products').select('name').where('shop_id', '=', shopId).executeTakeFirstOrThrow()).name, 'Renamed');
  });

  test('classifies raw content, quote and metadata changes without losing identity', async () => {
    const { id: shopId } = await shop();
    const initial = ['category', 'evidence', 'guide', 'quote', 'metadata', 'unchanged'].map(key => row(shopId, key));
    const created = await upsert(initial);
    assert.equal(created.changedProducts.length, 6);
    const ids = created.productIds;
    await db.insertInto('offers').values(initial.map(item => ({
      product_id: ids.get(productMapKey(shopId, item.externalId))!,
      idempotency_key: randomUUID(),
      price: item.price!, stock_available: true, is_stale: false,
    }))).execute();
    const metadataId = ids.get(productMapKey(shopId, 'metadata'))!;
    const categoryId = ids.get(productMapKey(shopId, 'category'))!;
    const guideId = ids.get(productMapKey(shopId, 'guide'))!;
    const evidenceId = ids.get(productMapKey(shopId, 'evidence'))!;
    const before = await db.selectFrom('products').select(['id', 'content_version', 'standardization_revision'])
      .where('id', 'in', [...ids.values()]).execute();
    const old = new Map(before.map(product => [product.id, product]));
    const result = await upsert([
      row(shopId, 'category', { sourceCategory: 'Other' }),
      row(shopId, 'evidence', { description: 'Changed original body' }),
      row(shopId, 'guide', { sourceData: { usage_guide: 'Updated login instructions.' } }),
      row(shopId, 'quote', { price: '11.00' }),
      row(shopId, 'metadata', { spec: ' monthly ', sourceData: { processed: true } }),
      row(shopId, 'unchanged'),
    ]);
    assert.deepEqual(result.changedProducts, [evidenceId]);
    assert.deepEqual(result.quoteOnlyProducts, [ids.get(productMapKey(shopId, 'quote'))]);
    assert.deepEqual(result.unchangedProducts, [categoryId, guideId, metadataId, ids.get(productMapKey(shopId, 'unchanged'))]);
    assert.deepEqual(result.productIds, ids);
    const after = await db.selectFrom('products').selectAll().where('id', 'in', [...ids.values()]).execute();
    for (const product of after) {
      const revisionDelta = product.id === evidenceId ? 1n : 0n;
      assert.equal(product.content_version, old.get(product.id)!.content_version + revisionDelta);
      assert.equal(product.standardization_revision, old.get(product.id)!.standardization_revision + revisionDelta);
    }
    const categoryChanged = after.find(product => product.id === categoryId)!;
    assert.equal(categoryChanged.source_category, 'Other');
    assert.equal(categoryChanged.content_fingerprint, productContentFingerprint(row(shopId, 'category', { sourceCategory: 'Other' })));
    assert.equal(categoryChanged.content_fingerprint, productContentFingerprint(row(shopId, 'category')));
    const guideChanged = after.find(product => product.id === guideId)!;
    assert.equal((guideChanged.source_data as { usage_guide: string }).usage_guide, 'Updated login instructions.');
    assert.equal(guideChanged.content_fingerprint, productContentFingerprint(row(shopId, 'guide')));
    const migrated = after.find(product => product.id === metadataId)!;
    assert.equal(migrated.content_fingerprint, productContentFingerprint(row(shopId, 'metadata')));
    assert.deepEqual(migrated.source_data, { processed: true, evidence: 'Original body metadata' });
  });

  for (const path of ['crawler', 'batch'] as const) {
    test(`${path} preserves reviewed data when only specification formatting, category, usage guide or processed metadata changes`, async () => {
      const { id: shopId } = await shop();
      const repository = new ProductsRepository(db);
      const input = row(shopId, `sales-${path}`, {
        price: undefined, stockAvailable: undefined, description: 'Includes 100 credits.',
        sourceData: { evidence: 'Includes 100 credits.', sales_count: 3, sales_count_text: '3 buyers' },
      });
      const ids = await repository.upsertBatch([input]);
      const id = ids.get(productMapKey(shopId, input.externalId))!;
      const standard = await db.insertInto('standard_products').values({
        name: 'Example credits', canonical_family: 'example', canonical_product: 'credits',
        canonical_tier: 'standard', verification_state: 'verified',
      }).returning('id').executeTakeFirstOrThrow();
      await db.insertInto('standard_product_members').values({
        standard_product_id: standard.id, product_id: id, assignment_source: 'human', publication_state: 'published',
      }).execute();
      await db.insertInto('product_tags').values(tagRows({ product_id: id, name: 'quantity', value: '100' })).execute();
      const state = async () => ({
        product: await db.selectFrom('products')
          .select(['content_version', 'standardization_revision', 'content_changed_at', 'standardization_locked'])
          .where('id', '=', id).executeTakeFirstOrThrow(),
        members: await db.selectFrom('standard_product_members').selectAll().where('product_id', '=', id).execute(),
        tags: await db.selectFrom('product_tags').selectAll().where('product_id', '=', id).execute(),
        decisions: await db.selectFrom('product_standardization_decisions').selectAll().where('product_id', '=', id).execute(),
        events: await db.selectFrom('product_change_events').selectAll().where('product_id', '=', id).execute(),
      });
      const before = await state();
      assert.equal(before.events.length, 1);
      const refreshed = {
        ...input, spec: ' monthly ', sourceCategory: 'Other', sourceData: {
          evidence: 'Processed projection changed.', usage_guide: 'Updated login instructions.', sales_count: 9, sales_count_text: '9 buyers',
        },
      };
      if (path === 'crawler') {
        const changes = await upsert([refreshed]);
        assert.deepEqual(changes.changedProducts, []);
        assert.deepEqual(changes.unchangedProducts, [id]);
      } else await repository.upsertBatch([refreshed]);
      assert.deepEqual(await state(), before);
      const migrated = await repository.findById(id);
      assert.equal(migrated!.content_fingerprint, productContentFingerprint(refreshed));
      assert.equal(migrated!.source_category, refreshed.sourceCategory);
      assert.deepEqual(normalizeSourceEvidence(migrated!.source_data), {
        evidence: 'Includes 100 credits.', usage_guide: 'Updated login instructions.',
      });
      const next = {
        ...refreshed, sourceData: { ...refreshed.sourceData, evidence: 'Includes 100 credits.', sales_count: 10, sales_count_text: '10 buyers' },
      };
      if (path === 'crawler') {
        const changes = await upsert([next]);
        assert.deepEqual(changes.changedProducts, []);
        assert.deepEqual(changes.unchangedProducts, [id]);
      } else await repository.upsertBatch([next]);
      assert.deepEqual(await state(), before);

      const changed = { ...next, description: 'Includes 200 credits.' };
      rejectNotification = true;
      try {
        await assert.rejects(repository.upsertBatch([changed]), /abort evidence notification/);
      } finally {
        rejectNotification = false;
      }
      assert.deepEqual(await state(), before);
      assert.equal((await repository.findById(id))!.content_fingerprint, migrated!.content_fingerprint);
      await repository.upsertBatch([changed]);
      const after = await state();
      assert.equal(after.product.content_version, before.product.content_version + 1n);
      assert.equal(after.product.standardization_revision, before.product.standardization_revision + 1n);
      assert.deepEqual(after.members, []);
      assert.deepEqual(after.tags, []);
      assert.deepEqual(after.decisions, before.decisions);
      assert.equal(after.events.length, before.events.length + 1);
      const event = after.events.find(event => event.event_type === 'evidence_changed')!;
      assert.ok(event);
      assert.equal(event.fingerprint, productContentFingerprint(changed));
      assert.equal(event.content_version, after.product.content_version);
    });
  }

  test('restores crawler tombstones while retaining manually deleted products', async () => {
    const { id: shopId } = await shop();
    const crawler = row(shopId, 'restore', { price: undefined, stockAvailable: undefined });
    const manual = row(shopId, 'manual', { price: undefined, stockAvailable: undefined });
    const ids = (await upsert([crawler, manual])).productIds;
    const restoreId = ids.get(productMapKey(shopId, 'restore'))!;
    const manualId = ids.get(productMapKey(shopId, 'manual'))!;
    await db.transaction().execute(tx => softDeleteProductNames(tx, [restoreId], 'crawler_missing'));
    await db.transaction().execute(tx => softDeleteProductNames(tx, [manualId], 'manual'));
    const result = await upsert([crawler, manual]);
    assert.deepEqual(result.unchangedProducts, [manualId, restoreId]);
    assert.deepEqual(result.restoredProducts, [restoreId]);
    assert.deepEqual(result.quoteOnlyProducts, []);
    const state = await db.selectFrom('products').select(['id', 'deleted_at', 'deletion_source'])
      .where('id', 'in', [restoreId, manualId]).execute();
    assert.deepEqual(state.find(product => product.id === restoreId)?.deleted_at, null);
    assert.ok(state.find(product => product.id === manualId)?.deleted_at);
    assert.equal(state.find(product => product.id === manualId)?.deletion_source, 'manual');
  });

  test('keeps SQL growth bounded across unchanged products and update chunks', async () => {
    const { id: shopId } = await shop();
    const rows = Array.from({ length: 510 }, (_, index) => row(shopId, `bulk-${index}`));
    const first = await upsert(rows);
    await db.insertInto('offers').values(rows.map(item => ({
      product_id: first.productIds.get(productMapKey(shopId, item.externalId))!,
      idempotency_key: randomUUID(),
      price: item.price!, stock_available: true, is_stale: false,
    }))).execute();
    queries = 0;
    await upsert(rows.slice(0, 90));
    const smallCount = queries;
    queries = 0;
    const result = await upsert(rows);
    const count = queries;
    assert.equal(result.unchangedProducts.length, rows.length);
    assert.deepEqual(result.changedProducts, []);
    assert.deepEqual(result.quoteOnlyProducts, []);
    assert.ok(smallCount <= 25, `expected batched SQL, observed ${smallCount} statements for 90 rows`);
    assert.ok(count <= smallCount + 4, `SQL grew from ${smallCount} to ${count} statements for ${rows.length} rows`);
  });
});
