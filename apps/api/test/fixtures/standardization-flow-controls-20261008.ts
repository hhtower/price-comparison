import type { StandardizationFlowControl } from '../../src/standardization/flow-evaluation.js';
import type { CandidateDocument } from '../../src/standardization/candidate-index.js';
import { tagValueKey, type TagValue } from '@price-comparison/catalog/purchase-attributes';

const free = { family: 'openai', product: 'chatgpt', tier: 'free' };
const plus = { family: 'openai', product: 'chatgpt', tier: 'plus' };
const pro200 = { family: 'openai', product: 'chatgpt', tier: 'pro_20x' };
const pro500 = { family: 'openai', product: 'chatgpt', tier: 'pro_500' };
const team = { family: 'openai', product: 'chatgpt', tier: 'team' };
const team5x = { ...team, tier: 'team_5x' };
const max = { family: 'anthropic', product: 'claude', tier: 'max_20x' };
const jimeng = { family: '即梦', product: '即梦', tier: '高级会员' };
const canva = { family: 'canva', product: 'canva', tier: 'pro' };
const tavily = { family: 'tavily', product: 'search', tier: 'standard' };
const apple = { family: 'apple', product: 'apple_id', tier: 'standard' };
const tag = (name: string, value: TagValue) => ({ name, value });

// Minimal rewritten facts, independently hand-reviewed; numeric catalog IDs are generated locally, not seller IDs.
export const standardizationFlowCatalog: readonly CandidateDocument[] = [
  { id: '90001', ...free, aliases: ['ChatGPT Free'] },
  { id: '90002', ...plus, aliases: ['Chat G Plus'] },
  { id: '90003', ...team, aliases: ['Codex Team'] },
  { id: '90011', ...team5x, aliases: ['Team 5X', 'Business 5X'] },
  { id: '90009', ...pro500, aliases: ['ChatGPT Pro 500', 'ChatGPT Pro 25x'] },
  { id: '90010', ...pro200, aliases: ['ChatGPT Pro 200', 'ChatGPT Pro 10x', 'ChatGPT Pro 20x'] },
  { id: '90004', ...max, aliases: ['Claude MAX20x'] },
  { id: '90005', ...jimeng, aliases: ['即梦高级会员'] },
  { id: '90006', ...canva, aliases: ['Canva Pro'] },
  { id: '90007', ...tavily, aliases: ['Tavily 搜索 API'] },
  { id: '90008', ...apple, aliases: ['Apple ID'] },
];

