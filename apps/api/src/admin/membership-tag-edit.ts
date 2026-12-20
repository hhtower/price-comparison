import { sql, type Transaction } from 'kysely';
import type { DatabaseSchema } from '../database/types.js';
import { readCurrentMembershipFeatures } from '../standardization/membership-classification.js';

export async function advanceAdminDisplayRevision(tx: Transaction<DatabaseSchema>, productIds: readonly bigint[]): Promise<void> {
  if (!productIds.length) return;
  const products = await tx.selectFrom('products')
    .innerJoin('shops', 'shops.id', 'products.shop_id')
    .select(['products.id', 'products.content_version', 'products.content_fingerprint', 'products.standardization_revision', 'products.membership_features',
      'shops.url as shop_url', 'shops.protocol as shop_protocol', 'shops.platform as shop_platform'])
    .where(sql<boolean>`products.id = any(${productIds}::bigint[])`).orderBy('products.id').forUpdate('products').execute();
  if (!products.length) return;
  const current = products.filter(product => readCurrentMembershipFeatures(product.membership_features, product)).map(product => product.id);
  await tx.updateTable('products').set({
    standardization_revision: sql`standardization_revision + 1`,
    membership_features: sql`case when id = any(${current}::bigint[])
      then jsonb_set(membership_features, '{revision}', to_jsonb((standardization_revision + 1)::text))
      else membership_features end`,
  }).where(sql<boolean>`id = any(${products.map(product => product.id)}::bigint[])`).execute();
}
