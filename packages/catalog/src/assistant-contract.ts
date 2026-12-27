import { isCanonicalProductTag, isFilterableProductTag, PRODUCT_TAG_RULES } from './product-tag-policy.js';
import { tagValueKey, type PurchaseTag, type TagValue } from './purchase-attributes.js';
import { CATALOG_FEATURE_KINDS, MEMBERSHIP_GROUPS, type CatalogFeatureKind, type MembershipGroup } from './membership-policy.js';

export const ASSISTANT_LIMITS = Object.freeze({
  userTextMaxChars: 2000,
  backgroundMessagesMax: 12,
  backgroundTextMaxChars: 500,
  backgroundMaxBytes: 8192,
  contextMaxBytes: 24 * 1024,
  contextTurns: 6,
  evidenceMaxBytes: 32 * 1024,
  outputMaxTokens: 8192,
  outputMaxBytes: 16 * 1024,
  reasoningMaxChars: 8000,
  replyMaxChars: 1200,
  messagesMax: 3,
  messageMaxChars: 200,
  optionsMax: 4,
  optionMaxChars: 120,
  cardsMax: 3,
  turnDeadlineMs: 300_000,
  sessionTtlMs: 24 * 60 * 60 * 1000,
  sessionMaxActiveTurns: 1,
  sessionMaxSubscriptions: 2,
  sessionCreatesPerIpPerMinute: 5,
  messagesPerIpPerMinute: 10,
  requestsMax: 4,
  recoveryRequestsMax: 2,
  dataRequestsMax: 4,
  standardProductsMax: 5,
  offersPerProductMax: 20,
  cleanupBatchMax: 100,
  ssePollMs: 1000,
  sseHeartbeatMs: 15_000,
  sseBufferMaxBytes: 64 * 1024,
  workerHeartbeatMs: 1000,
  purposeMaxChars: 2000,
  platformMaxChars: 120,
  tagsMax: 32,
  tagNameMaxChars: 64,
  tagValueMaxChars: 250,
  amountMaxChars: 15,
  amountIntegerMaxDigits: 12,
  idMaxChars: 19,
  identifierMaxChars: 128,
  cardTitleMaxChars: 240,
  cardNotesMax: 4,
  cardNoteMaxChars: 240,
  cardEvidenceMax: 8,
  errorCodeMaxChars: 64,
  evidenceEntriesMax: 28,
});

export const ASSISTANT_PREFERENCES = ['lower_price', 'simple_setup'] as const;
export const ASSISTANT_INTENTS = ['clarify', 'recommend', 'compare', 'quote', 'explain', 'answer'] as const;
export const ASSISTANT_REPLY_KINDS = ['question', 'recommendation', 'comparison', 'explanation', 'no_match'] as const;
export const ASSISTANT_TURN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const ASSISTANT_TURN_PHASES = ['queued', 'understanding', 'searching', 'explaining', 'succeeded', 'failed', 'cancelled'] as const;
export const SHOPPING_NEEDS_FIELDS = ['purpose', 'platform', 'product', 'budget', 'requiredTags', 'preferences', 'membershipKinds', 'newcomer'] as const;

export type Budget = { amount: string; currency: string; basis: 'purchase' | 'month' };
export type AssistantBackgroundMessage = { speaker: string; text: string };
export type AssistantResponseMode = 'assistant' | 'chat';
export type ShoppingNeeds = {
  purpose: string | null;
  platform: string | null;
  product?: string | null;
  budget: Budget | null;
  requiredTags: PurchaseTag[];
  preferences: Array<typeof ASSISTANT_PREFERENCES[number]>;
  membershipKinds?: MembershipGroup[] | null;
  newcomer?: boolean;
};
export type NeedsPatch = Partial<ShoppingNeeds>;
export type AssistantAnswerScope = { kind: 'price_overview' } | { kind: 'shop_identity'; name: string };
export const ASSISTANT_STATISTIC_GROUPS = ['none', 'total', 'membership', 'platform'] as const;
export type AssistantDataRequest =
  | { tool: 'knowledge' }
  | { tool: 'products' | 'statistics' | 'history'; scope: 'catalog' | 'current'; filters?: NeedsPatch;
    evidence?: Array<{ field: keyof ShoppingNeeds; quote: string }>;
    currency?: string; currencyQuote?: string; groupBy?: typeof ASSISTANT_STATISTIC_GROUPS[number];
    historyView?: 'summary' | 'days' | 'window' };
