import { standardProductDisplayName } from '@price-comparison/catalog/catalog-display';
import { CATALOG_SEO_CONTENT, PRODUCT_SEO_CONTENT } from '@price-comparison/catalog/seo-content';
import { SITE_NAME } from '@price-comparison/catalog/site-brand';
import { membershipKindLabel, type MembershipGroup } from '@price-comparison/catalog/membership-policy';
import type { PublicCatalogProduct } from '../catalog/catalog.repository.js';

export const DEFAULT_SITE_URL = 'https://price.yufu.pub';
export { SITE_NAME };
export const PRODUCT_PAGE_SIZE = 12;
export const PAGE_METADATA = {
  public: {
    path: '/', title: `数字商品比价平台 - ${SITE_NAME}`,
    description: `${SITE_NAME}是数字商品比价平台，聚合卡网、发卡站等第三方商铺报价，涵盖 ChatGPT、Claude、Gemini 等订阅、账号及其他数字商品。比较购买条件，查看价格走势与官方地区价。本站不参与交易，成交价以商家结算页为准。`,
  },
  tools: {
    path: '/tools', title: `AI 与 IP 检测工具 - ${SITE_NAME}`,
    description: '检测 OpenAI-compatible API 的响应、模型能力与稳定性，查询 IP 网络、风险及服务可达性。检测结果仅供参考，不作为模型来源证明。',
  },
  guide: { path: '/guide', title: `选购指南 - ${SITE_NAME}`, description: '看懂成品号、代充、租号和短期的区别，分清订阅保障与使用保障，核对真实充值、订单凭证、使用期限和售后条件，再比较价格。' },
  admin: { path: '/admin', title: `${SITE_NAME} · 管理端`, description: `${SITE_NAME}管理端。` },
  assistant: { path: '/assistant', title: `导购助手 - ${SITE_NAME}`, description: '说说你的用途和购买要求，通过独立对话了解选购条件与本站真实报价。' },
} as const;
export type PageKind = keyof typeof PAGE_METADATA;

export function publicPageNumber(value: unknown): number | null {
  if (Array.isArray(value)) {
    if (value.length > 1) return null;
    value = value[0];
  }
  if (value === undefined || value === null) return 1;
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,8}$/u.test(value)) return null;
  return Number(value);
}

export function productPagePath(id: string, page = 1, membershipKind?: MembershipGroup): string {
  return '/products/' + id + (membershipKind ? '/features/' + membershipKind : '') + (page > 1 ? '?page=' + page : '');
}

export function catalogPageMetadata(cursor?: string, page?: { path: string; title: string; description: string }) {
  const base = page ?? PAGE_METADATA.public;
  if (!cursor) return base;
  return { ...base, path: base.path + '?cursor=' + encodeURIComponent(cursor),
    title: page ? page.title + '（目录续页）' : 'AI 商品价格比较（目录续页） - ' + SITE_NAME };
}

export function productPageMetadata(product: Pick<PublicCatalogProduct, 'id' | 'name' | 'identity'>, page = 1, membershipKind?: MembershipGroup) {
  const name = standardProductDisplayName(product.name) + (membershipKind ? ' · ' + membershipKindLabel(membershipKind, product.identity) : '');
  return { path: productPagePath(product.id, page, membershipKind), title: name + '价格比较' + (page > 1 ? '（第' + page + '页）' : '') + ' - ' + SITE_NAME,
    description: '比较' + name + '的第三方商铺报价、交付方式、使用期限与售后，核对标价、结算价、采集时间和来源链接。成交价以商家结算页为准。' };
}

export function publicSourceUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function organizationSchema(origin: string) {
  return { '@type': 'Organization', '@id': origin + '/#organization', name: SITE_NAME, url: origin + '/',
    sameAs: ['https://github.com/hhtower/price-comparison'] };
}

function websiteSchema(origin: string) {
  return { '@type': 'WebSite', '@id': origin + '/#website', url: origin + '/', name: SITE_NAME, inLanguage: 'zh-CN',
    description: PAGE_METADATA.public.description,
    publisher: { '@id': origin + '/#organization' } };
}

function breadcrumbSchema(origin: string, path: string, title: string) {
  if (path === '/' || path.startsWith('/?')) return null;
  const label = title.replace(' - ' + SITE_NAME, '');
  return { '@type': 'BreadcrumbList', '@id': origin + path + '#breadcrumb', itemListElement: [
    { '@type': 'ListItem', position: 1, name: '首页', item: origin + '/' },
    { '@type': 'ListItem', position: 2, name: label, item: origin + path.split('?')[0] },
  ] };
}

function faqSchema(origin: string, path: string, items: readonly { question: string; answer: string }[]) {
  return { '@type': 'FAQPage', '@id': origin + path.split('?')[0] + '#faq',
    mainEntity: items.map(({ question, answer }) => ({ '@type': 'Question', name: question,
      acceptedAnswer: { '@type': 'Answer', text: answer } })) };
}

export function productPageSchema(product: Pick<PublicCatalogProduct, 'id' | 'name' | 'identity'>, origin: string,
  page = 1, membershipKind?: MembershipGroup): Record<string, unknown> {
  const metadata = productPageMetadata(product, page, membershipKind);
  const pageUrl = origin + metadata.path;
  const breadcrumb = breadcrumbSchema(origin, productPagePath(product.id, 1, membershipKind),
    standardProductDisplayName(product.name) + (membershipKind ? ' · ' + membershipKindLabel(membershipKind, product.identity) : ''))!;
  // These pages mix third-party terms and variants, rather than sell one purchasable product.
  return { '@context': 'https://schema.org', '@graph': [
    organizationSchema(origin),
    websiteSchema(origin),
    { '@type': 'CollectionPage', '@id': pageUrl + '#webpage', url: pageUrl, name: metadata.title, description: metadata.description,
      inLanguage: 'zh-CN', isPartOf: { '@id': origin + '/#website' },
      breadcrumb: { '@id': breadcrumb['@id'] } },
    breadcrumb,
    faqSchema(origin, metadata.path, PRODUCT_SEO_CONTENT.faq),
  ] };
}

export function pageSchema(kind: PageKind, origin: string, page: { path: string; title: string; description: string } = PAGE_METADATA[kind]): Record<string, unknown> | null {
  if (kind === 'admin' || kind === 'assistant') return null;
  const breadcrumb = breadcrumbSchema(origin, page.path, page.title);
  return {
    '@context': 'https://schema.org',
    '@graph': [
      organizationSchema(origin),
      websiteSchema(origin),
      { '@type': kind === 'public' ? 'CollectionPage' : 'WebPage', '@id': origin + page.path + '#webpage',
        url: origin + page.path, name: page.title, description: page.description, inLanguage: 'zh-CN',
        isPartOf: { '@id': origin + '/#website' }, ...(breadcrumb ? { breadcrumb: { '@id': breadcrumb['@id'] } } : {}) },
      ...(breadcrumb ? [breadcrumb] : []),
      ...(kind === 'public' ? [faqSchema(origin, page.path, CATALOG_SEO_CONTENT.faq)] : []),
    ],
  };
}
