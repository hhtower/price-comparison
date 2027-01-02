import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable } from 'kysely';
import { bumpCatalogVersion } from '../catalog/catalog-version.repository.js';
import { reportListing } from '../catalog/listing-source.js';
import { lockProductNameWrites, softDeleteProductNames } from '../products/product-name-deletion.js';
import { DATABASE } from '../database/database.providers.js';
import type { DatabaseSchema, ProductReportReason, ProductReportStatus, ProductReportTable } from '../database/types.js';
import { DomainConflictError, DomainNotFoundError } from '../common/errors.js';

export type ProductReport = Selectable<ProductReportTable>;
export type ReportDecision = { delist?: boolean; finding?: NonNullable<ProductReport['finding']>; points?: number; note?: string };
const activePenalty = sql<boolean>`exists (select 1 from product_reports active
  where active.product_id = r.product_id and active.penalty_points > 0 and active.revoked_at is null)`;

@Injectable()
export class ProductReportsRepository {
  constructor(@Inject(DATABASE) private readonly database: Kysely<DatabaseSchema>) {}

  async create(productId: bigint, reason: ProductReportReason, details: string): Promise<ProductReport | undefined> {
    const product = await this.database.selectFrom('products as p')
      .innerJoin('shops as sh', 'sh.id', 'p.shop_id')
      .innerJoin('standard_product_members as m', 'm.product_id', 'p.id')
      .innerJoin('standard_products as sp', 'sp.id', 'm.standard_product_id')
      .innerJoin((await reportListing(productId)).as('o'), 'o.product_id', 'p.id')
      .select(['p.id', 'p.name', 'p.url', 'p.shop_id', 'sh.url as shop_url', 'sh.name as shop_name', 'o.price', 'o.currency', 'o.captured_at'])
      .where('p.id', '=', productId)
      .where('p.deleted_at', 'is', null).where('sh.deleted_at', 'is', null).where('sh.enabled', '=', true)
      .where('m.publication_state', '=', 'published').where('sp.verification_state', '=', 'verified')
      .where('o.is_stale', '=', false).where('o.stock_available', '=', true)
      .orderBy('o.captured_at', 'desc').orderBy('o.id', 'desc').limit(1)
      .executeTakeFirst();
    if (!product) return undefined;
    return this.database.insertInto('product_reports').values({
      product_id: product.id, product_name: product.name, shop_name: product.shop_name, shop_id: product.shop_id, shop_url: product.shop_url,
      product_url: product.url, price: product.price, currency: product.currency,
      price_captured_at: product.captured_at, reason, details,
      status: 'pending', reviewed_at: null, reviewer: null,
    }).returningAll().executeTakeFirstOrThrow();
  }

  async list(status: ProductReportStatus, page: number, pageSize: number, reason?: ProductReportReason) {
    const filtered = this.database.selectFrom('product_reports as r').where('r.status', '=', status)
      .$if(reason !== undefined, query => query.where('r.reason', '=', reason!));
    const [items, total] = await Promise.all([
      filtered.leftJoin('products as p', 'p.id', 'r.product_id').leftJoin('shops as s', 's.id', 'p.shop_id')
        .selectAll('r').select([activePenalty.as('has_penalty'),
          sql<string | null>`(select score from catalog_shop_ratings where shop_id = r.shop_id and s.url = r.shop_url)`.as('shop_score'),
          sql<string>`case
          when p.id is null then 'missing'
          when (p.shop_id, s.url, p.name, p.url) is distinct from (r.shop_id, r.shop_url, r.product_name, r.product_url) then 'changed'
          when p.deleted_at is not null then 'deleted' else 'normal' end`.as('product_state')])
        .orderBy('r.created_at', 'desc').orderBy('r.id', 'desc').limit(pageSize).offset((page - 1) * pageSize).execute(),
      filtered.select(({ fn }) => fn.countAll<number>().as('count')).executeTakeFirstOrThrow(),
    ]);
    return { items, total: Number(total.count) };
  }

  async review(id: bigint, status: Exclude<ProductReportStatus, 'pending'>, reviewer: string, decision: ReportDecision): Promise<ProductReport> {
    return this.database.transaction().execute(async tx => {
      const report = await tx.selectFrom('product_reports').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!report) throw new DomainNotFoundError('PRODUCT_REPORT_NOT_FOUND', '举报不存在');
      if (report.status !== 'pending') throw new DomainConflictError('PRODUCT_REPORT_ALREADY_REVIEWED', '该举报已处理');
      if (decision.delist || decision.points) {
        const changed = new DomainConflictError('REPORT_PRODUCT_CHANGED', '举报商品已不存在或信息已变更，请重新核对');
        if (!report.product_id || !report.shop_id || !report.shop_url) throw changed;
        if (decision.delist) await lockProductNameWrites(tx, [report.product_name], true);
        const product = await tx.selectFrom('products as p').innerJoin('shops as s', 's.id', 'p.shop_id')
          .select('p.id').where('p.id', '=', report.product_id).where('p.shop_id', '=', report.shop_id)
          .where('s.url', '=', report.shop_url).where('p.name', '=', report.product_name).where('p.url', '=', report.product_url)
          .forNoKeyUpdate('p').executeTakeFirst();
        if (!product) throw changed;
        if (decision.points) {
          const existing = await tx.selectFrom('product_reports as r').select('r.id').where('r.id', '=', id).where(activePenalty).executeTakeFirst();
          if (existing) throw new DomainConflictError('PRODUCT_ALREADY_PENALIZED', '该商品已有生效中的扣分，不能重复扣分');
          await sql`insert into catalog_projection_changes (shop_id) values (${report.shop_id})`.execute(tx);
        }
        if (decision.delist) {
          const removed = await softDeleteProductNames(tx, [product.id], 'report');
          if (!removed.length) throw new DomainConflictError('PRODUCT_ALREADY_DELISTED', '商品已下架，请重新核对');
          await bumpCatalogVersion(tx);
        }
      }
      return tx.updateTable('product_reports').set({ status, reviewed_at: new Date(), reviewer,
        delisted: decision.delist ?? false, review_note: decision.note, finding: decision.finding ?? null,
        penalty_points: decision.points ?? 0 }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
    });
  }

  async revokePenalty(id: bigint, reviewer: string) {
    return this.database.transaction().execute(async tx => {
      const report = await tx.updateTable('product_reports').set({ revoked_at: new Date(), revoked_by: reviewer })
        .where('id', '=', id).where('penalty_points', '>', 0).where('revoked_at', 'is', null).returningAll().executeTakeFirst();
      if (!report) throw new DomainConflictError('NO_ACTIVE_PENALTY', '该举报没有生效中的扣分');
      await sql`insert into catalog_projection_changes (shop_id) values (${report.shop_id})`.execute(tx);
      return report;
    });
  }
}