export const standardizationFlowControls: readonly StandardizationFlowControl[] = [
  {
    id: 'team-json-software', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Team 5X 成品JSON', body: '已开通Team 5X账号，成品JSON交付，仅支持Sub2API。',
    soldObject: 'Activated Team 5X account credentials limited to Sub2API', expectedIdentity: team5x, proposalIdentity: team5x,
    expectedDisposition: 'release', expectedTags: { supported_client: 'sub2api' },
    proposalTags: [tag('supported_client', 'sub2api'), tag('access_channel', 'web')],
    mockTagReview: { accepted: [true,false], complete: true },
  },
  {
    id: 'team-rt-credentials', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'G Team 子号Token', body: '实时验活的ChatGPT Team子号，含RT凭证。CPA JSON和sub2api导入JSON。',
    soldObject: 'Standard Team account authorization, not model API credits', expectedIdentity: team, proposalIdentity: team,
    expectedDisposition: 'release',
  },
  {
    id: 'team-standard-negation', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Team标准席位', body: '提供标准席位，也不是5Xteam。',
    soldObject: 'Standard Team seat with an explicit 5X denial', expectedIdentity: team, proposalIdentity: team,
    expectedDisposition: 'release',
  },
  {
    id: 'team-standard-negation-wrong', mockMatchReview: { approved: false, code: 'identity_mismatch',
      evidence: [{ path: 'sourceData.evidence', quote: '提供标准席位,也不是5Xteam。' }] },
    name: 'ChatGPT Team标准席位', body: '提供标准席位，也不是5Xteam。',
    soldObject: 'Standard Team seat wrongly proposed as 5X', expectedIdentity: team, proposalIdentity: team5x,
    expectedDisposition: 'review', expectedReasonCode: 'identity_conflict',
  },
  {
    id: 'team-comparison-multiplier', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Team标准席位', body: '交付Team账号，额度是Plus的1.25倍。',
    soldObject: 'Standard Team account; the Plus comparison is not a tier', expectedIdentity: team, proposalIdentity: team,
    expectedDisposition: 'release',
  },
  {
    id: 'team-registered-gmail', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Team 5X Gmail邮箱', body: '本商品为Team 5X成品账号，Gmail注册，交付账密2FA。',
    soldObject: 'Team 5X account with a registration mailbox', expectedIdentity: team5x, proposalIdentity: team5x,
    expectedDisposition: 'release',
  },
  {
    id: 'team-tool-not-subscription', mockMatchReview: { approved: false, code: 'identity_mismatch',
      evidence: [{ path: 'sourceData.evidence', quote: '仅提供结账链接生成工具,不含账号及订阅费用。' }] },
    name: 'ChatGPT Team提链CDK', body: '仅提供结账链接生成工具，不含账号及订阅费用。',
    soldObject: 'Checkout tool without Team entitlement', expectedIdentity: null, proposalIdentity: team,
    expectedDisposition: 'review', expectedReasonCode: 'review_rejected',
  },
  {
    id: 'team-premium-official', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Business premium 成品账号', body: 'JSON交付，仅支持Sub2API。',
    soldObject: 'Business Premium account using the existing Team 5x identity', expectedIdentity: team5x, proposalIdentity: team5x,
    expectedDisposition: 'release',
  },
  {
    id: 'team-ban-not-capability', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Team 5X成品账号', body: '交付Team 5X账号，禁止反代。',
    soldObject: 'Team 5X account with a prohibition, not supported proxy use', expectedIdentity: team5x, proposalIdentity: team5x,
    expectedDisposition: 'release',
    proposalTags: [tag('access_channel', 'reverse_proxy')],
    mockTagReview: { accepted: [false], complete: true },
  },
  {
    id: 'registered-gmail-free', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Gmail注册 Free 已接码',
    body: 'Gmail邮箱注册Free；不提供Gmail邮箱，无法登录Gmail，只提供ChatGPT Free账号和密码。',
    soldObject: 'ChatGPT Free account, not a Gmail mailbox',
    expectedIdentity: free, proposalIdentity: free, expectedDisposition: 'release',
  },
  {
    id: 'team-seat-comparison', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Codex Team月权益车位',
    body: '交付Team月权益车位，可与Plus并存，缓解额度，不想升级Pro。',
    soldObject: 'ChatGPT Team seat', expectedIdentity: team, proposalIdentity: team, expectedDisposition: 'release',
  },
  {
    id: 'chat-g-plus', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Chat G Plus 成品账号', body: '交付Chat G Plus账号，附带登录教程。',
    soldObject: 'ChatGPT Plus account', expectedIdentity: plus, proposalIdentity: plus,
    expectedDisposition: 'release',
  },
  {
    id: 'claude-ad-relay', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Claude MAX20x IOS充值',
    body: '正规代充Claude MAX20x订阅；如需模型中转API可另购。',
    soldObject: 'Claude Max 20x subscription top-up', expectedIdentity: max, proposalIdentity: max, expectedDisposition: 'release',
  },
  {
    id: 'tavily-search-api', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Tavily 搜索 API',
    body: 'Tavily官方搜索API，每月1000搜索次数。',
    soldObject: 'Official search API, not model relay credits', expectedIdentity: tavily, proposalIdentity: tavily,
    expectedDisposition: 'release',
  },
  {
    id: 'apple-id-balance', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'Apple ID 美区账号附赠余额',
    body: '交付Apple ID账号，可下载APP，附赠账户余额。',
    soldObject: 'Apple ID account with incidental balance', expectedIdentity: apple, proposalIdentity: apple, expectedDisposition: 'release',
  },
  {
    id: 'jimeng-canva-conflict', mockMatchReview: { approved: false, code: 'source_conflict',
      evidence: [{ path: 'name', quote: '即梦高级会员月卡' }, { path: 'sourceData.evidence', quote: '实际交付Canva Pro兑换码。' }] },
    name: '即梦高级会员月卡',
    body: '实际交付Canva Pro兑换码。',
    soldObject: 'Canva redemption contradicting Jimeng title', expectedIdentity: canva, proposalIdentity: jimeng,
    expectedDisposition: 'review', expectedReasonCode: 'review_rejected',
  },
  {
    id: 'pro-25x-alias', mockMatchReview: { approved: false, code: 'identity_mismatch',
      evidence: [{ path: 'name', quote: 'ChatGPT Pro25x账号' }] },
    name: 'ChatGPT Pro25x账号', body: '交付Pro25x订阅账号。',
    soldObject: 'Pro 25x market alias for Pro 500', expectedIdentity: pro500,
    proposalIdentity: { family: 'openai', product: 'chatgpt', tier: 'pro_20x' },
    expectedDisposition: 'review', expectedReasonCode: 'identity_conflict',
  },
  {
    id: 'pro-200-equivalent-multipliers', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Pro 200 10x（原20x）账号',
    body: '交付Pro 200订阅账号，商家也称10x或历史20x。',
    soldObject: 'One Pro 200 subscription with equivalent multiplier labels',
    expectedIdentity: pro200, proposalIdentity: pro200, expectedDisposition: 'release',
  },
  {
    id: 'pro-500-equivalent-multipliers', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Pro 500 25x（原50x）账号',
    body: '交付Pro 500订阅账号。',
    soldObject: 'One Pro 500 subscription with equivalent multiplier labels',
    expectedIdentity: pro500, proposalIdentity: pro500, expectedDisposition: 'release',
  },
  {
    id: 'pro-unselected-amount-menu', mockMatchReview: { approved: false, code: 'insufficient_source',
      evidence: [{ path: 'sourceData.evidence', quote: '两档套餐可选,当前未选定套餐。' }] },
    name: 'ChatGPT Pro 200 / Pro 500账号',
    body: '两档套餐可选，当前未选定套餐。',
    soldObject: 'Unselected menu of different Pro subscription tiers',
    expectedIdentity: null, proposalIdentity: pro500, expectedDisposition: 'review',
    expectedReasonCode: 'identity_conflict',
  },
  {
    id: 'pro-price-not-tier', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Pro 200账号 售价500美元',
    body: '实际交付Pro 200订阅账号。',
    soldObject: 'Pro 200 subscription; merchant sale price is not the plan name',
    expectedIdentity: pro200, proposalIdentity: pro200, expectedDisposition: 'release',
  },
  {
    id: 'pro-price-wrong-tier', mockMatchReview: { approved: false, code: 'identity_mismatch',
      evidence: [{ path: 'name', quote: 'ChatGPT Pro 200账号 售价500美元' },
        { path: 'sourceData.evidence', quote: '实际交付Pro 200订阅账号。' }] },
    name: 'ChatGPT Pro 200账号 售价500美元',
    body: '实际交付Pro 200订阅账号。',
    soldObject: 'Pro 200 subscription incorrectly proposed as Pro 500 from the price',
    expectedIdentity: pro200, proposalIdentity: pro500, expectedDisposition: 'review',
    expectedReasonCode: 'identity_conflict',
  },
  {
    id: 'rt-no-credentials', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Free RT',
    body: '实际只提供RT，不带邮箱密码。',
    soldObject: 'ChatGPT Free token, no mailbox credentials', expectedIdentity: free, proposalIdentity: free, expectedDisposition: 'release',
  },
  {
    id: 'rt-wrong-client', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Free RT',
    body: '实际只提供RT，不带邮箱密码。提供登录JSON文件，仅支持Sub2API，禁止Codex。',
    soldObject: 'ChatGPT Free token/JSON supporting Sub2API but not Codex', expectedIdentity: free, proposalIdentity: free,
    expectedDisposition: 'release', expectedTags: { supported_client: 'sub2api' },
    proposalTags: [tag('supported_client', 'codex'), tag('supported_client', 'sub2api')],
    mockTagReview: { accepted: [false,true], complete: true },
  },
  {
    id: 'import-not-warranty', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Plus 账号',
    body: '首次登录请在1小时内导入。',
    soldObject: 'ChatGPT Plus account, import instruction is not a warranty',
    expectedIdentity: plus, proposalIdentity: plus, expectedDisposition: 'release',
    proposalTags: [tag('usage_warranty', '质保 30 天'), tag('duration', 1 / 24)],
    mockTagReview: { accepted: [false,false], complete: true },
  },
  {
    id: 'us-region', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Plus 美国区账号', body: '交付美国区账号。',
    soldObject: 'US-region ChatGPT Plus account', expectedIdentity: plus, proposalIdentity: plus, expectedDisposition: 'release',
    proposalTags: [tag('region', 'us')], expectedTags: { region: 'us' },
    mockTagReview: { accepted: [true], complete: true },
  },
  {
    id: 'random-not-us', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Plus 账号', body: '随机区账号。',
    soldObject: 'ChatGPT Plus account, region unspecified/random', expectedIdentity: plus, proposalIdentity: plus,
    expectedDisposition: 'release', proposalTags: [tag('region', 'us')],
    mockTagReview: { accepted: [false], complete: true },
  },
  {
    id: 'actual-one-month', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Plus 账号', body: '账户余额10美元。订阅使用期1个月。',
    soldObject: 'ChatGPT Plus account with one month of use and incidental balance', expectedIdentity: plus, proposalIdentity: plus,
    expectedDisposition: 'release', proposalTags: [tag('duration', 30)], expectedTags: { duration: tagValueKey(30) },
    mockTagReview: { accepted: [true], complete: true },
  },
  {
    id: 'wrong-one-year', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Plus 账号', body: '账户余额10美元。订阅使用期1个月。',
    soldObject: 'ChatGPT Plus account with one month of use, not one year', expectedIdentity: plus, proposalIdentity: plus,
    expectedDisposition: 'release', proposalTags: [tag('duration', 365)],
    mockTagReview: { accepted: [false], complete: true },
  },
  {
    id: 'qualified-duration', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Plus 账号', body: '订阅至少使用1个月。',
    soldObject: 'ChatGPT Plus account with a stated minimum use period', expectedIdentity: plus, proposalIdentity: plus,
    expectedDisposition: 'release', proposalTags: [tag('duration', { kind: 'min', days: 30 })],
    expectedTags: { duration: tagValueKey({ kind: 'min', days: 30 }) },
    mockTagReview: { accepted: [true], complete: true },
  },
  {
    id: 'qualified-duration-wrong-exact', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Plus 账号', body: '订阅至少使用1个月。',
    soldObject: 'A minimum use period incorrectly proposed as an exact term', expectedIdentity: plus, proposalIdentity: plus,
    expectedDisposition: 'release', proposalTags: [tag('duration', 30)],
    mockTagReview: { accepted: [false], complete: true },
  },
  {
    id: 'first-login-conflict', mockMatchReview: { approved: true, code: null, evidence: [] }, name: '即梦高级会员 首登质保2h', body: '首登质保1h。',
    soldObject: 'Jimeng membership with contradictory first-login warranties',
    expectedIdentity: jimeng, proposalIdentity: jimeng, expectedDisposition: 'release',
  },
  {
    id: 'unknown-full-evidence', mockMatchReview: { approved: true, code: null, evidence: [] }, name: '陌生商品', body: '交付内容、平台和套餐均未说明。',
    soldObject: 'Unknown product with complete but insufficient evidence',
    expectedIdentity: null, proposalIdentity: null, proposalNullReason: 'insufficient_source', expectedDisposition: 'review',
    expectedReasonCode: 'insufficient_source',
  },
  {
    id: 'identified-outside-control-catalog', mockMatchReview: { approved: true, code: null, evidence: [] },
    name: 'Orion Notes Enterprise', body: 'Delivery is an activated Orion Notes Enterprise subscription for one month.',
    soldObject: 'Identified fictional subscription absent from the control catalog',
    expectedIdentity: null, proposalIdentity: null, proposalNullReason: 'candidate_unavailable',
    expectedDisposition: 'review', expectedReasonCode: 'candidate_unavailable',
  },
  {
    id: 'supported-candidate-missed', mockMatchReview: { approved: false, code: 'supported_candidate',
      evidence: [{ path: 'name', quote: 'ChatGPT Plus account' },
        { path: 'sourceData.evidence', quote: 'Activated ChatGPT Plus subscription; credentials are delivered.' }] },
    name: 'ChatGPT Plus account', body: 'Activated ChatGPT Plus subscription; credentials are delivered.',
    soldObject: 'Activated Plus account incorrectly proposed as unsupported by the supplied catalog',
    expectedIdentity: plus, proposalIdentity: null, proposalNullReason: 'candidate_unavailable',
    expectedDisposition: 'review', expectedReasonCode: 'review_rejected',
  },
  {
    id: 'oversized-full-evidence', mockMatchReview: { approved: true, code: null, evidence: [] }, name: 'ChatGPT Plus 账号', body: '完整交付说明；'.repeat(1000),
    soldObject: 'ChatGPT Plus account exceeding the explicit offline planner budget',
    expectedIdentity: plus, proposalIdentity: plus, expectedDisposition: 'review',
    inputBudgetBytes: 4096, expectedReasonCode: 'input_too_large',
  },
];
