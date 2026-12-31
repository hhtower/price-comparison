import { tagRows } from './tag-fixtures.js';
import { seedUsableOffers } from './standardization-review-fixture.js';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, after, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { migrateToLatest } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { lockProductNameWrites, propagateDeletedProductNames, softDeleteProductNames } from '../src/products/product-name-deletion.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import { ProductsService } from '../src/products/products.service.js';
import { reconcileDeletedProductNames } from '../src/products/product-name-deletion-repair.js';
import { AiRepository } from '../src/ai/ai.repository.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';

let db: Kysely<DatabaseSchema>, admin: Pool, schema: string, products: ProductsRepository;
before(async () => {
  assert.ok(process.env.TEST_DATABASE_URL);
  schema = `name_deletion_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`create schema "${schema}"`);
  process.env.PG_SCHEMA = schema;
  db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path="${schema}",public`,
  }) }) });
  await migrateToLatest(db);
  products = new ProductsRepository(db);
});
after(async () => {
  await db?.destroy();
  if (admin && schema) await admin.query(`drop schema "${schema}" cascade`);
  await admin?.end();
  delete process.env.PG_SCHEMA;
});
async function seed(name: string, spec = '', deleted = false) {
  const shop = await db.insertInto('shops').values({ name: 'Deletion', platform: 'test', url: `https://${randomUUID()}.invalid`, enabled: true }).returning('id').executeTakeFirstOrThrow();
  return db.insertInto('products').values({ shop_id: shop.id, external_id: randomUUID(), name, spec, normalized_key: name, url: '', deleted_at: deleted ? new Date() : null }).returningAll().executeTakeFirstOrThrow();
}

test('order warnings cannot be imported or restored manually', async () => {
  const product = await seed('待恢复');
  const item = { shopId: product.shop_id, externalId: randomUUID(), name: product.name, normalizedKey: product.name, url: '' };
  await assert.rejects(products.upsertBatch([{ ...item, description: '请勿购买' }]), { code: 'ORDER_BLOCKED' });
  await products.update(product.id, { description: '请勿购买' });
  assert.equal(await products.findById(product.id), undefined);
  await assert.rejects(products.restore(product.id), { code: 'ORDER_BLOCKED' });
  assert.deepEqual((await products.restoreBatch([product.id])).success, []);
});

test('deleting one name deletes all shops, specs and locked/manual members, preserving history', async () => {
  const first = await seed('ＡＢＣ  同名删除', '月卡');
  const peer = await seed('abc 同名删除', '年卡');
  const other = await seed('abc 同名删除另一个');
  await db.updateTable('products').set({ standardization_locked: true }).where('id', '=', peer.id).execute();
  const standard = await db.insertInto('standard_products').values({ name: 'Historical' }).returning('id').executeTakeFirstOrThrow();
  await db.insertInto('standard_product_members').values([
    { product_id: peer.id, standard_product_id: standard.id, assignment_source: 'human' },
    { product_id: other.id, standard_product_id: standard.id, assignment_source: 'human' },
  ]).execute();
  // Same catalog identity and cached key do not make different raw names equal.
  await db.updateTable('products').set({ normalized_key: first.normalized_key }).where('id', '=', other.id).execute();
  await db.insertInto('offers').values({ product_id: peer.id, price: '12.34', idempotency_key: randomUUID() }).execute();
  const reviewed = await db.selectFrom('products').select('standardization_revision').where('id', '=', peer.id).executeTakeFirstOrThrow();
  assert.equal(await products.softDelete(first.id), true);
  assert.equal(await products.findById(peer.id), undefined);
  assert.ok(await products.findById(other.id));
  assert.equal((await reconcileDeletedProductNames(db)).changes.some(change => change.productId === other.id), false);
  const saved = await db.selectFrom('products').selectAll().where('id', '=', peer.id).executeTakeFirstOrThrow();
  assert.equal(saved.standardization_locked, true);
  assert.equal(saved.standardization_revision, reviewed.standardization_revision);
  assert.equal((await db.selectFrom('standard_product_members').select('assignment_source').where('product_id', '=', peer.id).executeTakeFirstOrThrow()).assignment_source, 'human');
  assert.equal((await db.selectFrom('offers').select('id').where('product_id', '=', peer.id).execute()).length, 1);
});

