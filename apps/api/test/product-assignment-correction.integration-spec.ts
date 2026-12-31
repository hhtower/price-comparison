import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { Pool } from 'pg';
import { migrationProvider } from '../scripts/migrate.js';
import { jsonb, type DatabaseSchema, type JsonValue } from '../src/database/types.js';
import { ProductsRepository } from '../src/products/products.repository.js';
import type { ProductAssignmentCorrectionDto } from '../src/products/product-assignment-correction.dto.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { buildMembershipFeatures, readCurrentMembershipFeatures } from '../src/standardization/membership-classification.js';
import { withMembershipSource } from './membership-fixture.js';
import { buildExtractionPayload } from '../src/ai/adaptive-batching.js';
import { validateTagCitations } from '../src/ai/standardization-evidence.js';

let admin: Pool;
before(() => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Dedicated TEST_DATABASE_URL required');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL).hostname));
  admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 3000 });
});
after(async () => { await admin?.end(); });

async function withDatabase(run: (db: Kysely<DatabaseSchema>, schema: string) => Promise<void>) {
  const schema = `assignment_correction_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`create schema "${schema}"`);
  const db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema},public`, max: 3,
  }) }) });
  try {
    const { error } = await new Migrator({ db, provider: migrationProvider, migrationTableSchema: schema }).migrateToLatest();
    if (error) throw error;
    await run(db, schema);
  } finally { await db.destroy(); await admin.query(`drop schema "${schema}" cascade`); }
}

async function seed(db: Kysely<DatabaseSchema>) {
  const shop = await db.insertInto('shops').values({
    name: 'Correction fixture', url: 'https://correction.invalid', platform: 'fixture',
  }).returningAll().executeTakeFirstOrThrow();
  const standards = [];
  for (const tier of ['team', 'plus']) standards.push(await db.insertInto('standard_products').values({
    name: `ChatGPT ${tier}`, canonical_family: 'openai', canonical_product: 'chatgpt', canonical_tier: tier,
    standard_key: buildCanonicalStandardKey({ family: 'openai', product: 'chatgpt', tier }), verification_state: 'verified',
  }).returningAll().executeTakeFirstOrThrow());
  const source = { name: 'ChatGPT Plus', description: 'Recharge your own account for 30 days', spec: '30 days' };
  const products = [];
  for (let i = 0; i < 2; i++) products.push(await db.insertInto('products').values({
    shop_id: shop.id, external_id: String(i), name: source.name, source_name: source.name,
    source_description: source.description, spec: source.spec, source_data: jsonb({ evidence: source.description }),
    normalized_key: `fixture-${i}`, url: shop.url, content_fingerprint: productContentFingerprint(source),
    content_version: 3n, standardization_revision: 4n,
  }).returningAll().executeTakeFirstOrThrow());
  const product = products[0]!, other = products[1]!, old = standards[0]!, target = standards[1]!;
  const facts = [{ name: 'duration', value: '30 days', evidence: [{ path: 'name', quote: source.name }] }];
  const features = { ...buildMembershipFeatures(facts, await withMembershipSource(db, product), ['region'], 'account'),
    retainedAudit: { note: 'keep validated evidence' } };
  await db.updateTable('products').set({ membership_features: jsonb(features as unknown as JsonValue) })
    .where('id', '=', product.id).execute();
  await db.insertInto('product_tags').values({ product_id: product.id, name: 'duration', value: jsonb('30 days') }).execute();
  await db.insertInto('standard_product_members').values(products.map(p => ({
    product_id: p.id, standard_product_id: old.id, assignment_source: 'ai', publication_state: 'published' as const,
  }))).execute();
  const history = [];
  for (const [index, p] of [product, product, product, other].entries()) history.push(
    await db.insertInto('offer_price_history').values({
      product_id: p.id, standard_product_id: old.id, content_version: index === 2 ? 2n : 3n,
      name: index === 2 ? 'Former ChatGPT subscription' : `  ${source.name.toUpperCase()}  `,
      spec: source.spec, price: `${20 + index}.125`, currency: 'CNY', quantity: index + 1, payment_method: 'alipay',
      settlement_kind: index === 1 ? 'estimated' : 'verified', verified_at: new Date(`2026-11-${20 + index}T01:02:03.123Z`),
    }).returningAll().executeTakeFirstOrThrow(),
  );
  const correction: ProductAssignmentCorrectionDto = {
    mode: 'preview', reason: 'Reviewed subscription and selected historical evidence', membershipKind: 'top_up',
    membershipEvidence: [{ path: 'sourceData.evidence', quote: source.description }],
    history: [{ id: String(history[0]!.id) }, { id: String(history[1]!.id) }],
  };
  const repo = new ProductsRepository(db);
  const preview = async (request = correction) => {
    const result = await repo.assignStandardProduct(product.id, target.id, undefined, false, request);
    assert.equal(result?.mode, 'preview');
    if (result?.mode !== 'preview') throw new Error('Missing correction preview');
    return result;
  };
  const apply = async (fingerprint: string, request = correction) => repo.assignStandardProduct(
    product.id, target.id, undefined, false, { ...request, mode: 'apply', fingerprint },
  );
  return { repo, product, other, shop, old, target, features, history, correction, preview, apply };
}

