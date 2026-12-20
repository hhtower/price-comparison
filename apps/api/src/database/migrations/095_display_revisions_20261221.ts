import { sql, type Kysely } from 'kysely';

export { up as down } from './094_membership_updates_20261221.js';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`create or replace trigger catalog_membership_kinds_changed
    after update of membership_features, content_version, content_fingerprint, standardization_revision, shop_id
    on products for each row when (
      (old.membership_features is not null or new.membership_features is not null) and
      case when (old.shop_id, old.content_version, old.content_fingerprint) = (new.shop_id, new.content_version, new.content_fingerprint)
        and old.membership_features->>'revision' = old.standardization_revision::text
        and new.membership_features->>'revision' = new.standardization_revision::text
        then old.membership_features - 'revision' is distinct from new.membership_features - 'revision'
        else true end
    ) execute function catalog_membership_kinds_changed()`.execute(database);
  await sql`with withdrawn as (
    delete from catalog_membership_kinds k using products p
    where k.product_id=p.id and p.membership_features is null returning k.product_id
  ) update catalog_cache_versions set version=version+1, updated_at=now()
    where id=1 and exists (select 1 from withdrawn)`.execute(database);
}