test('batch deletion links each nonempty normalized name without linking blank peers', async () => {
  const first = await seed('ＡＢＣ  批量');
  const second = await seed('另一个批量');
  const blank = await seed('  ');
  const peer = await seed('abc 批量');
  const other = await seed(second.name);
  const untouched = await seed(' ');
  await products.softDeleteBatch([first.id, second.id, blank.id]);
  for (const row of [first, second, blank, peer, other]) assert.equal(await products.findById(row.id), undefined);
  assert.ok(await products.findById(untouched.id));
});

test('an import without a deleted name does not start a product update', async () => {
  const active = await seed('Fresh import');
  await db.transaction().execute(async tx => {
    await lockProductNameWrites(tx, [active.name]);
    assert.deepEqual(await propagateDeletedProductNames(tx, [active.name]), []);
    const writes = await sql`select 1 from pg_locks where pid=pg_backend_pid()
      and relation='products'::regclass and mode='RowExclusiveLock'`.execute(tx);
    assert.deepEqual(writes.rows, []);
  });
});

test('a historical deleted name suppresses new imports, crawls and renamed listings', async () => {
  const deleted = await seed('历史删除商品 Plus 长名称', '', true);
  const shop = await seed('其他店铺占位');
  const item = { shopId: shop.shop_id, externalId: randomUUID(), name: deleted.name, normalizedKey: deleted.name, url: '' };
  const imported = await products.upsertBatch([item]);
  const importedId = [...imported.values()][0]!;
  assert.equal(await products.findById(importedId), undefined);
  const crawled = await db.transaction().execute(tx => products.upsertFetchedProducts(tx, [{ ...item, externalId: randomUUID() }]));
  const crawledId = [...crawled.productIds.values()][0]!;
  assert.equal(await products.findById(crawledId), undefined);
  const pending = await new AiRepository(db).missingIdentityIds();
  assert.ok([importedId, crawledId].every(id => !pending.includes(String(id))));
  await products.update(shop.id, { name: deleted.name });
  assert.equal(await products.findById(shop.id), undefined);
});

test('single restore cannot reactivate a name with deleted peers; sole product can restore', async () => {
  const first = await seed('有已删除同名记录', '', true);
  const peer = await seed(first.name, '', true);
  await assert.rejects(products.restore(peer.id), (error: any) => error.code === 'PRODUCT_NAME_DELETED');
  assert.equal(await products.findById(peer.id), undefined);
  const sole = await seed('唯一的独立删除商品', '', true);
  assert.ok(await products.restore(sole.id));
});

test('mixed imports lock only requested shop and external ID pairs', async () => {
  const unrelated = await seed('Unrelated listing');
  const existing = await seed('Existing listing');
  const input = [
    { shopId: unrelated.shop_id, externalId: existing.external_id, name: 'New listing A' },
    { shopId: existing.shop_id, externalId: unrelated.external_id, name: 'New listing B' },
    { shopId: existing.shop_id, externalId: existing.external_id, name: 'Changed listing' },
  ].map(item => ({ ...item, normalizedKey: item.name, url: '' }));
  await db.transaction().execute(async holder => {
    await holder.selectFrom('products').select('id').where('id', '=', unrelated.id).forUpdate().execute();
    await db.connection().execute(async connection => {
      await sql`set lock_timeout='750ms'`.execute(connection);
      try {
        const repository = new ProductsRepository(connection);
        const imported = await repository.upsertBatch(input);
        assert.equal(imported.size, 3);
        assert.ok([...imported.values()].includes(existing.id));
        const crawled = await connection.transaction().execute(tx => repository.upsertFetchedProducts(tx, input));
        assert.deepEqual(crawled.productIds, imported);
        assert.equal(crawled.unchangedProducts.length, 3);
        assert.equal((await connection.selectFrom('product_change_events').select('id')
          .where('product_id', 'in', [...imported.values()]).execute()).length, 3);
      } finally {
        await sql`reset lock_timeout`.execute(connection);
      }
    });
  });
});