async function state(db: Kysely<DatabaseSchema>) {
  return {
    products: await db.selectFrom('products').selectAll().orderBy('id').execute(),
    tags: await db.selectFrom('product_tags').selectAll().orderBy('id').execute(),
    members: await db.selectFrom('standard_product_members').selectAll().orderBy('product_id').execute(),
    standards: await db.selectFrom('standard_products').selectAll().orderBy('id').execute(),
    history: await db.selectFrom('offer_price_history').selectAll().orderBy('id').execute(),
    decisions: await db.selectFrom('product_standardization_decisions').selectAll().orderBy('id').execute(),
    events: await db.selectFrom('product_change_events').selectAll().orderBy('id').execute(),
    cache: await db.selectFrom('catalog_cache_versions').selectAll().execute(),
    catalog: await db.selectFrom('standardization_catalog_versions').selectAll().execute(),
    evidence: await sql`select * from product_ai_evidence`.execute(db).then(result => result.rows),
  };
}

test('editor context exposes current identity and validated evidence without changing a product', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    const before = await state(db);
    const context = await f.repo.membershipEditContext(f.product.id);
    assert.equal(context.standardProduct.id, String(f.old.id));
    assert.equal(context.membershipKind, null);
    assert.equal(context.version.revision, '4');
    assert(context.evidence.some(e => e.path === 'sourceData.evidence' && e.text.includes('Recharge your own account')));
    assert.deepEqual(context.allowedKinds, ['team_owner', 'team_seat', 'team_rotating', 'team_non_rotating']);
    assert.deepEqual(await state(db), before);
    await db.updateTable('standard_product_members').set({ publication_state: 'quarantined' }).where('product_id', '=', f.product.id).execute();
    await assert.rejects(f.repo.membershipEditContext(f.product.id),
      (error: unknown) => (error as { code?: string }).code === 'MEMBERSHIP_EDIT_UNAVAILABLE');
  });
});

test('editing the existing membership kind keeps identity and all historical facts and records an audit', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await db.updateTable('standard_product_members').set({ standard_product_id: f.target.id })
      .where('product_id', '=', f.product.id).execute();
    const context = await f.repo.membershipEditContext(f.product.id);
    assert(context.allowedKinds.includes('top_up_half_price'));
    const before = await state(db);
    const correction: ProductAssignmentCorrectionDto = {
      mode: 'preview', reason: '管理员核对当前交付与保障后更正',
      membershipKind: 'short_term',
      membershipEvidence: [{ path: context.evidence[0]!.path, quote: context.evidence[0]!.text }],
    };
    const preview = await f.repo.assignStandardProduct(f.product.id, f.target.id, undefined, false, correction);
    assert.equal(preview?.mode, 'preview');
    assert.deepEqual(await state(db), before);
    await f.repo.assignStandardProduct(f.product.id, f.target.id, undefined, false,
      { ...correction, mode: 'apply', fingerprint: preview!.fingerprint });
    const after = await state(db);
    assert.deepEqual(after.history, before.history);
    assert.deepEqual(after.tags, before.tags);
    assert.equal(after.members.find(m => m.product_id === f.product.id)?.standard_product_id, f.target.id);
    assert.equal(after.members.find(m => m.product_id === f.product.id)?.assignment_source, 'human');
    assert.equal(after.decisions.length, before.decisions.length + 1);
    const actual = await f.repo.membershipEditContext(f.product.id);
    assert.equal(actual.membershipKind, 'short_term');
  });
});

