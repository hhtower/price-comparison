import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>) {
  await sql`drop trigger offers_record_price_history on offers`.execute(database);
  for (const event of ['insert', 'update']) {
    const update = event === 'update';
    await sql.raw(`create function record_offer_history_${event}() returns trigger language plpgsql set search_path from current as $$
      begin
        insert into offer_price_history(product_id,standard_product_id,content_version,name,spec,
          price,currency,quantity,payment_method,verified_at,purchase_tags,total_amount)
        select p.id,m.standard_product_id,p.content_version,p.name,p.spec,
          n.settlement_price,n.currency,n.settlement_quantity,n.settlement_payment_method,n.settlement_verified_at,
          facts.tags,n.settlement_total_amount
        from new_rows n ${update ? 'join old_rows o using(id)' : ''}
        join products p on p.id=n.product_id
        left join standard_product_members m on m.product_id=p.id and m.publication_state='published'
        left join catalog_product_facts facts on facts.product_id=p.id
        where n.settlement_kind='verified' and n.settlement_price>=0 and n.settlement_price<1000000000000
          and n.price>=0 and n.price<'Infinity'::numeric and n.settlement_verified_at<=clock_timestamp()
          and nullif(btrim(n.settlement_payment_method),'') is not null and n.currency ~ '^[A-Z]{3}$'
          and not n.is_stale and n.stock_available
          ${update ? 'and n.settlement_verified_at is distinct from o.settlement_verified_at' : ''}
        order by n.product_id,n.id
        on conflict(product_id,verified_at) do nothing;
        return null;
      end $$;
      create trigger offers_record_history_${event} after ${event} on offers
        referencing ${update ? 'old table as old_rows' : ''} new table as new_rows
        for each statement execute function record_offer_history_${event}()`).execute(database);
  }
}

export async function down<DB>(database: Kysely<DB>) {
  for (const event of ['insert', 'update']) {
    await sql.raw(`drop trigger offers_record_history_${event} on offers;
      drop function record_offer_history_${event}()`).execute(database);
  }
  await sql`create trigger offers_record_price_history after insert or update on offers
    for each row when (new.settlement_kind='verified') execute function record_offer_price_history()`.execute(database);
}