export type Understanding = {
  intent: typeof ASSISTANT_INTENTS[number];
  patch: NeedsPatch;
  evidence: Array<{ field: keyof ShoppingNeeds; quote: string }>;
  question: string | null;
  options: string[];
  requests?: AssistantDataRequest[];
  detail?: boolean;
  answerScope?: AssistantAnswerScope | null;
};
export type AssistantReply = {
  kind: typeof ASSISTANT_REPLY_KINDS[number];
  text: string;
  options: string[];
  needs: ShoppingNeeds;
  needsInvalidated?: boolean;
  messages?: string[];
  details?: Array<{ title: string; text: string; summary?: string; path?: string; critical?: boolean; group?: string }>;
  sources?: Array<{ title: string; path: string }>;
  cards: Array<{
    standardProductId: string;
    productId: string;
    shopId: string;
    title: string;
    price: string;
    currency: string;
    capturedAt: string;
    priceExpiresAt: string | null;
    detailPath: string;
    reasons: string[];
    caveats: string[];
    evidenceIds: string[];
    offer?: { name: string; shop: string; spec: string; productUrl: string; tags: PurchaseTag[]; membershipKind?: CatalogFeatureKind | null };
  }>;
};
export type TurnStatus = typeof ASSISTANT_TURN_STATUSES[number];
export type TurnPhase = typeof ASSISTANT_TURN_PHASES[number];
export const ASSISTANT_STEPS = ['queued', 'planning', 'plan_correction', 'searching', 'answer', 'review', 'retry', 'fallback',
  'succeeded', 'failed', 'cancelled'] as const;
export type AssistantStep = { step: typeof ASSISTANT_STEPS[number]; at: number };
export type TurnSnapshot = {
  id: string;
  sessionId: string;
  clientMessageId: string;
  inputText: string;
  expectedRevision: number;
  eventVersion: number;
  status: TurnStatus;
  phase: TurnPhase;
  steps?: AssistantStep[];
  received?: boolean;
  reply: AssistantReply | null;
  errorCode: string | null;
};
export type SessionSnapshot = {
  id: string;
  revision: number;
  needs: ShoppingNeeds;
  needsInvalidated?: boolean;
  turns: TurnSnapshot[];
};

function invalid(field: string): never {
  throw new Error(`Invalid assistant ${field}`);
}

function record(value: unknown, keys: readonly string[], partial = false): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid('object');
  const result = value as Record<string, unknown>;
  if (Reflect.ownKeys(result).some(key => typeof key !== 'string' || !keys.includes(key))
    || (!partial && keys.some(key => !Object.hasOwn(result, key)))) invalid('fields');
  return result;
}

function text(value: unknown, field: string, max: number, multiline = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max
    || /[\u0000-\u001f\u007f]/u.test(multiline ? value.replace(/[\t\r\n]/gu, '') : value)) invalid(field);
  return value;
}

function clarificationText(value: unknown, max: number, multiline = false): string {
  const result = text(value, 'clarification text', max, multiline);
  const normalized = result.normalize('NFKC');
  if (/[a-z][a-z0-9+.-]*:\/\/|\/\/|\bwww\.|\b(?:https?|javascript|data|mailto|tel):|\[[^\]]*\]\s*[([]|<[^>]*\bhref\s*=|\b(?:[a-z0-9-]+\.)+[a-z]{2,63}\b/iu.test(normalized)) invalid('unsafe clarification');
  return result;
}

function sourcePath(value: unknown): string {
  const path = text(value, 'source path', 120);
  if (!/^(?:\/|\/guide|\/products\/[1-9][0-9]{0,18})$/u.test(path)) invalid('source path');
  return path;
}

function integer(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) invalid(field);
  return value;
}

function choice<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  if (typeof value !== 'string' || !choices.includes(value as T)) invalid(field);
  return value as T;
}