test('every editor evidence source is accepted by the correction payload with normalized titles and empty descriptions', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await db.updateTable('products').set({
      name: 'ChatGPT Plus 展示名称', source_name: 'ＧＰＴ Plus ３０天', source_description: '',
      source_data: jsonb({ evidence: '仅保障一天', enabled: true, empty: null, value: {},
        item: { id: 'not-evidence' }, 'warranty.text': '无法用点路径引用', duration: 1 }),
    }).where('id', '=', f.product.id).execute();
    const p = await db.selectFrom('products').selectAll().where('id', '=', f.product.id).executeTakeFirstOrThrow();
    const payload = buildExtractionPayload({ id: String(p.id), name: p.name, sourceName: p.source_name,
      description: p.source_description || undefined, spec: p.spec, category: p.source_category, sourceData: p.source_data });
    const context = await f.repo.membershipEditContext(p.id);
    assert.equal(context.name, p.name);
    assert.equal(context.evidence.find(e => e.path === 'name')?.text, payload.name);
    assert(context.evidence.some(e => e.path === 'sourceData.evidence' && e.text === '仅保障一天'));
    for (const line of context.evidence) validateTagCitations([{ path: line.path, quote: line.text }], payload);
  });
});

test('editor context detects supplemental evidence and shop source changes before preview', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await db.updateTable('standard_product_members').set({ standard_product_id: f.target.id })
      .where('product_id', '=', f.product.id).execute();
    await db.updateTable('products').set({ membership_features: null }).where('id', '=', f.product.id).execute();
    const original = await f.repo.membershipEditContext(f.product.id);
    const correction: ProductAssignmentCorrectionDto = {
      mode: 'preview', reason: '人工核对', membershipKind: 'short_term',
      membershipEvidence: [{ path: 'name', quote: 'ChatGPT Plus' }],
    };
    const baseline = await f.repo.assignStandardProduct(f.product.id, f.target.id, undefined, false, correction);
    assert(baseline?.mode === 'preview');
    assert.equal(baseline.contextFingerprint, original.contextFingerprint);
    await db.updateTable('products').set({ source_data: jsonb({ evidence: 'Recharge your own account for 30 days', terms: '仅保一天' }) })
      .where('id', '=', f.product.id).execute();
    const changed = await f.repo.assignStandardProduct(f.product.id, f.target.id, undefined, false, correction);
    assert(changed?.mode === 'preview');
    assert.notEqual(changed.contextFingerprint, original.contextFingerprint);
    const current = await f.repo.membershipEditContext(f.product.id);
    await db.updateTable('shops').set({ url: 'https://changed.invalid' }).where('id', '=', f.shop.id).execute();
    const moved = await f.repo.assignStandardProduct(f.product.id, f.target.id, undefined, false, correction);
    assert(moved?.mode === 'preview');
    assert.notEqual(moved.contextFingerprint, current.contextFingerprint);
  });
});

test('a membership correction replaces prior classification citations with current reviewed evidence', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await db.updateTable('products').set({ membership_features: jsonb({ ...f.features,
      evidence: [...f.features.evidence, { name: 'membership_kind', value: 'account', path: 'name', quote: 'ChatGPT Plus' }],
    } as unknown as JsonValue) }).where('id', '=', f.product.id).execute();
    const membershipEvidence = [{ path: 'sourceData.evidence', quote: 'Recharge your own account for 30 days' }];
    const correction = { ...f.correction, membershipEvidence };
    await f.apply((await f.preview(correction)).fingerprint, correction);
    const p = await db.selectFrom('products').selectAll().where('id', '=', f.product.id).executeTakeFirstOrThrow();
    const features = readCurrentMembershipFeatures(p.membership_features, await withMembershipSource(db, p))!;
    assert.deepEqual(features.evidence.filter(e => e.name === 'membership_kind'), membershipEvidence.map(e => ({
      name: 'membership_kind', value: 'top_up', ...e,
    })));
    assert.deepEqual(features.tags, f.features.tags);
  });
});

test('membership corrections require citations from the current original offer', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    for (const membershipEvidence of [undefined, [], [{ path: 'name', quote: 'not in this offer' }]]) {
      const correction = { ...f.correction, membershipEvidence };
      await assert.rejects(f.preview(correction), { code: 'INVALID_CORRECTION_MEMBERSHIP_EVIDENCE' });
    }
  });
});

test('same historical title with a different selected SKU still requires explicit reviewed evidence', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await db.updateTable('offer_price_history').set({ spec: 'different plan selected' }).where('id', '=', f.history[0]!.id).execute();
    await assert.rejects(f.preview(), { code: 'CORRECTION_HISTORY_EVIDENCE_REQUIRED' });
  });
});

