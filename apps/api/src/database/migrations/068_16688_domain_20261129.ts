import { sql, type Kysely } from 'kysely';

export async function up(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  // Keep shop/product IDs and all history; a conflicting shop URL aborts the transaction.
  const shops = await sql`update shops
    set url = 'https://www.16688.store/' || substring(url from length('https://www.16688.com.cn/') + 1)
    where url like 'https://www.16688.com.cn/shop/_%'
    returning id`.execute(database);
  const products = await sql`update products p
    set url = 'https://www.16688.store/' || substring(p.url from length('https://www.16688.com.cn/') + 1)
    from shops s where p.shop_id = s.id and s.url like 'https://www.16688.store/shop/_%'
      and p.url like 'https://www.16688.com.cn/goods/_%'
    returning p.id`.execute(database);
  // These are aliases of already admitted shops, not newly approved merchants.
  await sql`update shop_submissions sub set status = 'approved', shop_id = s.id,
    reviewed_at = now(), reviewer = 'migration:16688-domain-20261129'
    from shops s where sub.status = 'pending'
      and sub.url like 'https://www.16688.store/shop/_%' and sub.url = s.url`.execute(database);
  if (shops.rows.length || products.rows.length) {
    await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
  }
}

export async function down(): Promise<void> {
  // The retired domain redirects POST requests incorrectly; retain corrected URLs and review history.
}
