import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { jsonb, type DatabaseSchema } from '../src/database/types.js';
import { PIPELINE_VERSIONS, pipelineVersionSnapshot } from '../src/ai/pipeline-versions.js';

let nextOrigin = 10000n;

export async function seedEvidence(db: Kysely<DatabaseSchema>, products: bigint[], status: string, kind = 'incremental') {
  const id = ++nextOrigin;
  const hash = Buffer.from(randomUUID().replaceAll('-', ''), 'hex');
  await sql`insert into ai_job_report_profiles(identity_hash,job_type,status,prompt_version,rule_version,pipeline_versions)
    values(${hash},${kind},'succeeded',${PIPELINE_VERSIONS.prompt},${PIPELINE_VERSIONS.standardizationPolicy},
      ${jsonb(pipelineVersionSnapshot('mock'))})`.execute(db);
  await sql`insert into product_ai_evidence(product_id,job_id,input_id,identity_hash,content_version,fingerprint,
      standardization_revision,status,source,uncertain,execution_status)
    select p.id,${id},p.id,${hash},p.content_version,p.content_fingerprint,p.standardization_revision,${status},
      jsonb_build_object('shopSource',jsonb_build_object('url',s.url,'protocol',s.protocol,'platform',s.platform)),false,'completed'
    from products p join shops s on s.id=p.shop_id where p.id in (${sql.join(products)})`.execute(db);
  return { id, hash };
}

export async function seedUsableOffers(db: Kysely<DatabaseSchema>, productIds: readonly bigint[]) {
  if (!productIds.length) return;
  await db.insertInto('offers').values(productIds.map(productId => ({
    product_id: productId, price: '19.99', currency: 'USD', stock_available: true, is_stale: false,
    captured_at: new Date(), idempotency_key: randomUUID(),
  }))).execute();
}

export async function seedMatchOnlyReviewFixture(
  db: Kysely<DatabaseSchema>,
  names = ['ChatGPT Plus', 'Claude Pro'],
  descriptions: string[] = [],
) {
  const standards = await db.insertInto('standard_products').values([
    { name: 'ChatGPT Plus', canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: 'plus', verification_state: 'verified',
      catalog_definition: 'ChatGPT Plus subscriptions and accounts; excludes other ChatGPT plans.' },
    { name: 'Claude Pro', canonical_family: 'anthropic', canonical_product: 'claude', canonical_tier: 'pro', verification_state: 'verified',
      catalog_definition: 'Claude Pro subscriptions and accounts; excludes other Claude plans.' },
  ]).returningAll().execute();
  const shop = await db.insertInto('shops').values({
    platform: 'test', name: 'Match-only fixture', url: `https://${randomUUID()}.invalid`, enabled: true,
  }).returning('id').executeTakeFirstOrThrow();
  const products = await db.insertInto('products').values(names.map((name, index) => ({
    shop_id: shop.id, external_id: String(index), name, spec: '', source_category: '',
    source_description: descriptions[index] ?? '', source_data: jsonb({}), normalized_key: `review-${index}`, url: 'https://test.invalid/p',
    content_version: 1n, content_fingerprint: productContentFingerprint({ name, description: descriptions[index], spec: '', sourceCategory: '', sourceData: {} }),
  }))).returningAll().execute();
  await seedUsableOffers(db, products.map(product => product.id));
  return { products, standards, shop };
}