test('identical historical title and SKU cannot substitute for reviewing an older source version', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await db.updateTable('offer_price_history').set({ content_version: 1n }).where('id', '=', f.history[0]!.id).execute();
    await assert.rejects(f.preview(), { code: 'CORRECTION_HISTORY_EVIDENCE_REQUIRED' });
  });
});

test('fresh manual citations can replace stale membership provenance without copying its old evidence', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await db.updateTable('products').set({ membership_features: jsonb({ ...f.features,
      fingerprint: 'old-source', source: { ...f.features.source, url: 'https://old.invalid' },
    } as unknown as JsonValue) }).where('id', '=', f.product.id).execute();
    await f.apply((await f.preview()).fingerprint);
    const p = await db.selectFrom('products').selectAll().where('id', '=', f.product.id).executeTakeFirstOrThrow();
    const features = readCurrentMembershipFeatures(p.membership_features, await withMembershipSource(db, p))!;
    assert.equal(features.decision.kind, 'top_up');
    assert.deepEqual(features.evidence, f.correction.membershipEvidence!.map(e => ({ name: 'membership_kind', value: 'top_up', ...e })));
    assert.equal(features.source.url, f.shop.url);
  });
});

test('preview is read-only; apply publishes human membership, retains evidence, audits before-images and changes only selected history ownership', async () => {
  await withDatabase(async db => {
    const f = await seed(db), before = await state(db), preview = await f.preview();
    assert.match(preview.fingerprint, /^[0-9a-f]{64}$/u);
    assert.deepEqual(await state(db), before);
    assert.deepEqual(await f.preview(), preview, 'preview is stable with the same state');
    const result = await f.apply(preview.fingerprint);
    assert.equal(result?.mode, 'apply');
    const after = await state(db), product = after.products.find(p => p.id === f.product.id)!;
    assert.equal(product.standardization_revision, f.product.standardization_revision + 1n);
    assert.equal(product.content_version, f.product.content_version);
    assert.equal(product.content_fingerprint, f.product.content_fingerprint);
    const features = readCurrentMembershipFeatures(product.membership_features, await withMembershipSource(db, product));
    assert.ok(features);
    assert.equal(features.decision.kind, 'top_up');
    assert.ok(features.topUpPolicyVersion);
    assert.deepEqual(product.membership_features, {
      ...f.features, revision: '5', decision: { kind: 'top_up', reason: 'llm_reviewed' }, topUpPolicyVersion: features.topUpPolicyVersion,
      evidence: [...f.features.evidence, ...f.correction.membershipEvidence!.map(e => ({ name: 'membership_kind', value: 'top_up', ...e }))],
    });
    assert.deepEqual(after.tags, before.tags);
    assert.deepEqual(after.history, before.history.map(row => f.correction.history!.some(item => item.id === String(row.id))
      ? { ...row, standard_product_id: f.target.id } : row));
    assert.deepEqual(after.products.find(p => p.id === f.other.id), before.products.find(p => p.id === f.other.id));
    assert.deepEqual(after.members.find(p => p.product_id === f.other.id), before.members.find(p => p.product_id === f.other.id));
    assert.equal(after.members.find(p => p.product_id === f.product.id)!.assignment_source, 'human');
    assert.equal(after.members.find(p => p.product_id === f.product.id)!.publication_state, 'published');
    assert.equal(after.decisions.length, 1);
    assert.equal(after.decisions[0]!.source, 'application');
    assert.equal(after.decisions[0]!.previous_standard_product_id, f.old.id);
    assert.equal(after.events.length, 1);
    const audit = (after.events[0]!.payload as { assignmentCorrection: Record<string, JsonValue> }).assignmentCorrection;
    assert.deepEqual(audit.before, preview.before);
    assert.deepEqual(audit.changes, preview.changes);
    assert.equal(audit.fingerprint, preview.fingerprint);
    assert.equal(after.cache[0]!.version, before.cache[0]!.version + 1n);
    assert.equal(after.catalog[0]!.version, before.catalog[0]!.version + 1n);
    assert.deepEqual(after.evidence, before.evidence);
    await assert.rejects(f.apply(preview.fingerprint), { code: 'ASSIGNMENT_CORRECTION_STALE' });
    assert.deepEqual(await state(db), after);
  });
});

