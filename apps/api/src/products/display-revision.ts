import { sql } from 'kysely';

export function displayRevision(product: string) {
  return sql<bigint>`coalesce((select sp.display_revision from standard_product_members link
    join standard_products sp on sp.id = link.standard_product_id where link.product_id = ${sql.ref(`${product}.id`)}), 0::bigint)`;
}
