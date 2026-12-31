import test from 'node:test';
import assert from 'node:assert/strict';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { ProductsRepository } from '../src/products/products.repository.js';
import type { DatabaseSchema } from '../src/database/types.js';
import { productContentFingerprint } from '../src/standardization/fingerprint.js';
import { buildCanonicalStandardKey } from '../src/standardization/canonical-key.js';

const product = {id:11n,shop_id:3n,name:'ChatGPT Pro 5x',source_name:'ChatGPT Pro 5x',source_description:'Original body',content_fingerprint:productContentFingerprint({name:'ChatGPT Pro 5x',description:'Original body',spec:'monthly'}),spec:'monthly',source_category:'',source_data:{},content_version:1n,standardization_revision:3n};
function fixture(options: {
  currentMembershipStandardProductId?: bigint | null;
  candidateStandardHasPublishedMember?: boolean;
} = {}) {
  const events: string[] = [];
  const queries: CompiledQuery[] = [];
  let storedProduct = { ...product };
  class Driver extends DummyDriver {
    async beginTransaction() { events.push('begin'); }
    async commitTransaction() { events.push('commit'); }
    async rollbackTransaction() { events.push('rollback'); }
    async acquireConnection(): Promise<any> {
      return { executeQuery: async (query: CompiledQuery) => {
        queries.push(query);
        if(query.sql.startsWith('select') && query.sql.includes('sourceChangeReuse')) return {rows:[]};
        if(query.sql.startsWith('select') && query.sql.includes('inner join "shops"') && query.sql.endsWith('for update of "products"')) {
          return {rows:[{...storedProduct,membership_features:null,shop_url:'https://shop.invalid',shop_protocol:null,shop_platform:'test'}]};
        }
        if(query.sql.startsWith('select') && query.sql.includes('"products"')) return {rows:[storedProduct]};
        if(query.sql.startsWith('update "products" as "p"')) return {rows:[],numAffectedRows:0n};
        if(query.sql.startsWith('update "products"')) {
          const updates=Object.fromEntries([...query.sql.matchAll(/"([^"]+)" = \$(\d+)/g)].map(([,key,index])=>[key,query.parameters[Number(index)-1]]));
          storedProduct = { ...storedProduct, ...updates };
          return {rows:[storedProduct],numAffectedRows:1n};
        }
        if(query.sql.startsWith('insert into "product_change_events"')) {events.push('event');return {rows:[{id:31n}]};}
        if(query.sql.includes("pg_notify('product_evidence_changed'")) {events.push('notify');return {rows:[]};}
        if(query.sql.startsWith('select') && query.sql.includes('from "standard_product_members"')) {
          return {rows:options.currentMembershipStandardProductId === null || options.currentMembershipStandardProductId === undefined
            ? []
            : [{standard_product_id:options.currentMembershipStandardProductId}]};
        }
        if(query.sql.startsWith('select') && query.sql.includes('"standard_products"')) return {rows:[{id:4n,name:'ChatGPT Pro 5x',catalog_definition:'Approved ChatGPT Pro 5x subscription',canonical_family:'openai',canonical_product:'chatgpt',canonical_tier:'pro_5x',standard_key:buildCanonicalStandardKey({family:'openai',product:'chatgpt',tier:'pro_5x'}),verification_state:'verified',has_published_member:options.candidateStandardHasPublishedMember ?? true}]};
        if(query.sql.startsWith('select') && query.sql.includes('from "standardization_catalog_versions"')) return {rows:[{version:1n,alias_policy_version:'catalog-sms-20260919-v2'}]};
        if(query.sql.includes('update catalog_cache_versions')) {events.push('cache'); return {rows:[{version:2n}]};}
        if(query.sql.includes('update standardization_catalog_versions')) return {rows:[{version:2n,alias_policy_version:'catalog-sms-20260919-v2'}]};
        return {rows:[],numAffectedRows:1n};
      }};
    }
  }
  const db = new Kysely<DatabaseSchema>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>new Driver(),createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}});
  return {db,events,queries};
}