for (const change of ['evidence', 'contentVersion', 'fingerprint', 'revision', 'member', 'target', 'history', 'source', 'tags'] as const) {
  test(`apply refuses stale ${change} without partial writes`, async () => {
    await withDatabase(async db => {
      const f = await seed(db), preview = await f.preview();
      if (change === 'evidence') await db.updateTable('products').set({ source_description: 'Changed evidence without a version update' }).where('id', '=', f.product.id).execute();
      if (change === 'contentVersion') await db.updateTable('products').set({ content_version: 99n }).where('id', '=', f.product.id).execute();
      if (change === 'fingerprint') await db.updateTable('products').set({ content_fingerprint: 'changed' }).where('id', '=', f.product.id).execute();
      if (change === 'revision') await db.updateTable('products').set({ standardization_revision: 9n }).where('id', '=', f.product.id).execute();
      if (change === 'member') await db.updateTable('standard_product_members').set({ decision_version: 10n }).where('product_id', '=', f.product.id).execute();
      if (change === 'target') await db.updateTable('standard_products').set({ catalog_definition: 'Changed target definition' }).where('id', '=', f.target.id).execute();
      if (change === 'history') await sql`update offer_price_history set verified_at=verified_at + interval '1 microsecond' where id=${f.history[0]!.id}`.execute(db);
      if (change === 'source') await db.updateTable('shops').set({ url: 'https://changed.invalid' }).where('id', '=', f.shop.id).execute();
      if (change === 'tags') await db.updateTable('product_tags').set({ value: jsonb('31 days') }).where('product_id', '=', f.product.id).execute();
      const beforeApply = await state(db);
      await assert.rejects(f.apply(preview.fingerprint));
      assert.deepEqual(await state(db), beforeApply);
    });
  });
}

test('history selection rejects empty, duplicate, missing, unrelated and unreviewed old-title records', async () => {
  await withDatabase(async db => {
    const f = await seed(db), before = await state(db);
    for (const history of [[], [{ id: String(f.history[3]!.id) }], [{ id: '999999' }],
      [{ id: String(f.history[0]!.id) }, { id: String(f.history[0]!.id) }],
      [{ id: String(f.history[2]!.id) }],
      [{ id: String(f.history[2]!.id), historicalEvidence: { name: 'Wrong title', spec: f.history[2]!.spec, reason: 'Reviewed' } }],
    ]) await assert.rejects(f.preview({ ...f.correction, history }));
    assert.deepEqual(await state(db), before);
    const reviewed = { ...f.correction, history: [{ id: String(f.history[2]!.id),
      historicalEvidence: { name: f.history[2]!.name, spec: f.history[2]!.spec, reason: 'Reviewed original sale record and confirmed same plan' } }] };
    const preview = await f.preview(reviewed);
    await assert.rejects(f.apply(preview.fingerprint, f.correction), { code: 'ASSIGNMENT_CORRECTION_STALE' });
    await f.apply(preview.fingerprint, reviewed);
    assert.deepEqual((await state(db)).history, before.history.map(row => row.id === f.history[2]!.id
      ? { ...row, standard_product_id: f.target.id } : row));
  });
});

for (const failure of ['audit', 'catalog']) test(`${failure} failure rolls back decision, feature, membership, history and caches`, async () => {
  await withDatabase(async db => {
    const f = await seed(db), preview = await f.preview(), before = await state(db);
    await sql`create function reject_correction() returns trigger language plpgsql as $$ begin raise exception 'injected correction audit failure'; end $$`.execute(db);
    if (failure === 'audit') await sql`create trigger reject_correction before insert on product_change_events for each row execute function reject_correction()`.execute(db);
    else await sql`create trigger reject_correction before update on standardization_catalog_versions for each row execute function reject_correction()`.execute(db);
    await assert.rejects(f.apply(preview.fingerprint), /injected correction audit failure/);
    assert.deepEqual(await state(db), before);
  });
});

test('kind correction refuses non-AI or invalid targets even with conflict override', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    for (const identity of [
      { family: 'mail', product: 'gmail', tier: 'free' },
      { family: 'openai', product: 'chatgpt', tier: 'invented' },
    ]) {
      const target = await db.insertInto('standard_products').values({
        name: 'Other target', canonical_family: identity.family, canonical_product: identity.product, canonical_tier: identity.tier,
        standard_key: buildCanonicalStandardKey(identity), verification_state: 'verified',
      }).returning('id').executeTakeFirstOrThrow();
      await assert.rejects(f.repo.assignStandardProduct(f.product.id, target.id, undefined, true, f.correction), { code: 'CORRECTION_MEMBERSHIP_TARGET_INVALID' });
    }
  });
});

