import { sql, type Kysely } from 'kysely';

async function updateRecorder(database: Kysely<unknown>, reverse: boolean) {
  const source = await sql<{ definition: string }>`select pg_get_functiondef('record_offer_price_history()'::regprocedure) as definition`.execute(database);
  let definition = source.rows[0]!.definition;
  for (const [original, snapshot] of [
    ['quantity, payment_method, verified_at)', 'quantity, payment_method, verified_at, purchase_tags, total_amount)'],
    ['new.settlement_payment_method, new.settlement_verified_at', `new.settlement_payment_method, new.settlement_verified_at,
        (select tags from catalog_product_facts where product_id = p.id), new.settlement_total_amount`],
  ] as const) {
    const [before, after] = reverse ? [snapshot, original] : [original, snapshot];
    if (!definition.includes(before)) throw new Error('Unexpected price history recorder');
    definition = definition.replace(before, after);
  }
  await sql.raw(definition).execute(database);
}

export async function up(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(up);
  await sql`lock table offers in share row exclusive mode`.execute(database);
  await sql`alter table offer_price_history add column purchase_tags jsonb, add column total_amount numeric`.execute(database);
  await updateRecorder(database, false);
}

export async function down(database: Kysely<unknown>): Promise<void> {
  if (!database.isTransaction) return database.transaction().execute(down);
  await sql`lock table offers in share row exclusive mode`.execute(database);
  await updateRecorder(database, true);
  await sql`alter table offer_price_history drop column purchase_tags, drop column total_amount`.execute(database);
}