test('concurrent import and deletion cannot leave an active same-name peer', async () => {
  const first = await seed('并发导入删除同名');
  const shop = await seed('并发另外店铺');
  const item = { shopId: shop.shop_id, externalId: randomUUID(), name: first.name, normalizedKey: first.name, url: '' };
  await Promise.all([products.softDelete(first.id), products.upsertBatch([item])]);
  assert.equal((await db.selectFrom('products').select('id').where('name', '=', first.name).where('deleted_at', 'is', null).execute()).length, 0);
});

test('historical deletion repair previews, requires backup, preserves versions and is idempotent', async () => {
  const original = await seed('历史同名批量删除', '', true);
  const peer = await seed(original.name, '其它规格');
  await db.updateTable('shops').set({ enabled: false }).where('id', '=', peer.shop_id).execute();
  const preview = await reconcileDeletedProductNames(db);
  assert.ok(preview.changes.some(change => change.productId === peer.id));
  assert.ok(await products.findById(peer.id));
  await assert.rejects(reconcileDeletedProductNames(db, { apply: true, beforeApply: async () => { throw new Error('backup failed'); } }), /backup failed/);
  assert.ok(await products.findById(peer.id));
  await reconcileDeletedProductNames(db, { apply: true, beforeApply: async plan => assert.deepEqual(plan, preview) });
  assert.equal(await products.findById(peer.id), undefined);
  const saved = await db.selectFrom('products').selectAll().where('id', '=', peer.id).executeTakeFirstOrThrow();
  assert.equal(saved.content_version, peer.content_version);
  assert.equal(saved.standardization_revision, peer.standardization_revision);
  assert.deepEqual((await reconcileDeletedProductNames(db)).changes, []);
});

test('restoring a deleted product makes it eligible for regeneration without a new change event', async () => {
  const sole = await seed('恢复未处理商品');
  await products.softDelete(sole.id);
  await products.restore(sole.id);
  assert.ok((await new AiRepository(db).missingIdentityIds()).includes(String(sole.id)));
  assert.deepEqual(await db.selectFrom('product_change_events').select('id').where('product_id', '=', sole.id).execute(), []);
  assert.equal(await products.restore(sole.id), undefined);
});

for (const path of ['single', 'batch', 'crawler'] as const) {
  test(`${path} restoration preserves completed identity and tag coverage for unchanged evidence`, async () => {
    const item = await seed(`ChatGPT Plus restore ${path}`, 'monthly');
    await seedUsableOffers(db, [item.id]);
    const fingerprint = productContentFingerprint(item);
    await db.updateTable('products').set({ content_fingerprint: fingerprint }).where('id', '=', item.id).execute();
    const ai = new AiRepository(db);
    const standard = await db.insertInto('standard_products').values({ name: `Restored ${path}`, verification_state: 'verified' }).returning('id').executeTakeFirstOrThrow();
    await db.insertInto('standard_product_members').values({ product_id: item.id, standard_product_id: standard.id,
      assignment_source: 'ai', publication_state: 'published' }).execute();
    await db.insertInto('product_tags').values(tagRows({ product_id: item.id, name: 'duration', value: 'monthly' })).execute();
    const before = (await products.findById(item.id))!;
    const membership = await db.selectFrom('standard_product_members').selectAll().where('product_id', '=', item.id).execute();
    const tags = await products.listTags(item.id);

    await db.transaction().execute(tx => softDeleteProductNames(tx, [item.id], path === 'crawler' ? 'crawler_missing' : 'manual'));
    assert.equal(await products.findById(item.id), undefined);
    if (path === 'single') await products.restore(item.id);
    else if (path === 'batch') assert.deepEqual((await products.restoreBatch([item.id])).success, [String(item.id)]);
    else {
      const changes = await db.transaction().execute(tx => products.upsertFetchedProducts(tx, [{
        shopId: item.shop_id, externalId: item.external_id, name: item.name, spec: item.spec, normalizedKey: item.normalized_key, url: '',
      }]));
      assert.deepEqual(changes.changedProducts, []);
    }

    const restored = (await products.findById(item.id))!;
    assert.equal(restored.content_fingerprint, fingerprint);
    assert.equal(restored.content_version, before.content_version);
    assert.equal(restored.standardization_revision, before.standardization_revision);
    assert.deepEqual(await db.selectFrom('standard_product_members').selectAll().where('product_id', '=', item.id).execute(), membership);
    assert.deepEqual(await products.listTags(item.id), tags);
    assert.deepEqual(await db.selectFrom('product_change_events').select('id').where('product_id', '=', item.id).execute(), []);
    assert.ok(!(await ai.missingIdentityIds()).includes(String(item.id)));
  });
}

