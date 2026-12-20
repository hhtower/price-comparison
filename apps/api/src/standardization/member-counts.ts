import { sql } from 'kysely';

export function memberCounts(scope: 'published' | 'all') {
  return sql`select standard_product_id, sum(products)::bigint as member_count, count(shop.id) as shop_count
    from (
      select member.standard_product_id, product.shop_id, count(*) as products
      from (select standard_product_id,product_id from standard_product_members
        where standard_product_id=any(array(select id from page))
          ${scope === 'published' ? sql`and publication_state='published'` : sql``} offset 0) member
      join (select id,shop_id from products where deleted_at is null offset 0) product on product.id=member.product_id
      group by member.standard_product_id,product.shop_id
    ) sellers ${scope === 'published' ? sql`join` : sql`left join`} shops shop on shop.id=sellers.shop_id
      and shop.deleted_at is null ${scope === 'published' ? sql`and shop.enabled` : sql``}
    group by standard_product_id`;
}
