import { sql, type Kysely } from 'kysely';

export async function up(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`alter table product_reports
    add column shop_id bigint, add column shop_url text,
    add column delisted boolean not null default false,
    add column review_note text not null default '',
    add column finding text check (finding in ('deception', 'other')),
    add column penalty_points smallint not null default 0,
    add column revoked_at timestamptz, add column revoked_by text,
    add constraint report_review_check check (
      (not delisted or status = 'resolved') and
      ((penalty_points = 0 and finding is null and revoked_at is null) or
       (penalty_points between 1 and 100 and status = 'resolved' and finding is not null
        and shop_id is not null and shop_url is not null and btrim(review_note) <> ''))
    )`.execute(database);
  await sql`update product_reports r set shop_id = s.id, shop_url = s.url
    from products p join shops s on s.id = p.shop_id
    where r.status = 'pending' and r.product_id = p.id and r.shop_name = s.name`.execute(database);
  await sql`create unique index report_active_product on product_reports(product_id)
    where penalty_points > 0 and revoked_at is null`.execute(database);
  await sql`create index report_active_shop on product_reports(shop_id)
    where penalty_points > 0 and revoked_at is null`.execute(database);
  await sql`alter table products drop constraint products_deletion_source_check,
    add constraint products_deletion_source_check check (deletion_source in
      ('manual', 'linked', 'crawler_missing', 'legacy', 'order_blocked', 'report')) not valid`.execute(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(down);
  await sql`lock table product_reports in access exclusive mode`.execute(database);
  if ((await sql`select 1 from product_reports where delisted or penalty_points > 0 or review_note <> '' limit 1`.execute(database)).rows.length) {
    throw new Error('已有举报处置记录，不能降级丢失审核依据');
  }
  await sql`alter table products drop constraint products_deletion_source_check,
    add constraint products_deletion_source_check check (deletion_source in
      ('manual', 'linked', 'crawler_missing', 'legacy', 'order_blocked'))`.execute(database);
  await sql`alter table product_reports drop column shop_id, drop column shop_url, drop column delisted,
    drop column review_note, drop column finding, drop column penalty_points, drop column revoked_at, drop column revoked_by`.execute(database);
}