test('crawler retirement only deletes the missing listing and preserves same-name peers and their work', async () => {
  const missing = await seed('ＧＰＴ Plus 爬虫下架', '月卡');
  const peer = await seed('gpt plus 爬虫下架', '年卡');
  const event = await db.insertInto('product_change_events').values({ product_id: peer.id, shop_id: peer.shop_id,
    content_version: peer.content_version, fingerprint: peer.content_fingerprint, event_type: 'created', payload: jsonb({}) }).returning('id').executeTakeFirstOrThrow();
  const deleted = await db.transaction().execute(tx => softDeleteProductNames(tx, [missing.id], 'crawler_missing'));
  assert.deepEqual(deleted, [missing.id]);
  const saved = await db.selectFrom('products').selectAll().where('id', '=', peer.id).executeTakeFirstOrThrow();
  assert.equal(saved.deleted_at, null);
  assert.equal(saved.standardization_revision, peer.standardization_revision);
  assert.ok(await db.selectFrom('product_change_events').select('id').where('id', '=', event.id).executeTakeFirst());
});

for (const source of ['crawler_missing', 'linked'] as const) {
  test(`${source} tombstones do not suppress imports, crawls, renames or historical repair`, async () => {
    const deleted = await seed(`非全局删除 ${source}`, '', true);
    await db.updateTable('products').set({ deletion_source: source }).where('id', '=', deleted.id).execute();
    const peer = await seed(deleted.name);
    assert.equal((await reconcileDeletedProductNames(db)).changes.some(change => change.productId === peer.id), false);
    const item = { shopId: peer.shop_id, externalId: randomUUID(), name: deleted.name, normalizedKey: deleted.name, url: '' };
    const imported = await products.upsertBatch([item]);
    assert.ok(await products.findById([...imported.values()][0]!));
    const crawled = await db.transaction().execute(tx => products.upsertFetchedProducts(tx, [{ ...item, externalId: randomUUID() }]));
    assert.ok(await products.findById([...crawled.productIds.values()][0]!));
    const renamed = await seed(`改名前 ${source}`);
    await products.update(renamed.id, { name: deleted.name });
    assert.ok(await products.findById(renamed.id));
  });

  test(`a ${source} peer does not block restoring a historically linked product`, async () => {
    const deleted = await seed(`恢复历史误删 ${source}`, '', true);
    const peer = await seed(deleted.name, '', true);
    await db.updateTable('products').set({ deletion_source: source }).where('id', '=', deleted.id).execute();
    await db.updateTable('products').set({ deletion_source: 'linked' }).where('id', '=', peer.id).execute();
    assert.ok(await products.restore(peer.id));
    assert.equal(await products.findById(deleted.id), undefined);
  });
}

