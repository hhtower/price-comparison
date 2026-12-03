import { saleEvidenceView } from './sale-evidence.js';

export const API_RELAY_EXCLUSION_REASON = '目录不收录模型中转站的 API 额度、余额、请求套餐或号池接口';
export const API_RELAY_EXCLUSION_CODE = 'api_relay_excluded';

const model = /codex|claude|openai|chatgpt|gemini|grok|deepseek|模型/iu;
const account = /账号|账户|成品|订阅|会员|席位|账密|team|plus|pro|free/iu;
const commercial = /额度|余额|积分|充值|兑换|请求|并发|credits?|quota|号池|中转|relay/iu;
const api = /(?<![a-z\d])(?<!(?:非|不是)\s*)api(?![a-z])/iu;
const unrelatedService = /接[码马]|短信|邮箱|邮件|教程|教学|sms|gmail|icloud|outlook|hotmail|email|搜索|search|tavily|semantic[\s_-]*scholar|notion2api|官方直连|直连|代理\s*ip|住宅\s*ip|虚拟卡|云手机|云机/iu;
const actualDelivery = /(?:实际(?:仅|只)?(?:交付|出售|提供)|(?:只|仅)(?:交付|出售|提供|售)|本(?:商品|产品)(?:为|是)|发货)/iu;
const soldModelApi = /(?:(?:codex|claude|openai|chatgpt|gemini|grok|deepseek|模型)[\s_-]*(?:(?:中转|relay)[\s_-]*)?api|api[\s_-]*(?:(?:中转|relay)[\s_-]*)?(?:codex|claude|openai|chatgpt|gemini|grok|deepseek|模型))/iu;
const soldAccount = /(?:账号|账户|密码|账密|充值到[^,，。;；\n]*(?:自己|买家|用户))/iu;
const relayCategory = /^(?:额度\s*兑换码|(?:模型\s*)?(?:api\s*)?中转(?:站)?|api\s+relay)$/iu;
const negation = new RegExp('不包含|不含|无法提供|不能提供|不提供|不交付|不出售|不售|没有'
  + `|(?:并不是|并非|不是|不属于|不等同于|不代表|非)(?=\\s*(?:(?:任何|独立|额外|付费|的)\\s*)*(?:${model.source}|api|账号|账户|密码|账密|额度|余额|积分|实际|发货))`, 'iu');
const deliveryDetail = /^(?:codex|claude|openai|chatgpt|gemini|grok|deepseek|模型|中转|relay|号池|api[\s_-]*(?:url|key)|额度|余额|积分|充值|兑换|请求|并发|credits?|quota|tokens?|美元|美金|刀|元|[\d.\s$￥:：()+-])+$/iu;

function evidenceStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(evidenceStrings) : [];
}

function clauses(value: string): string[] {
  // saleEvidenceView inserts a newline before delivery verbs, even after a negation.
  return value.replace(new RegExp(`(${negation.source})\\s+(?=${actualDelivery.source})`, 'giu'), '$1')
    .split(/[\n,，。;；!！?？]/u).map(clause => clause.trim()).filter(Boolean);
}

function affirmativePart(clause: string): string {
  const index = clause.search(negation);
  return index < 0 ? clause : clause.slice(0, index);
}

/** Reject only high-confidence model API relay offers. */
export function isExcludedApiRelay(evidence: Record<string, unknown>, format: 'raw' | 'text' = 'raw'): boolean {
  const categories = [evidence.category, evidence.sourceCategory,
    evidence.sourceData && typeof evidence.sourceData === 'object' && !Array.isArray(evidence.sourceData)
      ? (evidence.sourceData as Record<string, unknown>).category : undefined]
    .filter((value): value is string => typeof value === 'string');
  if (categories.some(category => relayCategory.test(category.trim()))) return true;

  const sale = saleEvidenceView(evidence, format);
  const titleFields = [sale.name, sale.spec].filter((value): value is string => typeof value === 'string');
  const title = titleFields.join(' ');
  const titleClaim = titleFields.flatMap(clauses).map(affirmativePart).join(' ');
  const text = JSON.stringify({ name: sale.name, spec: sale.spec, evidence: sale.evidence, sourceData: sale.sourceData });
  const titleRelay = (model.test(titleClaim) && api.test(titleClaim) && commercial.test(titleClaim))
    || (api.test(titleClaim) && /额度|余额|积分|请求|充值|credits?|quota/iu.test(titleClaim))
    || /sub2api.*(?:充值|兑换|余额)/iu.test(titleClaim);
  const deliveries = evidenceStrings(sale).flatMap(value => {
    const parts = clauses(value);
    return parts.flatMap((part, index) => {
      let claim = affirmativePart(part);
      if (!actualDelivery.test(claim)) return [];
      // Only an API delivery can inherit adjacent billing/credential details in this field.
      if (api.test(claim) && !negation.test(part)) {
        for (let next = index + 1; next < parts.length && deliveryDetail.test(parts[next]!); next++) {
          claim += ` ${parts[next]}`;
        }
      }
      return [claim];
    });
  });
  if (deliveries.some(claim => (soldModelApi.test(claim) && commercial.test(claim))
    || (/api[\s_-]*url/iu.test(claim) && /api[\s_-]*key/iu.test(claim)
      && model.test(claim) && /中转|relay|号池/iu.test(claim)))) return true;
  if (titleRelay && deliveries.some(claim => soldAccount.test(claim))) return false;
  if (account.test(title) && !/号池|中转|relay/iu.test(title)) return false;
  if ((unrelatedService.test(title) || unrelatedService.test(text)) && !/号池|中转|relay/iu.test(title)) return false;
  return titleRelay;
}