test('assignment, withdrawal and tag edits advance revision and invalidate the catalog',async()=>{
  for(const action of ['assignment','withdrawal','tags','clear-tags']){
    const f=fixture(action==='withdrawal'
      ? {currentMembershipStandardProductId:4n,candidateStandardHasPublishedMember:false}
      : {});
    const repository=new ProductsRepository(f.db);
    if(action==='assignment') await repository.assignStandardProduct(11n,4n);
    else if(action==='withdrawal') await repository.assignStandardProduct(11n,null);
    else await repository.replaceTags(11n,action==='clear-tags'?[]:[{name:'duration',value:365}]);
    assert.match(f.queries[0]!.sql,/select.*from "products".*for no key update/);
    assert.ok(f.events.includes('cache'));
    assert.ok(f.queries.some(query=>query.sql.startsWith('update "products"')&&query.sql.includes('"standardization_revision" = standardization_revision + 1')),action);
    assert.equal(f.queries.some(query=>query.sql.includes('standardization_locked')),false,action);
    assert.equal(f.events.includes('notify'),false,action);
    if(action==='withdrawal') assert.equal(f.queries.some(query=>query.sql.startsWith('insert into "standard_product_members"')),false);
    if(action==='assignment'||action==='withdrawal'){
      const decision=f.queries.find(query=>query.sql.startsWith('insert into "product_standardization_decisions"'))!;
      assert.ok(decision.parameters.includes(product.standardization_revision+1n),action);
      assert.ok(f.queries.some(query=>query.sql.includes('update standardization_catalog_versions')),action);
      const change=f.queries.find(query=>query.sql.startsWith('insert into "catalog_index_changes"'))!;
      assert.ok(change,action);
      assert.ok(change.parameters.includes('upsert'),action);
    }
    await f.db.destroy();
  }
});

test('editing evidence versions the product and atomically queues its new fingerprint',async()=>{
  const f=fixture();
  await new ProductsRepository(f.db).update(11n,{description:'Annual source body'});
  assert.deepEqual(f.events,['begin','event','notify','cache','commit']);
  const fingerprint=productContentFingerprint({name:product.name,description:'Annual source body',spec:product.spec});
  const update=f.queries.find(query=>query.sql.startsWith('update "products"'))!;
  assert.ok(update.parameters.includes(fingerprint));
  assert.ok(update.parameters.includes(2n));
  assert.ok(update.parameters.includes(4n));
  assert.match(update.sql,/content_changed_at/);
  const event=f.queries.find(query=>query.sql.startsWith('insert into "product_change_events"'))!;
  assert.ok(event.parameters.includes('evidence_changed'));
  assert.ok(event.parameters.includes(fingerprint));
  assert.ok(event.parameters.includes(2n));
  assert.ok(f.queries.some(query=>query.sql.startsWith('delete from "standard_product_members"')));
  assert.ok(f.queries.some(query=>query.sql.startsWith('delete from "product_tags"')));
  assert.deepEqual(f.queries.find(query=>query.sql.includes("pg_notify('product_evidence_changed'"))!.parameters,['11']);
  await f.db.destroy();
});

test('cosmetic and quote evidence changes preserve publication and revision without enqueueing',async()=>{
  for(const input of [{spec:' monthly ',sourceData:{price:123}},{imageUrl:'https://example.test/new.png'}]){
    const f=fixture();
    const updated=await new ProductsRepository(f.db).update(11n,input);
    assert.deepEqual(f.events,['begin','cache','commit']);
    assert.equal(f.queries.some(query=>query.sql.startsWith('delete from "standard_product_members"')),false);
    const update=f.queries.find(query=>query.sql.startsWith('update "products" set '))!;
    assert.ok(update);
    assert.equal(update.sql.includes('"standardization_revision" ='),false);
    assert.equal(updated?.standardization_revision,3n);
    assert.equal(updated?.content_version,1n);
    await f.db.destroy();
  }
});
