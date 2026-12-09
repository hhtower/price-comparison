import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMembershipFeatureRequest, buildMembershipFeatureReviewRequest, encodeMembershipFeatureInput,
  parseMembershipFeatureResponse,
  MEMBERSHIP_FEATURE_PROMPT_VERSION, MEMBERSHIP_FEATURE_REVIEW_PROMPT_VERSION,
} from '../src/ai/membership-feature-request.js';
import { projectTagInput } from '../src/ai/tag-extraction-request.js';
import { extractionContextKey } from '../src/ai/adaptive-batching.js';

const teamKinds = ['team_owner', 'team_seat', 'team_rotating', 'team_non_rotating', 'unclassified'];
const identity = (tier: string) => ({ family: 'openai', product: 'chatgpt', tier });
const source = (tier: string) => ({
  id: '71', name: '非轮转会员', spec: '卖家交付账号，仅保首次登录。',
  standardIdentity: identity(tier),
});

test('generation, review and repair require explicit 25-day subscription protection for Team roles', () => {
  const input = { ...source('team'), name: '母号月订阅 质保订阅' };
  const requests = [
    buildMembershipFeatureRequest([input], 'mock'),
    buildMembershipFeatureReviewRequest([input], { items: [{ id: '71', membershipKind: 'team_owner', refs: [0] }] }, 'mock'),
    buildMembershipFeatureRequest([input], 'mock', [{
      productId: 71n, tags: [], rejectedTags: [], reviewed: true, classificationReviewed: false,
      membershipKind: 'team_owner', membershipRefs: [0],
      membershipReview: { classificationDecision: false, code: 'protection_mismatch', refs: [0] },
    }]),
  ];
  for (const request of requests) {
    const teamPolicy = request.messages[0]!.content.split('## Team policy\n')[1]!.split('## Generic subscriptions only')[0]!;
    assert.match(teamPolicy, /at least 25 days \(>=25\)/u);
    assert.match(teamPolicy, /full.month[\s\S]*sold order/iu);
    assert.match(teamPolicy, /general warranty counts[\s\S]*质保25天/iu);
    assert.match(teamPolicy, /one.month sold order plus[\s\S]*do not require[\s\S]*全程/iu);
    assert.match(teamPolicy, /subscription lifespan alone[\s\S]*质保订阅[\s\S]*insufficient/iu);
    assert.match(teamPolicy, /shorter than 25 days[\s\S]*lower bound/iu);
    assert.match(teamPolicy, /otherwise[\s\S]*explicitly supported rotation arrangement[\s\S]*unclassified/iu);
    assert.doesNotMatch(teamPolicy, /unqualified "质保订阅" qualifies/iu);
  }
  assert.equal(MEMBERSHIP_FEATURE_PROMPT_VERSION, 'membership-features-20261210-v19');
  assert.equal(MEMBERSHIP_FEATURE_REVIEW_PROMPT_VERSION, 'membership-feature-review-20261210-v19');
});
const wire = (membershipKind: string) => JSON.stringify({ items: [{ id: '1', membershipKind, refs: [0, 1] }] });

test('Claude Premium shares Team classification while standard Team keeps generic features', () => {
  const premium = { ...source('team_5x'), standardIdentity: { family: 'anthropic', product: 'claude', tier: 'team_5x' } };
  assert.deepEqual(Reflect.get(encodeMembershipFeatureInput(premium), 'allowedKinds'), teamKinds);
  for (const kind of teamKinds) {
    assert.equal(parseMembershipFeatureResponse(wire(kind), [premium]).items[0]!.membershipKind, kind);
    const request = buildMembershipFeatureReviewRequest([premium], { items: [{ id: '71', membershipKind: kind, refs: [0, 1] }] }, 'mock');
    assert.deepEqual(JSON.parse(request.messages[1]!.content).inputs[0].allowedKinds, teamKinds);
  }
  for (const kind of ['account', 'top_up', 'rental', 'short_term']) {
    assert.throws(() => parseMembershipFeatureResponse(wire(kind), [premium]), /identity|allowed/iu);
    const standard = { ...premium, standardIdentity: { ...premium.standardIdentity, tier: 'team' } };
    assert.equal(parseMembershipFeatureResponse(wire(kind), [standard]).items[0]!.membershipKind, kind);
  }
});

test('Team and Premium freeze identity and allowed feature family outside source citations', () => {
  for (const tier of ['team', 'team_5x']) {
    const input = source(tier);
    const encoded = encodeMembershipFeatureInput(input);
    assert.deepEqual(Reflect.get(encoded, 'standardIdentity'), identity(tier));
    assert.deepEqual(Reflect.get(encoded, 'allowedKinds'), teamKinds);
    assert.deepEqual(encoded.lines, [
      { n: 0, path: 'name', text: input.name }, { n: 1, path: 'spec', text: input.spec },
    ]);
    assert.equal(Object.hasOwn(projectTagInput(input), 'standardIdentity'), false);
  }
  assert.notEqual(extractionContextKey(source('team')), extractionContextKey(source('plus')));
});

test('feature classification requires current standard identity instead of guessing it from a title', () => {
  assert.throws(() => buildMembershipFeatureRequest([{ id: '71', name: 'ChatGPT Team' }], 'mock'), /identity/iu);
  assert.throws(() => encodeMembershipFeatureInput({ ...source('team'), standardIdentity: null } as never), /identity/iu);
});

test('all Team feature kinds and unclassified parse, while neither family accepts the other', () => {
  for (const tier of ['team', 'team_5x']) {
    for (const kind of teamKinds) {
      assert.equal(parseMembershipFeatureResponse(wire(kind), [source(tier)]).items[0]!.membershipKind, kind);
    }
    for (const kind of ['account', 'top_up', 'top_up_half_price', 'rental', 'short_term']) {
      assert.throws(() => parseMembershipFeatureResponse(wire(kind), [source(tier)]), /identity|allowed/iu);
      assert.throws(() => buildMembershipFeatureReviewRequest([source(tier)], {
        items: [{ id: '71', membershipKind: kind, refs: [0, 1] }],
      }, 'mock'), /identity|allowed/iu);
    }
  }
  for (const kind of teamKinds.filter(kind => kind !== 'unclassified')) {
    assert.throws(() => parseMembershipFeatureResponse(wire(kind), [source('plus')]), /identity|allowed/iu);
  }
  const grok = { ...source('plus'), standardIdentity: { family: 'xai', product: 'grok', tier: 'plus' } };
  assert.equal(parseMembershipFeatureResponse(wire('top_up_half_price'), [grok]).items[0]!.membershipKind, 'top_up_half_price');
});

test('Team generation and review share role, sold-item rotation and uncertainty rules without old fallback', () => {
  const input = source('team_5x');
  const requests = [
    buildMembershipFeatureRequest([input], 'mock'),
    buildMembershipFeatureReviewRequest([input], { items: [{ id: '71', membershipKind: 'team_non_rotating', refs: [0, 1] }] }, 'mock'),
  ];
  for (const request of requests) {
    const prompt = request.messages[0]!.content;
    assert.match(prompt, /team_owner[\s\S]*team_seat/u);
    assert.match(prompt, /team_non_rotating[\s\S]*first.login/iu);
    assert.match(prompt, /redemption[\s\S]*payment[\s\S]*support[\s\S]*ordinary monthly expiry/iu);
    assert.match(prompt, /unclassified[\s\S]*never[\s\S]*short_term/iu);
    assert.deepEqual(JSON.parse(request.messages[1]!.content).inputs[0].allowedKinds, teamKinds);
  }
});