test('missing features can acquire reviewed kind with current source and top-up policy; omitted history never changes historical rows', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    await db.updateTable('products').set({ membership_features: null }).where('id', '=', f.product.id).execute();
    const correction = { ...f.correction, history: undefined, membershipKind: 'top_up_half_price' as const };
    const before = await state(db), preview = await f.preview(correction);
    await f.apply(preview.fingerprint, correction);
    const product = await db.selectFrom('products').selectAll().where('id', '=', f.product.id).executeTakeFirstOrThrow();
    const features = readCurrentMembershipFeatures(product.membership_features, await withMembershipSource(db, product));
    assert.equal(features?.decision.kind, 'top_up_half_price');
    assert.ok(features?.topUpPolicyVersion);
    assert.deepEqual(features.source, { url: f.shop.url, protocol: f.shop.protocol, platform: f.shop.platform });
    assert.deepEqual((await state(db)).history, before.history);
    assert.deepEqual((await state(db)).tags, before.tags);
  });
});

test('ordinary assignment preserves current features and never corrects historical records', async () => {
  await withDatabase(async db => {
    const f = await seed(db), before = await state(db);
    assert.equal(await f.repo.assignStandardProduct(f.product.id, f.target.id), undefined);
    const after = await state(db);
    assert.deepEqual(after.history, before.history);
    assert.deepEqual(after.tags, before.tags);
    assert.deepEqual(after.products[0]!.membership_features, { ...f.features, revision: '5' });
    assert.deepEqual(after.events, before.events);
  });
});

test('history-only correction preserves valid features and requires a non-null target', async () => {
  await withDatabase(async db => {
    const f = await seed(db), correction = { ...f.correction, membershipKind: undefined };
    await assert.rejects(f.repo.assignStandardProduct(f.product.id, null, undefined, false, correction), { code: 'INVALID_ASSIGNMENT_CORRECTION' });
    const preview = await f.preview(correction);
    await f.apply(preview.fingerprint, correction);
    const product = await db.selectFrom('products').selectAll().where('id', '=', f.product.id).executeTakeFirstOrThrow();
    assert.deepEqual(product.membership_features, { ...f.features, revision: '5' });
  });
});

test('manual review replaces an obsolete top-up policy and switching away removes it', async () => {
  await withDatabase(async db => {
    const f = await seed(db);
    const current = buildMembershipFeatures([], await withMembershipSource(db, f.product), [], 'top_up');
    await db.updateTable('products').set({ membership_features: jsonb({ ...current, topUpPolicyVersion: 'obsolete' } as unknown as JsonValue) })
      .where('id', '=', f.product.id).execute();
    const reviewed = await f.preview();
    assert.equal(reviewed.mode, 'preview');
    await db.updateTable('products').set({ membership_features: jsonb(current as unknown as JsonValue) }).where('id', '=', f.product.id).execute();
    const correction = { ...f.correction, membershipKind: 'account' as const };
    await f.apply((await f.preview(correction)).fingerprint, correction);
    const product = await db.selectFrom('products').selectAll().where('id', '=', f.product.id).executeTakeFirstOrThrow();
    const { topUpPolicyVersion: _policy, ...expected } = current;
    assert.deepEqual(product.membership_features, { ...expected, revision: '5', decision: { kind: 'account', reason: 'llm_reviewed' },
      evidence: f.correction.membershipEvidence!.map(e => ({ name: 'membership_kind', value: 'account', ...e })) });
    assert.ok(readCurrentMembershipFeatures(product.membership_features, await withMembershipSource(db, product)));
  });
});

test('a concurrent source writer refuses apply promptly without blocking unrelated products', async () => {
  await withDatabase(async (db, schema) => {
    const f = await seed(db), preview = await f.preview(), before = await state(db);
    const connection = await admin.connect();
    try {
      await connection.query('begin');
      await connection.query(`select id from "${schema}".shops where id=$1 for update`, [String(f.shop.id)]);
      await assert.rejects(f.apply(preview.fingerprint), { code: 'CORRECTION_SOURCE_CHANGED' });
      assert.deepEqual(await state(db), before);
    } finally { await connection.query('rollback'); connection.release(); }
    await f.apply(preview.fingerprint);
  });
});