function list<T>(value: unknown, max: number, parse: (entry: unknown) => T, min = 0): T[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) invalid('array');
  return Array.from(value, parse);
}

function unique<T>(values: T[]): T[] {
  if (new Set(values).size !== values.length) invalid('duplicates');
  return values;
}

function amount(value: unknown): string {
  const result = text(value, 'amount', ASSISTANT_LIMITS.amountMaxChars);
  if (!new RegExp(`^(?:0|[1-9][0-9]{0,${ASSISTANT_LIMITS.amountIntegerMaxDigits - 1}})(?:\\.[0-9]{1,2})?$`, 'u').test(result)) invalid('amount');
  return result;
}

function currency(value: unknown): string {
  const result = text(value, 'currency', 3);
  if (!/^[A-Z]{3}$/u.test(result)) invalid('currency');
  return result;
}

function id(value: unknown): string {
  const result = text(value, 'id', ASSISTANT_LIMITS.idMaxChars);
  if (!/^[1-9][0-9]*$/u.test(result) || BigInt(result) > 9223372036854775807n) invalid('id');
  return result;
}

function uuid(value: unknown): string {
  const result = text(value, 'uuid', 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(result)) invalid('uuid');
  return result;
}

function timestamp(value: unknown): string {
  const result = text(value, 'timestamp', 24);
  const date = new Date(result);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(result)
    || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== result.slice(0, 19)) invalid('timestamp');
  return result;
}

export function validateAssistantInput(value: unknown): string {
  return text(value, 'inputText', ASSISTANT_LIMITS.userTextMaxChars, true);
}

export function validateAssistantAnswerScope(value: unknown): AssistantAnswerScope | null {
  if (value === null) return null;
  const kind = value && typeof value === 'object' ? Reflect.get(value, 'kind') : undefined;
  const source = record(value, kind === 'shop_identity' ? ['kind', 'name'] : ['kind']);
  if (source.kind === 'price_overview') return { kind: source.kind };
  if (source.kind === 'shop_identity') {
    return { kind: source.kind, name: text(source.name, 'answer scope name', ASSISTANT_LIMITS.cardTitleMaxChars) };
  }
  return invalid('answer scope');
}

