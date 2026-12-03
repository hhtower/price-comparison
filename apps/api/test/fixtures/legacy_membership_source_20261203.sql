-- Frozen legacy 034 at 711758fe; shop function includes the b78cb8a
-- operational repair that removed membership_classification references only.
create function invalidate_membership_classification() returns trigger language plpgsql as $function$
begin
  if old.shop_id is distinct from new.shop_id then
    update products set membership_features = null, membership_classification = null,
      standardization_revision = standardization_revision + 1
      where id = new.id and (membership_features is not null or membership_classification is not null);
  end if;
  if old.content_version is distinct from new.content_version
    or old.content_fingerprint is distinct from new.content_fingerprint or old.shop_id is distinct from new.shop_id then
    perform set_config('app.manual_decision_suppressed_products',
      (coalesce(nullif(current_setting('app.manual_decision_suppressed_products',true),''),'[]')::jsonb
        || coalesce((select jsonb_agg(m.product_id::text) from standard_product_members m
          join standard_products s on s.id=m.standard_product_id where m.product_id=new.id
          and m.publication_state='published' and is_ai_membership(s.canonical_family,s.canonical_product,s.canonical_tier)), '[]'::jsonb))::text, true);
    update standard_product_members m set publication_state = 'provisional'
      from standard_products s where m.product_id = new.id and m.standard_product_id = s.id
        and is_ai_membership(s.canonical_family, s.canonical_product, s.canonical_tier)
        and m.publication_state = 'published';
  end if;
  return new;
end
$function$;
create trigger invalidate_membership_classification after update on products
  for each row when (old.content_version is distinct from new.content_version
    or old.content_fingerprint is distinct from new.content_fingerprint or old.shop_id is distinct from new.shop_id)
  execute function invalidate_membership_classification();

create function invalidate_membership_shop_source() returns trigger language plpgsql as $function$
begin
  perform set_config('app.manual_decision_suppressed_products',
    (coalesce(nullif(current_setting('app.manual_decision_suppressed_products',true),''),'[]')::jsonb
      || coalesce((select jsonb_agg(m.product_id::text) from standard_product_members m
        join products p on p.id=m.product_id join standard_products s on s.id=m.standard_product_id
        where p.shop_id=new.id and m.publication_state='published'
          and is_ai_membership(s.canonical_family,s.canonical_product,s.canonical_tier)), '[]'::jsonb))::text, true);
  update products p set membership_features = null,
    standardization_revision = standardization_revision + 1
    where p.shop_id = new.id and (p.membership_features is not null
      or exists (select 1 from standard_product_members m join standard_products s on s.id=m.standard_product_id
        where m.product_id=p.id and is_ai_membership(s.canonical_family,s.canonical_product,s.canonical_tier)));
  update standard_product_members m set publication_state = 'provisional'
    from products p, standard_products s where m.product_id=p.id and p.shop_id=new.id and s.id=m.standard_product_id
      and is_ai_membership(s.canonical_family,s.canonical_product,s.canonical_tier)
      and m.publication_state='published';
  return new;
end
$function$;
create trigger invalidate_membership_shop_source after update of url, protocol, platform on shops
  for each row when (old.url is distinct from new.url or old.protocol is distinct from new.protocol
    or old.platform is distinct from new.platform) execute function invalidate_membership_shop_source();
