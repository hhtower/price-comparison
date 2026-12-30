import { ANALYTICS_PAGES, PAGE_ACTIONS, analyticsSearchTerm, validAnalyticsChannel, validReferenceContext, validStandardProductId } from '../../api/src/analytics/analytics-contract.ts';
import { recordBehavior } from './behavior.js';
export const SESSION_IDLE_MS = 30 * 60 * 1000;
const VISITOR_TTL_MS = 365 * 86400000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VISITOR_KEY = 'price-radar:visitor';
const SESSION_KEY = 'price-radar:session';
const CHANNEL_KEY = 'price-radar:channel';
function id() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function read(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function write(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Private mode still works for this page lifetime. */ } }
function validIdentity(value) { return value && UUID.test(value.id) && Number.isFinite(value.at) && value.at <= Date.now(); }
const referrers = new Map(Object.entries({
  'bing.com': 'bing', 'cn.bing.com': 'bing', 'baidu.com': 'baidu', 'm.baidu.com': 'baidu',
  'duckduckgo.com': 'duckduck', 'sogou.com': 'sogou', 'chatgpt.com': 'chatgpt', 'chat.openai.com': 'chatgpt',
  'gemini.google.com': 'gemini', 'claude.ai': 'claude', 'perplexity.ai': 'perplex', 'chat.deepseek.com': 'deepseek',
  'doubao.com': 'doubao', 'kimi.com': 'kimi', 'kimi.moonshot.cn': 'kimi', 'yuanbao.tencent.com': 'yuanbao',
  'grok.com': 'grok', 'copilot.microsoft.com': 'copilot',
}));
function visitSource() {
  if (!document.referrer) return 'direct';
  try {
    const url = new URL(document.referrer);
    if (url.origin === location.origin) return 'internal';
    const host = url.hostname.replace(/^www\./, '');
    if (/^google\.(com|com\.hk|com\.tw|co\.jp|co\.uk|com\.sg|de|fr|ca|com\.au|co\.in)$/.test(host)) return 'google';
    return referrers.get(host) ?? 'external';
  } catch { return 'direct'; }
}
function categories() {
  const ua = navigator.userAgent || '';
  const device = /iPad|Tablet|Android(?!.*Mobile)/i.test(ua) || /Macintosh/.test(ua) && navigator.maxTouchPoints > 1 ? 'tablet' : /Mobi|iPhone|Android/i.test(ua) ? 'mobile' : 'desktop';
  const browser = /Edg/i.test(ua) ? 'edge' : /Firefox|FxiOS/i.test(ua) ? 'firefox' : /Chrome|CriOS/i.test(ua) ? 'chrome' : /Safari/i.test(ua) ? 'safari' : 'other';
  return { device, browser, source: visitSource() };
}