export function validateAssistantBackground(value: unknown): AssistantBackgroundMessage[] {
  const background = list(value, ASSISTANT_LIMITS.backgroundMessagesMax, value => {
    const entry = record(value, ['speaker', 'text']);
    const speaker = text(entry.speaker, 'background speaker', 120);
    const message = text(entry.text, 'background text', ASSISTANT_LIMITS.backgroundTextMaxChars, true);
    if ([speaker, message].some(value => /[\ud800-\udfff]/u.test(value))) invalid('background encoding');
    if (/[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(speaker + message)) invalid('background controls');
    return { speaker, text: message };
  });
  if (new TextEncoder().encode(JSON.stringify(background)).length > ASSISTANT_LIMITS.backgroundMaxBytes) invalid('background size');
  return background;
}

export function emptyShoppingNeeds(): ShoppingNeeds {
  return { purpose: null, platform: null, budget: null, requiredTags: [], preferences: [] };
}

function parseTag(value: unknown): PurchaseTag {
  const tag = record(value, ['name', 'value']);
  const parsed = { name: text(tag.name, 'tag name', ASSISTANT_LIMITS.tagNameMaxChars), value: tag.value as TagValue };
  if (typeof parsed.value === 'string') text(parsed.value, 'tag value', ASSISTANT_LIMITS.tagValueMaxChars);
  if (!isCanonicalProductTag(parsed)) invalid('requiredTags');
  return { ...parsed, value: typeof parsed.value === 'object' ? { ...parsed.value } : parsed.value };
}

export function validateNeedsPatch(value: unknown): NeedsPatch {
  const source = record(value, SHOPPING_NEEDS_FIELDS, true);
  const patch: NeedsPatch = {};
  for (const field of SHOPPING_NEEDS_FIELDS) {
    if (!Object.hasOwn(source, field)) continue;
    const entry = source[field];
    switch (field) {
      case 'purpose':
      case 'platform':
      case 'product':
        patch[field] = entry === null ? null : text(entry, field,
          field === 'purpose' ? ASSISTANT_LIMITS.purposeMaxChars : ASSISTANT_LIMITS.platformMaxChars, field === 'purpose');
        break;
      case 'budget': {
        if (entry === null) { patch.budget = null; break; }
        const budget = record(entry, ['amount', 'currency', 'basis']);
        patch.budget = { amount: amount(budget.amount), currency: currency(budget.currency),
          basis: choice(budget.basis, ['purchase', 'month'], 'basis') };
        break;
      }
      case 'preferences':
        patch.preferences = unique(list(entry, ASSISTANT_PREFERENCES.length,
          item => choice(item, ASSISTANT_PREFERENCES, field)));
        break;
      case 'membershipKinds':
        patch.membershipKinds = entry === null ? null : unique(list(entry, MEMBERSHIP_GROUPS.length,
          item => choice(item, MEMBERSHIP_GROUPS, field), 1));
        break;
      case 'newcomer':
        if (typeof entry !== 'boolean') invalid(field);
        patch.newcomer = entry;
        break;
      case 'requiredTags': {
        const seen = new Map<string, Set<string>>();
        patch.requiredTags = list(entry, ASSISTANT_LIMITS.tagsMax, item => {
          const parsed = parseTag(item);
          if (!isFilterableProductTag(parsed)) invalid('requiredTags');
          const key = tagValueKey(parsed.value);
          const values = seen.get(parsed.name);
          if (values && (values.has(key) || !PRODUCT_TAG_RULES[parsed.name].multiple)) invalid('conflicting tags');
          if (values) values.add(key);
          else seen.set(parsed.name, new Set([key]));
          return parsed;
        });
      }
    }
  }
  return patch;
}

export function validateShoppingNeeds(value: unknown): ShoppingNeeds {
  const source = record(value, SHOPPING_NEEDS_FIELDS, true);
  if (SHOPPING_NEEDS_FIELDS.some(field => !['product', 'membershipKinds', 'newcomer'].includes(field) && !Object.hasOwn(source, field))) invalid('fields');
  return validateNeedsPatch(value) as ShoppingNeeds;
}

export function validateAssistantReply(value: unknown): AssistantReply {
  const keys = ['kind', 'text', 'options', 'needs', 'cards'];
  const source = record(value, [...keys, 'needsInvalidated', 'sources', 'messages', 'details'], true);
  if (keys.some(key => !Object.hasOwn(source, key))
    || (Object.hasOwn(source, 'needsInvalidated') && typeof source.needsInvalidated !== 'boolean')) invalid('fields');
  const kind = choice(source.kind, ASSISTANT_REPLY_KINDS, 'kind');
  const cards = list(source.cards, ASSISTANT_LIMITS.cardsMax, value => {
    const keys = ['standardProductId', 'productId', 'shopId', 'title', 'price', 'currency',
      'capturedAt', 'priceExpiresAt', 'detailPath', 'reasons', 'caveats', 'evidenceIds'];
    const source = record(value, [...keys, 'offer'], true);
    if (keys.some(key => !Object.hasOwn(source, key))) invalid('fields');
    let offer: AssistantReply['cards'][number]['offer'];
    if (Object.hasOwn(source, 'offer')) {
      const offerKeys = ['name', 'shop', 'spec', 'productUrl', 'tags'];
      const entry = record(source.offer, [...offerKeys, 'membershipKind'], true);
      if (offerKeys.some(key => !Object.hasOwn(entry, key))) invalid('fields');
      const productUrl = entry.productUrl === '' ? '' : text(entry.productUrl, 'product URL', 2048);
      if (productUrl) {
        const url = new URL(productUrl);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) invalid('product URL');
      }
      offer = {
        name: text(entry.name, 'offer name', 240), shop: text(entry.shop, 'shop', 240),
        spec: entry.spec === '' ? '' : text(entry.spec, 'spec', 2000, true), productUrl,
        tags: list(entry.tags, 100, parseTag),
        ...(Object.hasOwn(entry, 'membershipKind') ? { membershipKind: entry.membershipKind === null ? null
          : choice(entry.membershipKind, CATALOG_FEATURE_KINDS, 'membershipKind') } : {}),
      };
      if (new TextEncoder().encode(JSON.stringify(offer)).length > 12 * 1024) invalid('offer size');
    }
    const standardProductId = id(source.standardProductId);
    const productId = id(source.productId);
    const capturedAt = timestamp(source.capturedAt);
    const priceExpiresAt = source.priceExpiresAt === null ? null : timestamp(source.priceExpiresAt);
    if (source.detailPath !== `/products/${standardProductId}`) invalid('detailPath');
    const notes = (value: unknown, min = 0) => unique(list(value, ASSISTANT_LIMITS.cardNotesMax,
      item => text(item, 'card note', ASSISTANT_LIMITS.cardNoteMaxChars, true), min));
    return {
      standardProductId, productId, shopId: id(source.shopId),
      title: text(source.title, 'title', ASSISTANT_LIMITS.cardTitleMaxChars),
      price: amount(source.price), currency: currency(source.currency),
      capturedAt, priceExpiresAt, detailPath: `/products/${standardProductId}`,
      reasons: notes(source.reasons, 1), caveats: notes(source.caveats),
      evidenceIds: unique(list(source.evidenceIds, ASSISTANT_LIMITS.cardEvidenceMax,
        item => text(item, 'evidence id', ASSISTANT_LIMITS.identifierMaxChars), 1)),
      ...(offer ? { offer } : {}),
    };
  });
  unique(cards.map(card => card.productId));
  if ((kind === 'question' || kind === 'no_match') && cards.length) invalid('cards for reply kind');
  const sources = Object.hasOwn(source, 'sources') ? list(source.sources,
    ASSISTANT_LIMITS.dataRequestsMax * ASSISTANT_LIMITS.standardProductsMax + 2, value => {
    const item = record(value, ['title', 'path']);
    return { title: text(item.title, 'source title', 120), path: sourcePath(item.path) };
  }) : undefined;
  const messages = Object.hasOwn(source, 'messages') ? list(source.messages, ASSISTANT_LIMITS.messagesMax,
    value => text(value, 'message', ASSISTANT_LIMITS.messageMaxChars, true), 1) : undefined;
  if (messages && messages.join('\n\n') !== source.text) invalid('messages/text');
  const details = Object.hasOwn(source, 'details') ? list(source.details, 64, value => {
    const item = record(value, ['title', 'text', 'summary', 'path', 'critical', 'group'], true);
    if (!Object.hasOwn(item, 'title') || !Object.hasOwn(item, 'text')) invalid('fields');
    if (Object.hasOwn(item, 'critical') && typeof item.critical !== 'boolean') invalid('detail critical');
    const group = Object.hasOwn(item, 'group') ? text(item.group, 'detail group', 64) : undefined;
    if (group !== undefined && !/^[a-z][a-z0-9_-]{0,63}$/u.test(group)) invalid('detail group');
    return { title: text(item.title, 'detail title', 120), text: text(item.text, 'detail text', 4000, true),
      ...(Object.hasOwn(item, 'summary') ? { summary: text(item.summary, 'detail summary', 4000, true) } : {}),
      ...(Object.hasOwn(item, 'path') ? { path: sourcePath(item.path) } : {}),
      ...(Object.hasOwn(item, 'critical') ? { critical: item.critical as boolean } : {}),
      ...(group !== undefined ? { group } : {}) };
  }) : undefined;
  if (details && new TextEncoder().encode(JSON.stringify(details)).length > ASSISTANT_LIMITS.evidenceMaxBytes) invalid('details size');
  return { kind, text: kind === 'question'
    ? clarificationText(source.text, ASSISTANT_LIMITS.replyMaxChars, true)
    : text(source.text, 'reply text', ASSISTANT_LIMITS.replyMaxChars, true),
    options: unique(list(source.options, ASSISTANT_LIMITS.optionsMax,
      item => clarificationText(item, ASSISTANT_LIMITS.optionMaxChars))),
    needs: validateShoppingNeeds(source.needs), cards, ...(sources ? { sources } : {}),
    ...(messages ? { messages } : {}), ...(details ? { details } : {}),
    ...(Object.hasOwn(source, 'needsInvalidated') ? { needsInvalidated: source.needsInvalidated as boolean } : {}) };
}

