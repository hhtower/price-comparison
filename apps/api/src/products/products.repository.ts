import { Inject, Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import type { PurchaseTag } from '@price-comparison/catalog/purchase-attributes';
import { validateProductTags } from './product-tags.js';
import { advanceAdminDisplayRevision } from '../admin/membership-tag-edit.js';
import { sql, type Kysely, type Selectable, type Transaction, type Updateable } from 'kysely';
import { DATABASE } from '../database/database.providers.js';
import type { CrawlProduct } from '../platforms/index.js';
import { recordManualDecisions, recordSourceChangeReuse, suppressManualDecisionTrigger } from '../standardization/decision-history.js';
import { jsonb, type DatabaseSchema, type JsonValue, type ProductTable } from '../database/types.js';
import { bumpCatalogVersion, recordCandidateCatalogChanges } from '../catalog/catalog-version.repository.js';
import { DomainConflictError, DomainNotFoundError } from '../common/errors.js';
import { hasBlockingProductNameDeletion, lockProductNameWrites, lockProductRowNames, propagateDeletedProductNames, restoreCrawlerProducts, softDeleteProductNames } from './product-name-deletion.js';
import { buildExtractionPayload } from '../ai/adaptive-batching.js';
import { buildCanonicalStandardKey } from '../standardization/canonical-key.js';
import { IDENTITY_POLICY_VERSION, identityEvidenceConflict, isValidCatalogIdentity } from '../standardization/identity-policy.js';
import { normalizeSpec, withoutSpecAliases } from './product-spec.js';
import type { ProductAssignmentCorrectionDto } from './product-assignment-correction.dto.js';
import { applyAssignmentCorrection, prepareAssignmentCorrection, membershipCorrectionPayload, assignmentContextFingerprint } from './product-assignment-correction.js';
import { isAiMembership, isGoogleMail, membershipGroupKinds } from '@price-comparison/catalog/membership-policy';
import { googleMailFeature } from '../catalog/google-mail.js';
import { readCurrentMembershipFeatures } from '../standardization/membership-classification.js';
import { featureEvidenceLines } from '../ai/membership-feature-request.js';
import { validateTagCitations } from '../ai/standardization-evidence.js';
import {
  productContentFingerprint,
  normalizeProductEvidence,
} from '../standardization/fingerprint.js';

export type Product = Selectable<ProductTable>;
type LockedSnapshot = ReadonlyMap<string, Pick<Product, 'id' | 'name' | 'deleted_at'>>;

const orderBlocksRestore = sql<boolean>`p.deletion_source = 'order_blocked' or catalog_order_blocked(p)`.as('orderBlocked');
const orderBlockedMessage = '禁购商品需重新采集确认后恢复';

export interface ProductUpsert {
  readonly shopId: bigint;
  readonly externalId: string;
  readonly name: string;
  readonly sourceName?: string;
  readonly description?: string;
  readonly spec?: string;
  readonly sourceCategory?: string;
  readonly sourceData?: import('../database/types.js').JsonValue;
  readonly normalizedKey: string;
  readonly url: string;
  readonly imageUrl?: string | null;
}

export interface ProductUpdate {
  readonly name?: string;
  readonly description?: string;
  readonly spec?: string;
  readonly sourceCategory?: string;
  readonly sourceData?: import('../database/types.js').JsonValue;
  readonly normalizedKey?: string;
  readonly url?: string;
  readonly imageUrl?: string | null;
}

export interface FetchedProduct extends ProductUpsert {
  readonly price?: string;
  readonly stockAvailable?: boolean;
}

export interface FetchChangeSet {
  readonly changedProducts: readonly bigint[];
  readonly unchangedProducts: readonly bigint[];
  readonly quoteOnlyProducts: readonly bigint[];
  readonly restoredProducts: readonly bigint[];
  readonly productIds: ReadonlyMap<string, bigint>;
}

export interface ProductTag { readonly id: bigint; readonly product_id: bigint; readonly name: string; readonly value: PurchaseTag['value'] }

export function productMapKey(shopId: bigint, externalId: string): string {
  return `${shopId.toString()}:${externalId}`;
}

function fetchedEvidence(input: FetchedProduct) {
  const sourceName = input.sourceName || input.name;
  const normalized = normalizeProductEvidence({ ...input, sourceData: input.description === undefined ? input.sourceData
    : { ...(input.sourceData ?? {}) as Record<string, JsonValue>, evidence: input.description } });
  const rating = (input.sourceData as Record<string, JsonValue> | undefined)?.ratingText;
  return { input, sourceName, normalized, fingerprint: productContentFingerprint({ ...input, name: sourceName }),
    data: rating ? { ...normalized.sourceData, ratingText: rating } : normalized.sourceData };
}

export function prepareCrawlSnapshot(inputs: readonly FetchedProduct[]) {
  const prepared = new Map(inputs.map(input => [input.externalId, fetchedEvidence(input)]));
  if (prepared.size !== inputs.length) throw new Error('duplicate product key in snapshot');
  return prepared;
}

type FetchedUpdate = {
  id: bigint; normalizedKey: string; url: string; imageUrl: string | null;
  name: string; spec: string; sourceCategory: string; sourceData: JsonValue;
  sourceName: string; description: string; fingerprint: string; changed: boolean;
};

function fetchedUpdate(previous: Pick<Product, 'id' | 'source_name' | 'source_description' | 'normalized_key' | 'url' | 'image_url'
  | 'name' | 'spec' | 'source_category' | 'source_data' | 'content_fingerprint'>, evidence: ReturnType<typeof fetchedEvidence>) {
  const { input, sourceName, normalized, fingerprint, data } = evidence;
  const changed = previous.content_fingerprint !== fingerprint;
  if (!changed && previous.source_name === sourceName && previous.source_description === (input.description ?? '')
    && previous.normalized_key === input.normalizedKey && previous.url === input.url && previous.image_url === (input.imageUrl ?? null)
    && previous.name === normalized.name && previous.spec === normalized.spec && previous.source_category === normalized.sourceCategory
    && isDeepStrictEqual(previous.source_data, data)) return;
  return { id: previous.id, normalizedKey: input.normalizedKey, url: input.url, imageUrl: input.imageUrl ?? null,
    name: normalized.name, spec: normalized.spec, sourceCategory: normalized.sourceCategory,
    sourceData: data as JsonValue, sourceName, description: input.description ?? '', fingerprint, changed };
}

async function writeFetchedUpdates(transaction: Kysely<DatabaseSchema>, updates: FetchedUpdate[]) {
  for (let start = 0; start < updates.length; start += 500) {
    const values = updates.slice(start, start + 500).map(row => sql`(
      ${row.id}::bigint, ${row.normalizedKey}, ${row.url}, ${row.imageUrl},
      ${row.name}, ${row.spec}, ${row.sourceCategory}, ${JSON.stringify(row.sourceData)}::jsonb,
      ${row.sourceName}, ${row.description}, ${row.fingerprint}, ${row.changed}::boolean
    )`);
    await sql`update products as p set
      normalized_key = v.normalized_key, url = v.url, image_url = v.image_url,
      updated_at = clock_timestamp(),
      name = v.name, spec = v.spec, source_category = v.source_category, source_data = v.source_data,
      source_name = v.source_name, source_description = v.source_description,
      content_fingerprint = v.fingerprint,
      content_version = case when v.changed then p.content_version + 1 else p.content_version end,
      content_changed_at = case when v.changed then clock_timestamp() else p.content_changed_at end,
      membership_features = case when v.changed then null else p.membership_features end,
      text_review = case when v.changed then null else p.text_review end,
      standardization_revision = case when v.changed then p.standardization_revision + 1 else p.standardization_revision end
    from (values ${sql.join(values)}) as v(
      id, normalized_key, url, image_url, name, spec, source_category, source_data,
      source_name, source_description, fingerprint, changed
    ) where p.id = v.id`.execute(transaction);
  }
}

@Injectable()
export class ProductsRepository {
  constructor(@Inject(DATABASE) private readonly database: Kysely<DatabaseSchema>) {}

  async blockedListings(items: readonly (CrawlProduct | ProductUpsert)[]): Promise<Set<string>> {
    if (!items.length) return new Set();
    const candidates = items.map(item => {
      const data = item.sourceData;
      const source = data && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
      return { external_id: String(item.externalId), name: item.name, source_name: item.sourceName, spec: item.spec,
        source_description: item.description, source_data: { content: source?.content,
          evidence: item.description ? undefined : source?.evidence ?? source?.description } };
    });
    const { rows } = await sql<{ external_id: string }>`select external_id
      from jsonb_populate_recordset(null::products, ${JSON.stringify(candidates)}::jsonb) product
      where catalog_order_blocked(product)`.execute(this.database);
    return new Set(rows.map(row => row.external_id));
  }

  /** Upsert crawler rows against one caller-owned transaction and classify content changes. */
  async persistCrawlSnapshot(transaction: Transaction<DatabaseSchema>, shopId: bigint,
    snapshot: ReturnType<typeof prepareCrawlSnapshot>, blocked: ReadonlySet<string>, partial: boolean) {
    for (const [externalId, { input }] of snapshot) {
      if (input.shopId !== shopId || input.externalId !== externalId) throw new Error('mismatched crawl snapshot');
    }
    const prior = await transaction.selectFrom('products as p').select(['id', 'external_id', 'name', 'deleted_at', 'content_fingerprint',
      hasBlockingProductNameDeletion('p', true).as('blocked')]).where('shop_id', '=', shopId)
      .where(eb => eb.or([...(partial ? [] : [eb('deleted_at', 'is', null)]),
        sql<boolean>`external_id = any(${[...snapshot.keys(), ...blocked]}::text[])`])).execute();
    const stable = new Map<bigint, string>();
    const touched = new Set(snapshot.keys());
    const structural = new Map<string, typeof prior[number]>();
    const retired: bigint[] = [], missing: bigint[] = [];
    for (const row of prior) {
      const expected = snapshot.get(row.external_id);
      if (expected && !row.deleted_at && !row.blocked && !blocked.has(row.external_id)
        && row.name === expected.normalized.name && row.content_fingerprint === expected.fingerprint) {
        stable.set(row.id, row.external_id);
        touched.delete(row.external_id);
      } else {
        if (row.deleted_at && !expected) continue;
        structural.set(productMapKey(shopId, row.external_id), row);
        if (blocked.has(row.external_id)) retired.push(row.id);
        else if (!expected && !partial && !row.deleted_at) missing.push(row.id);
      }
    }
    const changed = [...touched].map(key => snapshot.get(key)!);
    const previous = [...structural.values()];
    const shared = !retired.length && !missing.length && previous.every(row => !row.deleted_at);
    await lockProductNameWrites(transaction, [...previous.map(row => row.name),
      ...changed.flatMap(row => [row.input.name, row.normalized.name])], shared);
    await softDeleteProductNames(transaction, retired, 'order_blocked');
    const productIds = new Map<string, bigint>();
    if (stable.size) {
      const rows = await transaction.selectFrom('products as p').select(['id', 'external_id', 'name', 'spec', 'source_category',
        'source_name', 'source_description', 'source_data', 'content_fingerprint', 'normalized_key', 'url', 'image_url',
        hasBlockingProductNameDeletion('p', true).as('blocked')]).where('shop_id', '=', shopId).where('deleted_at', 'is', null)
        .where(sql<boolean>`p.id = any(${[...stable.keys()].map(String)}::bigint[])`).orderBy('id').forNoKeyUpdate().execute();
      const updates: FetchedUpdate[] = [];
      if (rows.length !== stable.size) throw new DomainConflictError('PRODUCT_NAME_CHANGED', '商品状态刚刚发生变化，请重试');
      for (const row of rows) {
        const expected = snapshot.get(row.external_id);
        if (!expected || stable.get(row.id) !== row.external_id || row.blocked || row.name !== expected.normalized.name
          || row.content_fingerprint !== expected.fingerprint) {
          throw new DomainConflictError('PRODUCT_NAME_CHANGED', '商品状态刚刚发生变化，请重试');
        }
        productIds.set(productMapKey(shopId, row.external_id), row.id);
        const update = fetchedUpdate(row, expected);
        if (update) updates.push(update);
      }
      await writeFetchedUpdates(transaction, updates);
    }
    const changes = await this.writeFetchedProducts(transaction, changed.map(row => row.input), structural);
    await softDeleteProductNames(transaction, missing, 'crawler_missing');
    for (const [key, id] of changes.productIds) productIds.set(key, id);
    return { productIds, changedProducts: changes.changedProducts, restoredProducts: changes.restoredProducts };
  }

  upsertFetchedProducts(transaction: Kysely<DatabaseSchema>, rows: readonly FetchedProduct[]): Promise<FetchChangeSet> {
    return this.writeFetchedProducts(transaction, rows);
  }

  private async writeFetchedProducts(
    transaction: Kysely<DatabaseSchema>,
    rows: readonly FetchedProduct[],
    locked?: LockedSnapshot,
  ): Promise<FetchChangeSet> {
    if (rows.length === 0) return { changedProducts: [], unchangedProducts: [], quoteOnlyProducts: [], restoredProducts: [], productIds: new Map() };
    const rowsByKey = new Map(rows.map(row => [productMapKey(row.shopId, row.externalId), row]));
    if (rowsByKey.size !== rows.length) throw new Error('duplicate product key in snapshot');
    const orderedRows = [...rowsByKey.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([, row]) => row);
    const { created, existing } = await prepareBatch(transaction, orderedRows, locked);
    const ids = new Map<string, bigint>();
    const changedProducts: bigint[] = [];
    const unchangedProducts: bigint[] = [];
    const quoteOnlyProducts: bigint[] = [];
    const invalidated: Product[] = [];
    const existingIds = locked ? [] : [...existing.values()].map(row => row.id);
    const latestOffers = new Map<bigint, { price: string; stock_available: boolean }>();
    for (let start = 0; start < existingIds.length; start += 500) {
      const offers = await transaction.selectFrom('offers')
        .distinctOn('product_id').select(['product_id', 'price', 'stock_available'])
        .where('product_id', 'in', existingIds.slice(start, start + 500))
        .orderBy('product_id').orderBy('captured_at', 'desc').orderBy('id', 'desc').execute();
      offers.forEach(offer => latestOffers.set(offer.product_id, offer));
    }
    const updates: FetchedUpdate[] = [];
    for (const row of orderedRows) {
      const key = productMapKey(row.shopId, row.externalId);
      const inserted = created.get(key);
      if (inserted) {
        changedProducts.push(inserted.id);
        ids.set(key, inserted.id);
        continue;
      }
      const previous = existing.get(key)!;
      const evidence = fetchedEvidence(row);
      const id = previous.id;
      const changed = previous.content_fingerprint !== evidence.fingerprint;
      const current = latestOffers.get(id);
      const quoteChanged = !locked && (row.price !== undefined || row.stockAvailable !== undefined)
        && (!current || (row.price !== undefined && String(current.price) !== String(row.price))
          || (row.stockAvailable !== undefined && current.stock_available !== row.stockAvailable));
      if (changed) {
        changedProducts.push(id);
        invalidated.push(previous);
      } else if (quoteChanged) quoteOnlyProducts.push(id);
      else unchangedProducts.push(id);
      const update = fetchedUpdate(previous, evidence);
      if (update) updates.push(update);
      ids.set(key, id);
    }
    await writeFetchedUpdates(transaction, updates);
    await clearStandardizationData(transaction, invalidated);
    await propagateDeletedProductNames(transaction, orderedRows.map(row => row.name));
    const restoredProducts = await restoreCrawlerProducts(transaction, [...ids.values()]);
    return { changedProducts, unchangedProducts, quoteOnlyProducts, restoredProducts, productIds: ids };
  }

  async upsertBatch(input: readonly ProductUpsert[]): Promise<ReadonlyMap<string, bigint>> {
    if (input.length === 0) return new Map();
    const inputByKey = new Map(input.map(item => [productMapKey(item.shopId, item.externalId), item]));
    if (inputByKey.size !== input.length) throw new Error('duplicate product key in batch');
    if ((await this.blockedListings(input)).size) throw new DomainConflictError('ORDER_BLOCKED', '不能导入明确禁止下单的商品');
    const orderedInput = [...inputByKey.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, item]) => item);
    return this.database.transaction().execute(async (transaction) => {
      const { created, existing, updating } = await prepareBatch(transaction, orderedInput);
      const rows = [
        ...created.values(),
        ...(await upsertRows(transaction, updating, false)),
      ];
      if (rows.length !== input.length) throw new Error('database returned incomplete product batch');
      const changedProducts: Product[] = [];
      const events = rows.flatMap(row => {
        const key = productMapKey(row.shop_id, row.external_id);
        const previous = existing.get(key), item = inputByKey.get(key)!;
        const inserted = created.has(key);
        const changed = inserted || previous!.content_version !== row.content_version;
        if (!changed) return [];
        if (!inserted && changed) changedProducts.push(previous!);
        if (row.deleted_at) return [];
        return [{
          product_id: row.id, shop_id: row.shop_id, content_version: row.content_version,
          fingerprint: row.content_fingerprint,
          event_type: inserted ? 'created' as const : 'evidence_changed' as const,
          payload: jsonb({ sourceName: item.sourceName ?? item.name, description: item.description ?? '',
            ...normalizeProductEvidence(item) } as unknown as JsonValue),
        }];
      });
      await clearStandardizationData(transaction, changedProducts);
      if (events.length) {
        const inserted = await transaction.insertInto('product_change_events').values(events).returning(['id', 'product_id', 'fingerprint']).execute();
        await transaction.insertInto('standardization_outbox').values(inserted.map(event => ({
          product_id: event.product_id, event_id: event.id, fingerprint: event.fingerprint, status: 'queued',
        }))).onConflict(conflict => conflict.doNothing()).execute();
      }
      await propagateDeletedProductNames(transaction, input.map(row => row.name));
      await bumpCatalogVersion(transaction);
      return new Map(rows.map((row) => [productMapKey(row.shop_id, row.external_id), row.id]));
    });
  }

  async membershipEditContext(id: bigint) {
    return this.database.transaction().setIsolationLevel('repeatable read').execute(async tx => {
      await sql`set transaction read only`.execute(tx);
      const product = await tx.selectFrom('products').selectAll().where('id', '=', id).where('deleted_at', 'is', null).executeTakeFirst();
      if (!product) throw new DomainNotFoundError('PRODUCT_NOT_FOUND', '商品不存在或已删除');
      const member = await tx.selectFrom('standard_product_members').selectAll().where('product_id', '=', id).executeTakeFirst();
      const target = member && await tx.selectFrom('standard_products').selectAll().where('id', '=', member.standard_product_id).executeTakeFirst();
      const identity = { family: target?.canonical_family ?? '', product: target?.canonical_product ?? '', tier: target?.canonical_tier ?? '' };
      if (!member || !target || member.publication_state !== 'published' || target.verification_state !== 'verified'
        || target.hidden || target.merged_into_id || (!isAiMembership(identity) && !isGoogleMail(identity))) {
        throw new DomainConflictError('MEMBERSHIP_EDIT_UNAVAILABLE', '请先将商品绑定到已发布的 AI 会员或 Google邮箱标准商品');
      }
      const source = await tx.selectFrom('shops').select(['id', 'url', 'protocol', 'platform', 'enabled', 'deleted_at'])
        .where('id', '=', product.shop_id).executeTakeFirstOrThrow();
      const payload = membershipCorrectionPayload(product);
      const evidence = featureEvidenceLines(payload).filter(line => {
        if (!line.text.trim() || line.path.length > 250) return false;
        try { validateTagCitations([{ path: line.path, quote: line.text }], payload); return true; }
        catch { return false; }
      }).map(({ path, text }) => ({ path, text }));
      const membershipKind = isGoogleMail(identity)
        ? (await tx.selectNoFrom(googleMailFeature(sql`${id}`, sql`${target.id}`).as('kind')).executeTakeFirstOrThrow()).kind
        : readCurrentMembershipFeatures(product.membership_features, { ...product,
          shop_url: source.url, shop_protocol: source.protocol, shop_platform: source.platform }, identity)?.decision.kind ?? null;
      return {
        productId: String(id), name: product.name,
        standardProduct: { id: String(target.id), name: target.name },
        membershipKind,
        allowedKinds: membershipGroupKinds(identity).filter(kind => kind !== 'unclassified'),
        version: { contentVersion: String(product.content_version), fingerprint: product.content_fingerprint, revision: String(product.standardization_revision) },
        contextFingerprint: assignmentContextFingerprint({ product, source, member, target }),
        evidence,
      };
    });
  }

  async findById(id: bigint): Promise<Product | undefined> {
    return this.database
      .selectFrom('products')
      .selectAll()
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
  }

  async update(id: bigint, input: ProductUpdate): Promise<Product | undefined> {
    return this.database.transaction().execute(async (transaction) => {
      await lockProductRowNames(transaction, [id], input.name === undefined ? [] : [input.name]);
      const previous = await transaction
        .selectFrom('products')
        .selectAll()
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!previous) return undefined;
      const changes: Updateable<ProductTable> = {};
      if (input.name !== undefined) { changes.name = input.name; changes.source_name = input.name; }
      if (input.description !== undefined) changes.source_description = input.description;
      else if (input.sourceData && typeof input.sourceData === 'object' && !Array.isArray(input.sourceData)
        && typeof input.sourceData.evidence === 'string') changes.source_description = input.sourceData.evidence;
      if (input.spec !== undefined) changes.spec = normalizeSpec(input.spec);
      if (input.sourceCategory !== undefined) changes.source_category = input.sourceCategory;
      if (input.sourceData !== undefined) changes.source_data = jsonb(withoutSpecAliases(input.sourceData as Record<string, JsonValue>));
      if (input.description !== undefined) changes.source_data = jsonb({
        ...withoutSpecAliases((input.sourceData ?? previous.source_data) as Record<string, JsonValue>),
        evidence: input.description,
      });
      if (input.normalizedKey !== undefined) changes.normalized_key = input.normalizedKey;
      if (input.url !== undefined) changes.url = input.url;
      if (input.imageUrl !== undefined) changes.image_url = input.imageUrl;
      changes.updated_at = new Date();
      const fingerprint = input.name !== undefined || input.description !== undefined || input.spec !== undefined
        || input.sourceCategory !== undefined || input.sourceData !== undefined ? productContentFingerprint({
        name: input.name ?? (previous.source_name || previous.name),
        description: (changes.source_description as string | undefined) ?? (previous.source_description || undefined),
        spec: input.spec ?? previous.spec, sourceCategory: input.sourceCategory ?? previous.source_category,
        sourceData: changes.source_data === undefined ? previous.source_data : JSON.parse(changes.source_data as string),
      }) : previous.content_fingerprint;
      const changed = fingerprint !== previous.content_fingerprint;
      if (changed) {
        changes.content_fingerprint = fingerprint;
        changes.content_version = previous.content_version + 1n;
        changes.content_changed_at = changes.updated_at;
        changes.standardization_revision = previous.standardization_revision + 1n;
        changes.membership_features = null;
        changes.text_review = null;
      }
      let updated = await transaction
        .updateTable('products')
        .set(changes)
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .returningAll()
        .executeTakeFirstOrThrow();
      await propagateDeletedProductNames(transaction, [updated.name]);
      updated = await transaction.selectFrom('products').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      if (changed && !updated.deleted_at) {
        await clearStandardizationData(transaction, [previous]);
        const event = await transaction.insertInto('product_change_events').values({
          product_id: id, shop_id: updated.shop_id, content_version: updated.content_version,
          fingerprint, event_type: 'evidence_changed', payload: jsonb({
            sourceName: updated.source_name, description: updated.source_description,
            ...normalizeProductEvidence({ name: updated.name, spec: updated.spec, sourceCategory: updated.source_category, sourceData: updated.source_data }),
          } as unknown as JsonValue),
        }).returning('id').executeTakeFirstOrThrow();
        await transaction.insertInto('standardization_outbox').values({ product_id: id, event_id: event.id, fingerprint, status: 'queued' }).onConflict(c => c.doNothing()).execute();
        updated = await transaction.selectFrom('products').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      }
      await bumpCatalogVersion(transaction);
      return updated;
    });
  }

  async softDelete(id: bigint): Promise<boolean> {
    return this.database.transaction().execute(async (transaction) => {
      const ids = await softDeleteProductNames(transaction, [id]);
      if (ids.length) await bumpCatalogVersion(transaction);
      return ids.includes(id);
    });
  }

  async softDeleteBatch(ids: readonly bigint[]): Promise<bigint[]> {
    if (!ids.length) return [];
    return this.database.transaction().execute(async transaction => {
      const deletedIds = await softDeleteProductNames(transaction, ids);
      if (deletedIds.length) await bumpCatalogVersion(transaction);
      return deletedIds;
    });
  }

  async restore(id: bigint): Promise<Product | undefined> {
    return this.database.transaction().execute(async (transaction) => {
      await lockProductRowNames(transaction, [id]);
      const product = await transaction.selectFrom('products as p').select([hasBlockingProductNameDeletion('p').as('blocked'), orderBlocksRestore])
        .where('p.id', '=', id).executeTakeFirst();
      if (product?.orderBlocked) throw new DomainConflictError('ORDER_BLOCKED', orderBlockedMessage);
      if (product?.blocked) throw new DomainConflictError('PRODUCT_NAME_DELETED', '存在已删除的同名商品，不能单独恢复');
      const row = await transaction.updateTable('products').set({ deleted_at: null, deletion_source: null, updated_at: new Date() }).where('id', '=', id).where('deleted_at', 'is not', null).returningAll().executeTakeFirst();
      if (row) {
        await bumpCatalogVersion(transaction);
      }
      return row;
    });
  }

  async restoreBatch(ids: readonly bigint[]): Promise<{ success: string[]; failures: { id: string; reason: string }[] }> {
    if (!ids.length) return { success: [], failures: [] };
    const productIds = [...new Set(ids)];
    return this.database.transaction().execute(async transaction => {
      await lockProductRowNames(transaction, productIds);
      const deleted = await transaction.selectFrom('products as p').select(['p.id', hasBlockingProductNameDeletion('p').as('blocked'), orderBlocksRestore])
        .where('p.id', 'in', productIds).where('p.deleted_at', 'is not', null).orderBy('p.id').forUpdate('p').execute();
      const blockedIds = new Set(deleted.filter(product => product.blocked).map(product => product.id));
      const orderBlockedIds = new Set(deleted.filter(product => product.orderBlocked).map(product => product.id));
      const restorable = deleted.filter(product => !product.blocked && !product.orderBlocked).map(product => product.id);
      if (restorable.length) {
        await transaction.updateTable('products').set({ deleted_at: null, deletion_source: null, updated_at: new Date() })
          .where('id', 'in', restorable).execute();
        await bumpCatalogVersion(transaction);
      }
      const restoredIds = new Set(restorable);
      return {
        success: productIds.filter(id => restoredIds.has(id)).map(String),
        failures: productIds.filter(id => !restoredIds.has(id)).map(id => ({ id: String(id),
          reason: orderBlockedIds.has(id) ? orderBlockedMessage : blockedIds.has(id) ? '存在已删除的同名商品，不能单独恢复' : '商品不存在或未删除' })),
      };
    });
  }

  async listTags(productId: bigint): Promise<readonly ProductTag[]> {
    return this.database.selectFrom('product_tags').selectAll().where('product_id', '=', productId).orderBy('name', 'asc').orderBy('value', 'asc').execute();
  }

  async replaceTags(productId: bigint, input: readonly PurchaseTag[]): Promise<readonly ProductTag[]> {
    const tags = validateProductTags(input);
    return this.database.transaction().execute(async (transaction) => {
      const product = await transaction.selectFrom('products').select('id').where('id', '=', productId).where('deleted_at', 'is', null).forNoKeyUpdate().executeTakeFirst();
      if (!product) throw new DomainNotFoundError('PRODUCT_NOT_FOUND', '商品不存在');
      await transaction.deleteFrom('product_tags').where('product_id', '=', productId).execute();
      if (tags.length) {
        await transaction.insertInto('product_tags').values(tags.map((tag) => ({ product_id: productId, name: tag.name, value: jsonb(tag.value) }))).onConflict((c) => c.doNothing()).execute();
      }
      await advanceAdminDisplayRevision(transaction, [productId]);
      await transaction.updateTable('products').set({ updated_at: new Date() }).where('id', '=', productId).execute();
      await bumpCatalogVersion(transaction);
      return transaction.selectFrom('product_tags').selectAll().where('product_id', '=', productId).orderBy('name', 'asc').orderBy('value', 'asc').execute();
    });
  }

  async assignStandardProduct(productId: bigint, standardProductId: bigint | null, reason = '管理员审核当前商品归属', confirmEvidenceConflict = false, correction?: ProductAssignmentCorrectionDto) {
    const preview = correction?.mode === 'preview';
    return this.database.transaction().setIsolationLevel(preview ? 'repeatable read' : 'read committed').execute(async (transaction) => {
      if (preview) await sql`set transaction read only`.execute(transaction);
      const product = await transaction.selectFrom('products').selectAll().where('id', '=', productId).where('deleted_at', 'is', null)
        .$if(!preview, q => correction ? q.forUpdate() : q.forNoKeyUpdate()).executeTakeFirst();
      if (!product) throw new DomainNotFoundError('PRODUCT_NOT_FOUND', '商品不存在');
      let target;
      if (standardProductId !== null) {
        const standard = await transaction.selectFrom('standard_products').selectAll().where('id', '=', standardProductId)
          .$if(!preview, q => q.forShare()).executeTakeFirst();
        if (!standard || standard.merged_into_id) throw new DomainNotFoundError('STANDARD_PRODUCT_NOT_FOUND', '标准商品不存在或已合并');
        target = standard;
        const identity = { family: standard.canonical_family ?? '', product: standard.canonical_product ?? '', tier: standard.canonical_tier ?? '' };
        if (!confirmEvidenceConflict && (standard.verification_state !== 'verified' || !isValidCatalogIdentity(identity) || standard.standard_key !== buildCanonicalStandardKey(identity))) {
          throw new DomainConflictError('STANDARD_PRODUCT_UNVERIFIED', '目标标准商品尚未通过当前身份规则验证');
        }
        const evidence = buildExtractionPayload({ id: String(productId), name: product.name, sourceName: product.source_name, description: product.source_description || undefined, spec: product.spec, category: product.source_category, sourceData: product.source_data as JsonValue });
        // An admin who has read the conflict may confirm it; the decision history keeps the evidence snapshot.
        const conflict = confirmEvidenceConflict ? null : identityEvidenceConflict(identity, evidence);
        if (conflict) throw new DomainConflictError('STANDARD_PRODUCT_EVIDENCE_CONFLICT', '目标标准商品与当前商品证据冲突', { reason: conflict });
      }
      const prepared = correction ? await prepareAssignmentCorrection(transaction, product, target, correction, confirmEvidenceConflict) : undefined;
      if (preview && prepared) return { mode: 'preview' as const, fingerprint: prepared.fingerprint,
        contextFingerprint: prepared.contextFingerprint, before: prepared.before, changes: prepared.changes };
      const previousMembership = await transaction.selectFrom('standard_product_members')
        .select('standard_product_id')
        .where('product_id', '=', productId)
        .where('publication_state', '=', 'published')
        .executeTakeFirst();
      await recordManualDecisions(transaction, [productId], { action: standardProductId === null ? 'unbind' : 'assign', standardProductId,
        reason: correction?.reason ?? reason, allowEvidenceConflict: confirmEvidenceConflict, googleMailKind: prepared?.googleMailKind });
      await transaction.deleteFrom('standard_product_members').where('product_id', '=', productId).execute();
      if (standardProductId !== null) {
        await transaction.insertInto('standard_product_members').values({ standard_product_id: standardProductId, product_id: productId, publication_state: 'published', assignment_source: 'human' }).execute();
      }
      const result = prepared ? await applyAssignmentCorrection(transaction, product, standardProductId!, prepared) : undefined;
      const cacheVersion = await bumpCatalogVersion(transaction);
      // A reviewed correction must invalidate cached history even inside the crawler throttle window.
      if (prepared && cacheVersion === null) {
        await transaction.updateTable('catalog_cache_versions').set({ version: sql`version + 1`, updated_at: new Date() })
          .where('id', '=', 1).returning('version').executeTakeFirstOrThrow();
      }
      await recordCandidateCatalogChanges(
        transaction,
        [previousMembership?.standard_product_id, standardProductId].filter((id): id is bigint => id !== null && id !== undefined),
        IDENTITY_POLICY_VERSION,
      );
      return result;
    });
  }

}