export function createVisitTracker() {
  let current = null;
  let visitor = null;
  let session = null;
  let attribution = null;
  let entryCode = null;
  function readAttribution() {
    try { return JSON.parse(sessionStorage.getItem(CHANNEL_KEY)) || attribution; } catch { return attribution; }
  }
  function entryChannel() {
    const values = new URLSearchParams(location.search).getAll('c');
    const next = values.length === 1 && validAnalyticsChannel(values[0]) ? values[0] : undefined;
    if (entryCode === next) return undefined;
    const initial = entryCode === null;
    entryCode = next;
    if (initial && next) {
      const navigation = performance.getEntriesByType?.('navigation')[0];
      if (navigation?.type === 'reload' || navigation?.type === 'back_forward') return undefined;
      let internal = false;
      try { internal = Boolean(document.referrer) && new URL(document.referrer).origin === location.origin; } catch { /* 无有效来源。 */ }
      // 刷新、历史恢复及站内导航不把地址栏残留的代码当作新广告点击。
      if (readAttribution()?.entry === next && (navigation?.type !== 'navigate' || internal)) return undefined;
    }
    return next;
  }
  function saveAttribution(channel) {
    attribution = { channel, entry: entryCode, at: Date.now() };
    try { sessionStorage.setItem(CHANNEL_KEY, JSON.stringify(attribution)); } catch { /* 存储受限时保留本页归因。 */ }
  }
  function identities(entry, expired) {
    const now = Date.now();
    const savedVisitor = read(VISITOR_KEY) || visitor;
    visitor = validIdentity(savedVisitor) && now - savedVisitor.at < VISITOR_TTL_MS ? savedVisitor : { id: id(), at: now };
    const savedSession = read(SESSION_KEY) || session;
    session = { id: validIdentity(savedSession) && now - savedSession.at < SESSION_IDLE_MS ? savedSession.id : id(), at: now };
    const savedChannel = readAttribution();
    const channel = entry ?? (!expired && Number.isFinite(savedChannel?.at)
      && savedChannel.at <= now && now - savedChannel.at < SESSION_IDLE_MS && validAnalyticsChannel(savedChannel.channel) ? savedChannel.channel : undefined);
    saveAttribution(channel);
    write(VISITOR_KEY, visitor); write(SESSION_KEY, session);
    return { visitorId: visitor.id, sessionId: session.id, ...(channel ? { channel } : {}) };
  }
  function newVisit(page, entry = entryChannel(), expired = false) {
    const identity = identities(entry, expired);
    return { ...identity, visitId: id(), page, ...categories(), activeMs: 0, actions: [], tick: Date.now(), lastActivity: Date.now(), visible: document.visibilityState !== 'hidden' };
  }
  function accrue() {
    if (!current) return;
    const now = Date.now();
    if (current.visible) current.activeMs = Math.min(86400000, current.activeMs + Math.max(0, Math.min(now, current.lastActivity + SESSION_IDLE_MS) - current.tick));
    current.tick = now;
  }
  function send() {
    if (!current) return;
    accrue();
    const { tick, lastActivity, visible, ...payload } = current;
    current.actions = [];
    try {
      // 仅允许短渠道码，禁止上报完整网址、凭据、用户输入或原始 UA。
      void fetch('/api/analytics/collect', { method: 'POST', credentials: 'omit', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, activeMs: Math.floor(payload.activeMs) }) }).catch(() => {});
    } catch { /* Telemetry must never interrupt the consumer flow. */ }
  }
  function activity() {
    if (!current || document.visibilityState === 'hidden') return;
    accrue();
    const saved = read(SESSION_KEY);
    const entry = entryChannel();
    const expired = Date.now() - current.lastActivity >= SESSION_IDLE_MS;
    if (expired || validIdentity(saved) && saved.id !== current.sessionId || entry && entry !== current.channel) {
      const page = current.page; send(); current = newVisit(page, entry, expired); send();
    }
    current.lastActivity = Date.now();
    session = { id: current.sessionId, at: current.lastActivity }; write(SESSION_KEY, session);
    saveAttribution(current.channel);
  }
  function action(name, context) {
    try {
      let search;
      if (name === 'search' && context !== undefined) {
        if (typeof context?.term !== 'string' || typeof context.empty !== 'boolean' || Object.keys(context).length !== 2) return;
        const term = analyticsSearchTerm(context.term);
        if (term) search = { term, empty: context.empty };
        context = undefined;
      }
      const product = context && typeof context === 'object' && !Array.isArray(context) && Object.hasOwn(context, 'standardProductId');
      const standardProductId = product ? context.standardProductId : undefined;
      const feature = product ? context.feature : undefined;
      if (!current || !PAGE_ACTIONS[current.page]?.includes(name) || !validStandardProductId(name, standardProductId, feature)
        || (product ? Object.keys(context).some(key => key !== 'standardProductId' && key !== 'feature') || typeof standardProductId !== 'string' : !validReferenceContext(name, context))) return;
      activity();
      const actionId = id();
      current.actions.push({ id: actionId, name, ...(search ? { search } : product ? { standardProductId, feature } : context ? { reference: context } : {}) });
      send();
      return actionId;
    } catch { /* A browser restriction must not break the action being measured. */ }
  }
  function start(page) {
    if (!Object.hasOwn(ANALYTICS_PAGES, page)) return () => {};
    try { current = newVisit(page); } catch { return () => {}; }
    send();
    const onVisibility = () => {
      accrue(); current.visible = document.visibilityState !== 'hidden';
      if (current.visible) activity();
      else send();
    };
    const onPageShow = event => {
      if (!current) return;
      if (event.persisted) { current = newVisit(current.page); send(); }
      else { current.visible = document.visibilityState !== 'hidden'; current.tick = Date.now(); activity(); }
    };
    const onPageHide = () => { send(); if (current) current.visible = false; };
    const onHistory = () => { entryChannel(); };
    const interval = window.setInterval(() => { if (current?.visible) send(); }, 30000);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('pointerdown', activity, { passive: true });
    document.addEventListener('keydown', activity);
    document.addEventListener('scroll', activity, { passive: true, capture: true });
    window.addEventListener('pagehide', onPageHide); window.addEventListener('pageshow', onPageShow);
    window.addEventListener('popstate', onHistory);
    let stopped = false;
    return () => {
      if (stopped) return; stopped = true; send(); current = null;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('pointerdown', activity); document.removeEventListener('keydown', activity);
      document.removeEventListener('scroll', activity, true);
      window.removeEventListener('pagehide', onPageHide); window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('popstate', onHistory);
    };
  }
  return { start, action, identity: () => ({ ...identities(entryChannel()), ...categories() }) };
}
const tracker = createVisitTracker();
export const startPageVisit = tracker.start;
export const analyticsIdentity = tracker.identity;
export function trackUsage(name, context, detail) {
  const actionId = tracker.action(name, context);
  recordBehavior(name, detail ?? { standardProductId: context?.standardProductId, feature: context?.feature,
    empty: name === 'search' ? context?.empty : undefined });
  return actionId;
}
