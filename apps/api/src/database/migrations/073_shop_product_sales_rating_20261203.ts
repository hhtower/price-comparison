import { sql, type Kysely } from 'kysely';

async function refreshRatings(database: Kysely<unknown>): Promise<void> {
  await sql`delete from catalog_shop_ratings`.execute(database);
  await sql`insert into catalog_projection_changes (shop_id)
    select s.id from shops s where not exists (
      select 1 from catalog_projection_changes c where c.shop_id = s.id
    )`.execute(database);
  await sql`update catalog_cache_versions set version = version + 1, updated_at = now() where id = 1`.execute(database);
}

export async function up(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table shops in share row exclusive mode`.execute(database);
  // Keep the original source-bound observations; old offers lack a bound sales summary.
  await sql`update shops set shop_rating = shop_rating || jsonb_build_object(
    'policyId', 'shop-public-information-score-v3', 'productSales', null)
    where shop_rating->>'policyId' = 'shop-public-information-score-v2'`.execute(database);
  await refreshRatings(database);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(down);
  await sql`lock table shops in share row exclusive mode`.execute(database);
  await sql`update shops set shop_rating = (shop_rating - 'productSales')
    || jsonb_build_object('policyId', 'shop-public-information-score-v2')
    where shop_rating->>'policyId' = 'shop-public-information-score-v3'`.execute(database);
  await refreshRatings(database);
}