type WrittenProduct = Pick<Product, 'id' | 'shop_id' | 'external_id' | 'deleted_at' | 'content_fingerprint' | 'content_version'>;

async function prepareBatch(transaction: Kysely<DatabaseSchema>, input: readonly ProductUpsert[], locked?: LockedSnapshot) {
  const matching = (items: readonly ProductUpsert[]) => transaction.selectFrom('products').where(sql<boolean>`
    (shop_id, external_id) in (select * from unnest(${items.map(item => item.shopId)}::bigint[],
      ${items.map(item => item.externalId)}::text[]))`);
  if (!locked) {
    const prior = await matching(input).select('id').execute();
    await lockProductRowNames(transaction, prior.map(row => row.id), input.map(row => row.name));
  }
  const inserting = locked ? input.filter(row => !locked.has(productMapKey(row.shopId, row.externalId))) : input;
  const created = new Map<string, WrittenProduct>();
  for (let start = 0; start < inserting.length; start += 500) {
    const rows = await upsertRows(transaction, inserting.slice(start, start + 500), true);
    for (const row of rows) created.set(productMapKey(row.shop_id, row.external_id), row);
  }
  const updating = input.filter(item => !created.has(productMapKey(item.shopId, item.externalId)));
  const existing = new Map<string, Product>();
  if (updating.length) {
    const concurrent = locked && inserting.length > created.size
      ? new Map(inserting.map(item => [productMapKey(item.shopId, item.externalId), item.name])) : undefined;
    const conflicts = matching(updating);
    if (!locked) {
      const committed = await conflicts.select('id').execute();
      await lockProductRowNames(transaction, committed.map(row => row.id));
    }
    const rows = await conflicts.selectAll().orderBy('id').forNoKeyUpdate().execute();
    for (const row of rows) {
      const key = productMapKey(row.shop_id, row.external_id);
      const prior = locked?.get(key);
      if (locked && (prior ? prior.id !== row.id || prior.name !== row.name || !!prior.deleted_at !== !!row.deleted_at
        : row.deleted_at || concurrent?.get(key) !== row.name)) {
        throw new DomainConflictError('PRODUCT_NAME_CHANGED', '商品状态刚刚发生变化，请重试');
      }
      existing.set(key, row);
    }
    if (existing.size !== updating.length) throw new Error('database returned incomplete product batch');
  }
  return { created, existing, updating };
}

