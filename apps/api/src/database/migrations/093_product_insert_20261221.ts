import { sql, type Kysely } from 'kysely';

export async function up<DB>(database: Kysely<DB>): Promise<void> {
  await sql`create or replace trigger catalog_membership_kinds_changed
      after update of membership_features, content_version, content_fingerprint, standardization_revision, shop_id
      on products for each row execute function catalog_membership_kinds_changed();
    create trigger catalog_membership_kinds_inserted after insert on products
      for each row when (new.membership_features is not null) execute function catalog_membership_kinds_changed()`
    .execute(database);
}

export async function down<DB>(database: Kysely<DB>): Promise<void> {
  await sql`drop trigger catalog_membership_kinds_inserted on products;
    create or replace trigger catalog_membership_kinds_changed
      after insert or update of membership_features, content_version, content_fingerprint, standardization_revision, shop_id
      on products for each row execute function catalog_membership_kinds_changed()`.execute(database);
}
