import { REFERENCE_APPS } from '../official-reference/official-reference.catalog.js';
import { REFERENCE_WEBSITES } from '@price-comparison/catalog/official-reference';
import { CATALOG_FEATURE_KINDS, type CatalogFeatureKind } from '@price-comparison/catalog/membership-policy';

// Keep categories and reference identities bounded: never accept URLs or free-form labels.
export const ANALYTICS_PAGES = { catalog: '商品比价', tools_ai: 'AI 检测', tools_ip: 'IP 检测', guide: '选购指南', assistant: '导购助手' } as const;
export const REFERENCE_ACTIONS = { reference_open: '打开官网正价参考', reference_product: '切换参考产品', reference_plans_open: '展开参考套餐', reference_plan_select: '选择参考套餐' } as const;
const referenceActions = Object.keys(REFERENCE_ACTIONS) as (keyof typeof REFERENCE_ACTIONS)[];
export const ASSISTANT_ACTIONS = { assistant_open: '打开导购助手', assistant_ask: '助手提问', assistant_reply: '助手回复成功', assistant_failure: '助手回复失败', assistant_cancelled: '助手查找取消', assistant_connection: '助手连接异常', assistant_quote_detail: '助手查看报价详情', assistant_outbound: '助手前往商家' } as const;
const assistantActions = Object.keys(ASSISTANT_ACTIONS) as (keyof typeof ASSISTANT_ACTIONS)[];
export const ANALYTICS_ACTIONS = { search: '商品搜索', filter: '筛选商品', product_view: '浏览标准商品', product_detail: '查看商品详情', outbound: '前往商家', shop_submit: '提交商铺', report_submit: '提交举报', ai_test: '发起 AI 检测', ip_test: '发起 IP 检测', ...REFERENCE_ACTIONS, ...ASSISTANT_ACTIONS } as const;
export const PAGE_ACTIONS = { catalog: ['search', 'filter', 'product_view', 'product_detail', 'outbound', 'shop_submit', 'report_submit', ...referenceActions, ...assistantActions], tools_ai: ['ai_test', ...referenceActions, ...assistantActions], tools_ip: ['ip_test', ...referenceActions, ...assistantActions], guide: assistantActions, assistant: assistantActions } as const;
export const ANALYTICS_DEVICES = { desktop: '桌面', mobile: '手机', tablet: '平板' } as const;
export const ANALYTICS_BROWSERS = { chrome: 'Chrome', edge: 'Edge', firefox: 'Firefox', safari: 'Safari', other: '其他' } as const;
export const ANALYTICS_SOURCES = {
  direct: '直接访问', internal: '站内跳转', external: '其他外部来源',
  google: 'Google', bing: 'Bing', baidu: '百度', duckduck: 'DuckDuckGo', sogou: '搜狗',
  chatgpt: 'ChatGPT', gemini: 'Gemini', claude: 'Claude', perplex: 'Perplexity', deepseek: 'DeepSeek',
  doubao: '豆包', kimi: 'Kimi', yuanbao: '元宝', grok: 'Grok', copilot: 'Copilot',
} as const;
export function validAnalyticsChannel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && /^[a-z0-9]/.test(value) && !/[^a-z0-9_-]/.test(value);
}
export type AnalyticsPage = keyof typeof ANALYTICS_PAGES;
export interface AnalyticsReference { appId: string; planId?: string; }
export function validStandardProductId(name: unknown, value: unknown, feature?: unknown): boolean {
  if (feature !== undefined && (value === undefined || (name !== 'product_detail' && name !== 'outbound')
    || !CATALOG_FEATURE_KINDS.includes(feature as CatalogFeatureKind))) return false;
  if (value === undefined) return name !== 'product_view';
  return ['product_view', 'product_detail', 'outbound', 'assistant_quote_detail', 'assistant_outbound'].includes(name as string)
    && typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}
export function validReferenceContext(name: unknown, value: unknown): boolean {
  if (name !== 'reference_product' && name !== 'reference_plans_open' && name !== 'reference_plan_select') return value === undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const context = value as Record<string, unknown>;
  const hasPlan = name === 'reference_plan_select';
  const allowed = hasPlan ? ['appId', 'planId'] : ['appId'];
  if (Object.keys(context).some(key => !allowed.includes(key)) || !REFERENCE_APPS.some(app => app.id === context.appId)) return false;
  if (!hasPlan) return true;
  const websites = REFERENCE_WEBSITES.filter(source => source.appId === context.appId);
  if (websites.some(source => source.plans.some(plan => context.planId === JSON.stringify([plan.id, 'subscription', plan.period])))) return true;
  if (websites.some(source => source.id === context.appId)) return false;
  // This is the exact catalog key: stable numeric Apple SKU, purchase kind, ISO period.
  return typeof context.planId === 'string' && context.planId.length <= 96
    && /^\["[0-9]{5,14}",(?:(?:"subscription",(?:null|"P[1-9][0-9]{0,3}[DWMY]"))|(?:"purchase",null))\]$/.test(context.planId);
}
export function analyticsSearchTerm(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 500 || /\p{C}/u.test(value)) return undefined;
  const term = value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  if (!term || term.length > 64 || !/[\p{L}]/u.test(term) || /[^\p{L}\p{N} +._()\-]/u.test(term)) return undefined;
  if (/\.[a-z]{2,}|(?:\d[ ._-]*){7}|[a-z0-9_-]{24,}|\b(?:sk[-_]|ghp_|akia|bearer\b|password\b|api[ _-]?key\b|secret\b)|密码|验证码|密钥|手机号|微信号/u.test(term)) return undefined;
  return term;
}
export interface AnalyticsCollection {
  visitId: string; visitorId: string; sessionId: string; page: AnalyticsPage;
  channel?: string;
  device: keyof typeof ANALYTICS_DEVICES; browser: keyof typeof ANALYTICS_BROWSERS; source: keyof typeof ANALYTICS_SOURCES;
  activeMs: number; actions: { id: string; name: keyof typeof ANALYTICS_ACTIONS; reference?: AnalyticsReference; standardProductId?: string;
    feature?: CatalogFeatureKind; search?: { term: string; empty: boolean } }[];
}
export const ANALYTICS_TRAFFIC = { normal: '常规访问', crawler: '已识别爬虫', suspect: '疑似自动化' } as const;
export type AnalyticsTraffic = keyof typeof ANALYTICS_TRAFFIC;
export interface AnalyticsQuery { days: number; page: number; limit: number; traffic?: AnalyticsTraffic | 'all'; }
export interface AnalyticsPeriod { start: string; end: string; days: number; timezone: 'Asia/Shanghai'; }