async function upsertRows(
  database: Kysely<DatabaseSchema>,
  input: readonly ProductUpsert[],
  insertOnly: boolean,
): Promise<readonly WrittenProduct[]> {
  if (input.length === 0) return [];
  const evidenceChanged = sql<boolean>`products.content_fingerprint is distinct from excluded.content_fingerprint`;
  return database
    .insertInto('products')
    .values(
      input.map((item) => ({
        shop_id: item.shopId,
        external_id: item.externalId,
        name: item.name,
        source_name: item.sourceName || item.name,
        source_description: item.description ?? '',
        spec: normalizeSpec(item.spec),
        source_category: item.sourceCategory ?? '',
        source_data: jsonb(item.description === undefined ? withoutSpecAliases(item.sourceData as Record<string, JsonValue> | undefined)
          : { ...withoutSpecAliases(item.sourceData as Record<string, JsonValue> | undefined), evidence: item.description }),
        normalized_key: item.normalizedKey,
        url: item.url,
        image_url: item.imageUrl ?? null,
        updated_at: new Date(),
        deleted_at: null,
        content_fingerprint: productContentFingerprint({ ...item, name: item.sourceName || item.name }),
        content_version: 1n,
        content_changed_at: new Date(),
      })),
    )
    .onConflict((conflict) => insertOnly
      ? conflict.columns(['shop_id', 'external_id']).doNothing()
      : conflict.columns(['shop_id', 'external_id']).doUpdateSet(({ ref }) => ({
        name: ref('excluded.name'),
        source_name: ref('excluded.source_name'),
        source_description: ref('excluded.source_description'),
        spec: ref('excluded.spec'),
        source_category: ref('excluded.source_category'),
        source_data: ref('excluded.source_data'),
        normalized_key: ref('excluded.normalized_key'),
        url: ref('excluded.url'),
        image_url: ref('excluded.image_url'),
        updated_at: ref('excluded.updated_at'),
        content_fingerprint: ref('excluded.content_fingerprint'),
        content_version: sql<bigint>`case when ${evidenceChanged} then products.content_version + 1 else products.content_version end`,
        content_changed_at: sql<Date>`case when ${evidenceChanged} then excluded.content_changed_at else products.content_changed_at end`,
        membership_features: sql`case when ${evidenceChanged} then null else products.membership_features end`,
        text_review: sql`case when ${evidenceChanged} then null else products.text_review end`,
        standardization_revision: sql<bigint>`case when ${evidenceChanged} then products.standardization_revision + 1 else products.standardization_revision end`,
      })),
    )
    .returning(['id', 'shop_id', 'external_id', 'deleted_at', 'content_fingerprint', 'content_version'])
    .execute();
}

async function clearStandardizationData(
  database: Kysely<DatabaseSchema>,
  previousProducts: readonly Product[],
): Promise<void> {
  if (previousProducts.length === 0) return;
  const productIds = previousProducts.map(product => product.id);
  const invalidated: bigint[] = [];
  for (const product of previousProducts) {
    if (!await recordSourceChangeReuse(database, product)) invalidated.push(product.id);
  }
  if (invalidated.length) {
    await suppressManualDecisionTrigger(database, invalidated);
    await database.deleteFrom('standard_product_members').where('product_id', 'in', invalidated).execute();
  }
  await database.deleteFrom('product_tags').where('product_id', 'in', productIds).execute();
}
