import assert from 'node:assert/strict';
import test from 'node:test';
import { classifySourceChange } from '../src/standardization/source-change.js';

const before = {
  name: 'ChatGPT Plus 账号', spec: '订阅: 1个月', sourceCategory: '会员',
  sourceData: { content: '交付ChatGPT Plus账号密码。', warranty_info: '质保期限: 7天' },
};
const after = { ...before, sourceData: { ...before.sourceData, warranty_info: '质保期限: 14天' } };

test('proves only bounded explicit attribute values changed across the whole evidence', () => {
  assert.deepEqual(classifySourceChange(before, after), {
    kind: 'attributes_only', changes: [{ path: 'sourceData.warranty_info', before: '质保期限: 7天', after: '质保期限: 14天' }],
  });
  assert.equal(classifySourceChange({ ...before, description: '交付时间: 2小时' },
    { ...before, description: '交付时间: 4小时' }).kind, 'attributes_only');
});

test('transport metadata and formatting alone need no new processing', () => {
  assert.equal(classifySourceChange(before, { ...before, sourceData: { ...before.sourceData, price: 9, fetchedAt: 'later' } }).kind, 'unchanged');
});

test('unquoted contradictions, plans, quantities, terms and unknown fields never pass the attribute proof', () => {
  for (const next of [
    { ...after, name: 'Claude Pro 账号' },
    { ...after, spec: '订阅: 12个月' },
    { ...after, sourceCategory: '其他' },
    { ...after, sourceData: { ...after.sourceData, content: '实际只交付Free账号。' } },
    { ...after, sourceData: { ...after.sourceData, content: '交付ChatGPT Plus账号密码。套餐20变成200。' } },
    { ...after, sourceData: { ...after.sourceData, unknown: 'new identity condition' } },
    { ...after, sourceData: { ...after.sourceData, warranty_info: '订阅期限: 14天' } },
    { ...after, sourceData: { ...after.sourceData, warranty_info: '质保期限: 14天，实际只有Free' } },
    { ...after, sourceData: { ...after.sourceData, warranty_info: '质保期限: 0天' } },
  ]) assert.equal(classifySourceChange(before, next).kind, 'identity_review', JSON.stringify(next));
});

test('attribute labels embedded in identity conditions are not independent offer facts', () => {
  for (const content of ['套餐取决于质保期限。', '交付时间决定正式档位。', '质保期限就是订阅期限。']) {
    assert.equal(classifySourceChange({ ...before, sourceData: { ...before.sourceData, content } },
      { ...after, sourceData: { ...after.sourceData, content } }).kind, 'identity_review');
  }
});

test('a description must not hide changed supplemental evidence used by extraction', () => {
  const prior = { ...before, description: '商品正文', sourceData: { ...before.sourceData, evidence: '另有Plus账号说明' } };
  const next = { ...after, description: '商品正文', sourceData: { ...after.sourceData, evidence: '实际只交付Free账号' } };
  assert.equal(classifySourceChange(prior, next).kind, 'identity_review');
});