export function isTurnTerminal(status: TurnStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

export function validateTurnSnapshot(value: unknown): TurnSnapshot {
  const source = record(value, ['id', 'sessionId', 'clientMessageId', 'inputText', 'expectedRevision',
    'eventVersion', 'status', 'phase', 'reply', 'errorCode', 'steps', 'received'], true);
  const steps = source.steps === undefined ? undefined : list(source.steps, 64, item => {
    const entry = record(item, ['step', 'at']);
    return { step: choice(entry.step, ASSISTANT_STEPS, 'step'), at: integer(entry.at, 'at') };
  });
  if (source.received !== undefined && (typeof source.received !== 'boolean' || source.status !== 'succeeded')) invalid('received');
  const status = choice(source.status, ASSISTANT_TURN_STATUSES, 'status');
  const phase = choice(source.phase, ASSISTANT_TURN_PHASES, 'phase');
  const reply = source.reply === null ? null : validateAssistantReply(source.reply);
  const errorCode = source.errorCode === null ? null : text(source.errorCode, 'errorCode', ASSISTANT_LIMITS.errorCodeMaxChars);
  if (errorCode !== null && !/^[A-Za-z][A-Za-z0-9_]*$/u.test(errorCode)) invalid('errorCode');
  const processing = ['understanding', 'searching', 'explaining'].includes(phase);
  if ((status === 'queued' && phase !== 'queued') || (status === 'running' && !processing)
    || (isTurnTerminal(status) && phase !== status && phase !== 'queued' && !processing)) invalid('status/phase');
  if ((status === 'succeeded') !== (reply !== null)
    || (status === 'failed' && errorCode === null)
    || (!['failed', 'cancelled'].includes(status) && errorCode !== null)) invalid('terminal result');
  return {
    id: id(source.id), sessionId: uuid(source.sessionId), clientMessageId: uuid(source.clientMessageId),
    inputText: validateAssistantInput(source.inputText),
    expectedRevision: integer(source.expectedRevision, 'expectedRevision'),
    eventVersion: integer(source.eventVersion, 'eventVersion'), status, phase, reply, errorCode,
    ...(steps ? { steps } : {}), ...(source.received === undefined ? {} : { received: source.received }),
  };
}

export function validateSessionSnapshot(value: unknown): SessionSnapshot {
  const keys = ['id', 'revision', 'needs', 'turns'];
  const source = record(value, [...keys, 'needsInvalidated'], true);
  if (keys.some(key => !Object.hasOwn(source, key))
    || (Object.hasOwn(source, 'needsInvalidated') && typeof source.needsInvalidated !== 'boolean')) invalid('fields');
  const sessionId = uuid(source.id);
  const revision = integer(source.revision, 'revision');
  const turns = list(source.turns, Number.MAX_SAFE_INTEGER, validateTurnSnapshot);
  unique(turns.map(turn => turn.id));
  unique(turns.map(turn => turn.clientMessageId.toLowerCase()));
  if (turns.some(turn => turn.sessionId.toLowerCase() !== sessionId.toLowerCase() || turn.expectedRevision > revision)
    || turns.filter(turn => !isTurnTerminal(turn.status)).length > ASSISTANT_LIMITS.sessionMaxActiveTurns) invalid('session turns');
  let completed = 0;
  for (const [index, turn] of turns.entries()) {
    if (turn.expectedRevision !== completed
      || (index > 0 && BigInt(turn.id) <= BigInt(turns[index - 1].id))
      || (!isTurnTerminal(turn.status) && index !== turns.length - 1)) invalid('turn order/revision');
    if (turn.status === 'succeeded') completed++;
  }
  if (revision !== completed) invalid('session revision');
  return { id: sessionId, revision, needs: validateShoppingNeeds(source.needs), turns,
    ...(Object.hasOwn(source, 'needsInvalidated') ? { needsInvalidated: source.needsInvalidated as boolean } : {}) };
}