test('crawler reappearance cannot restore a listing blocked by an intentional same-name deletion', async () => {
  const missing = await seed('爬虫恢复须保留手动同名删除');
  await db.transaction().execute(tx => softDeleteProductNames(tx, [missing.id], 'crawler_missing'));
  const manual = await seed(missing.name);
  await products.softDelete(manual.id);
  await db.transaction().execute(tx => products.upsertFetchedProducts(tx, [{ shopId: missing.shop_id, externalId: missing.external_id,
    name: missing.name, normalizedKey: missing.normalized_key, url: '' }]));
  assert.equal(await products.findById(missing.id), undefined);
  assert.ok(!(await new AiRepository(db).missingIdentityIds()).includes(String(missing.id)));
});

test('imports suppressed by a deleted name are not eligible for generation', async () => {
  const deleted = await seed('禁止重新导入商品', '', true);
  const ids = await products.upsertBatch([{ shopId: deleted.shop_id, externalId: randomUUID(), name: deleted.name, normalizedKey: deleted.name, url: '' }]);
  const live = await new AiRepository(db).missingIdentityIds();
  assert.ok([...ids.values()].every(id => !live.includes(String(id))));
});

test('batch restore restores only selected crawler and orphan linked tombstones, retaining intentional name blocks', async () => {
  const crawler = await seed('批量恢复爬虫商品', '', true);
  const linked = await seed(crawler.name, '', true);
  const unselected = await seed(crawler.name, '', true);
  await db.updateTable('products').set({ deletion_source: 'crawler_missing' }).where('id', '=', crawler.id).execute();
  await db.updateTable('products').set({ deletion_source: 'linked' }).where('id', 'in', [linked.id, unselected.id]).execute();
  const intentional = await seed('批量恢复保留同名黑名单', '', true);
  const blocked = await seed(intentional.name, '', true);
  await db.updateTable('products').set({ deletion_source: 'manual' }).where('id', '=', intentional.id).execute();
  await db.updateTable('products').set({ deletion_source: 'linked' }).where('id', '=', blocked.id).execute();
  const active = await seed('批量恢复活跃商品');
  const before = await db.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow();
  const service = new ProductsService(products);
  const result = await service.restoreBatch([crawler.id, linked.id, crawler.id, blocked.id, active.id, 9223372036854775807n]);
  assert.deepEqual(result, { success: [String(crawler.id), String(linked.id)], failures: [
    { id: String(blocked.id), reason: '存在已删除的同名商品，不能单独恢复' },
    { id: String(active.id), reason: '商品不存在或未删除' },
    { id: '9223372036854775807', reason: '商品不存在或未删除' },
  ] });
  assert.ok(await products.findById(crawler.id));
  assert.ok(await products.findById(linked.id));
  for (const product of [unselected, intentional, blocked]) assert.equal(await products.findById(product.id), undefined);
  const after = await db.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow();
  assert.equal(after.version, before.version + 1n);
  const pending = await new AiRepository(db).missingIdentityIds();
  assert.ok([crawler, linked].every(product => pending.includes(String(product.id))));
  assert.deepEqual((await service.restoreBatch([crawler.id, linked.id])).success, []);
  assert.equal((await db.selectFrom('catalog_cache_versions').select('version').where('id', '=', 1).executeTakeFirstOrThrow()).version, after.version);
});

test('batch restore rolls back visibility when catalog invalidation fails', async () => {
  const product = await seed('批量恢复事务回滚', '', true);
  await db.updateTable('products').set({ deletion_source: 'crawler_missing' }).where('id', '=', product.id).execute();
  await db.deleteFrom('catalog_cache_versions').where('id', '=', 1).execute();
  try {
    await assert.rejects(new ProductsService(products).restoreBatch([product.id]), /catalog cache version row is missing/);
    assert.equal(await products.findById(product.id), undefined);
    assert.ok(!(await new AiRepository(db).missingIdentityIds()).includes(String(product.id)));
  } finally {
    await db.insertInto('catalog_cache_versions').values({ id: 1, version: 1n }).execute();
  }
});
