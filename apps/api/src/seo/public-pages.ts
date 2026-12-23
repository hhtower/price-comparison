import { PURCHASE_GUIDE_CONTENT as guide, PURCHASE_GUIDE_FIELDS, PURCHASE_GUIDE_GROUPS } from '@price-comparison/catalog/purchase-guide-content';
import { standardProductDisplayName } from '@price-comparison/catalog/catalog-display';
import { MEMBERSHIP_GROUPS, membershipGroupKinds, membershipKindLabel, isGoogleMail, mergedFeature, type MembershipGroup } from '@price-comparison/catalog/membership-policy';
import type { FastifyAdapter } from '@nestjs/platform-fastify';
import { decodeCatalogCursor } from '../catalog/catalog.repository.js';
import type { CatalogOffer, CatalogPage, PublicCatalogProduct, PublicCatalogProducts } from '../catalog/catalog.repository.js';
import { normalizeCatalogQuery, type CatalogQueryInput } from '../catalog/catalog.service.js';
import { PAGE_METADATA, SITE_NAME, PRODUCT_PAGE_SIZE, catalogPageMetadata, pageSchema, productPageMetadata,
  productPagePath, productPageSchema, publicPageNumber, publicSourceUrl, type PageKind } from './page-metadata.js';
import { escapeHtml, siteOrigin } from './html.js';
import { registerResourcePages, RESOURCE_STATIC_PATHS } from './resource-pages.js';
import type { ReferenceCatalog } from '../official-reference/official-reference.types.js';

export interface PublicPagesOptions {
  readonly toolsMode?: 'hidden' | 'custom';
  readonly template: string;
  readonly siteUrl?: string;
  readonly renderHome?: () => string | Promise<string>;
  readonly catalogPage?: { path: string; title: string; description: string };
  readonly guidePages?: readonly { path: string; heading: string; title: string; description: string; content: string }[];
  readonly getCatalog: (input?: CatalogQueryInput) => Promise<CatalogPage>;
  readonly getProducts: () => Promise<PublicCatalogProducts>;
  readonly getSitemapFeatures?: () => Promise<readonly { id: string; feature: MembershipGroup }[]>;
  readonly getReportPaths?: () => Promise<readonly string[]>;
  readonly getProduct: (id: string) => Promise<PublicCatalogProduct | null>;
  readonly getOfficialReference?: () => Promise<ReferenceCatalog>;
}

function supportsFeature(product: PublicCatalogProduct, feature: MembershipGroup): boolean {
  return (product.isAiMembership || isGoogleMail(product.identity)) && membershipGroupKinds(product.identity).includes(feature);
}

function renderOffer(offer: CatalogOffer): string {
  const source = publicSourceUrl(offer.productUrl);
  const date = new Date(offer.capturedAt);
  const captured = Number.isNaN(date.getTime()) ? '更新时间未知' : '<time datetime="' + date.toISOString() + '">' + date.toISOString() + '</time>';
  const name = escapeHtml(offer.name);
  const price = offer.price != null && ['verified', 'expired', 'estimated'].includes(offer.priceStatus ?? '')
    ? escapeHtml(offer.price) + ' ' + escapeHtml(offer.currency)
      + (offer.priceStatus === 'expired' || offer.priceStatus === 'estimated' ? ' · 预估' : '')
    : '—';
  return '<li><p>' + (source ? '<a href="' + escapeHtml(source) + '" rel="noopener noreferrer">' + name + '</a>' : name)
    + ' · ' + escapeHtml(offer.shop) + (offer.independentShop ? '（自建站）' : '') + '</p><p>' + price
    + (offer.settlementQuantity > 1 ? ' · 按' + escapeHtml(offer.settlementQuantity) + '件结算' : '')
    + ' · ' + escapeHtml(offer.spec) + '</p><p>报价采集时间：' + captured
    + (offer.stale ? '（报价可能已过期）' : '') + '</p></li>';
}

function catalogContent(page: CatalogPage, metadata?: PublicPagesOptions['catalogPage']): string {
  const cards = page.items.flatMap<CatalogPage['items'][number] & { membershipKind?: MembershipGroup }>(item => item.isAiMembership || item.membershipGroups
    ? (item.membershipGroups ?? []).filter(group => group.productCount > 0 && group.kind !== 'unclassified')
      .map(group => ({ ...item, offers: group.offers, membershipKind: group.kind }))
    : [{ ...item, membershipKind: undefined }]);
  return '<h1 id="catalog-quotes">本站商品报价与来源</h1>'
    + (cards.length ? cards.map(item => '<article><h2><a href="' + escapeHtml(productPagePath(item.id, 1, item.membershipKind)) + '">'
      + escapeHtml(standardProductDisplayName(item.name) + (item.membershipKind ? ' · ' + membershipKindLabel(item.membershipKind, item.identity) : '')) + '</a></h2><p>平台：'
      + escapeHtml(item.platform) + '</p><ul>' + item.offers.map(renderOffer).join('') + '</ul></article>').join('')
      : '<p>暂无可用报价，请稍后再试。</p>')
    + (page.nextCursor ? '<nav aria-label="商品分页"><a rel="next" href="' + escapeHtml(catalogPageMetadata(page.nextCursor, metadata).path) + '">下一页商品</a></nav>' : '')
    + '<p>以上为商品报价摘要。启用 JavaScript 可搜索、筛选及加载更多商品和报价。</p>';
}

function guideContent(directory: string): string {
  return '<header class="product-page-heading guide-page-heading"><h1>' + escapeHtml(guide.title) + '</h1><a class="product-back-link" href="/">返回商品列表</a></header>'
    + directory + '<div class="purchase-guide-content">'
    + '<h2 id="guide-scenarios">' + escapeHtml(guide.scenariosTitle) + '</h2><div class="guide-grid">'
    + guide.scenarios.map(scenario => '<article class="guide-card guide-scenario" id="' + escapeHtml(scenario.id) + '"><h3>' + escapeHtml(scenario.title)
      + '</h3><p class="guide-choice">' + escapeHtml(scenario.choice) + '</p><p>' + escapeHtml(scenario.text) + '</p></article>').join('') + '</div>'
    + '<h2 id="guide-warranties">' + escapeHtml(guide.warrantiesTitle) + '</h2><div class="guide-warranties">'
    + ['subscription_warranty', 'usage_warranty'].map(name => '<dl id="guide-' + name + '"><div id="' + name + '"><dt>'
      + escapeHtml(PURCHASE_GUIDE_FIELDS[name]!.label) + '</dt><dd>' + escapeHtml(PURCHASE_GUIDE_FIELDS[name]!.explanation) + '</dd></div></dl>').join('') + '</div>'
    + '<details class="guide-more" id="guide-more"><summary>' + escapeHtml(guide.moreTitle) + '</summary>'
    + '<h2 id="guide-checklist">' + escapeHtml(guide.checklistTitle) + '</h2><dl class="guide-checklist">'
    + guide.checklist.map(item => '<div><dt>' + escapeHtml(item.title) + '</dt><dd>' + escapeHtml(item.text) + '</dd></div>').join('') + '</dl>'
    + '<div class="guide-comparison"><div class="guide-table-scroll" tabindex="0" role="region" aria-label="报价条件对比"><table><caption>'
    + escapeHtml(guide.comparison.title) + '</caption><thead><tr>'
    + guide.comparison.columns.map(column => '<th scope="col">' + escapeHtml(column) + '</th>').join('') + '</tr></thead><tbody>'
    + guide.comparison.rows.map(([label, a, b]) => '<tr><th scope="row">' + escapeHtml(label) + '</th><td>' + escapeHtml(a) + '</td><td>' + escapeHtml(b) + '</td></tr>').join('')
    + '</tbody></table></div><p class="guide-example-note">' + escapeHtml(guide.comparison.note) + '</p><p class="guide-takeaway">' + escapeHtml(guide.comparison.takeaway) + '</p></div>'
    + '<div id="guide-fields"><h2>' + escapeHtml(guide.glossaryTitle) + '</h2>'
    + '<dl class="guide-field-list"><div id="guide-2fa"><dt>' + escapeHtml(guide.twoFactor.title) + '</dt><dd>' + escapeHtml(guide.twoFactor.text) + '</dd></div></dl>'
    + PURCHASE_GUIDE_GROUPS.filter(group => !['subscription_warranty', 'usage_warranty'].includes(group.id)).map(group => '<dl class="guide-field-list" id="guide-' + group.id + '">'
      + Object.entries(PURCHASE_GUIDE_FIELDS).filter(([, field]) => field.displayGroup === group.id)
        .map(([name, field]) => '<div id="' + escapeHtml(name) + '"><dt>' + escapeHtml(field.label) + '</dt><dd>' + escapeHtml(field.explanation) + '</dd></div>').join('') + '</dl>').join('')
    + '</div></details></div><a class="guide-return" href="/">返回商品列表，开始选购<span aria-hidden="true"> →</span></a>';
}

function toolsContent(): string {
  return '<h1>AI 与 IP 检测工具</h1><p>' + escapeHtml(PAGE_METADATA.tools.description) + '</p>'
    + '<section><h2>AI 接口检测</h2><p>输入接口地址、模型和 API Key，按选择的项目检测响应、工具调用、多轮对话等能力。</p></section>'
    + '<section><h2>IP 检测</h2><p>查询 IP 的网络资料、风险信号及 AI、流媒体服务可达性。</p></section>'
    + '<p>检测结果仅反映本次观测，模型名称或指纹匹配不能证明模型来源。启用 JavaScript 后可使用交互检测。</p>';
}

function renderPage({ template, toolsMode }: PublicPagesOptions, kind: PageKind, origin: string, content: string, unavailable = false,
  custom?: { readonly page: ReturnType<typeof productPageMetadata>; readonly schema?: Record<string, unknown> }): string {
  const page = custom?.page ?? PAGE_METADATA[kind];
  const noindex = kind === 'admin' || kind === 'assistant' || (kind === 'tools' && toolsMode === 'hidden') || unavailable;
  const canonical = origin + page.path;
  const schema = noindex ? null : custom?.schema ?? pageSchema(kind, origin, page);
  const metadata = '<meta name="description" content="' + escapeHtml(page.description) + '">'
    + '<meta name="robots" content="' + (noindex ? 'noindex, nofollow' : 'index, follow, max-image-preview:large') + '">'
    + '<link rel="canonical" href="' + escapeHtml(canonical) + '">'
    + '<meta property="og:type" content="website"><meta property="og:locale" content="zh_CN">'
    + '<meta property="og:site_name" content="' + SITE_NAME + '"><meta property="og:title" content="' + escapeHtml(page.title) + '">'
    + '<meta property="og:description" content="' + escapeHtml(page.description) + '"><meta property="og:url" content="' + escapeHtml(canonical) + '">'
    + '<meta name="twitter:card" content="summary"><meta name="twitter:title" content="' + escapeHtml(page.title) + '">'
    + '<meta name="twitter:description" content="' + escapeHtml(page.description) + '">'
    + (schema ? '<script id="page-structured-data" type="application/ld+json">' + JSON.stringify(schema).replace(/</gu, '\\u003c') + '</script>' : '');
  const navigation = kind === 'guide'
    ? ''
    : '<nav aria-label="网站导航"><a href="/">' + escapeHtml(SITE_NAME) + '</a>'
      + (toolsMode === 'hidden' ? '' : ` · <a href="/tools">${toolsMode === 'custom' ? '实用工具' : '检测工具'}</a>`) + ' · <a href="/guide">新手指南</a></nav>';
  const body = '<main class="seo-document' + (kind === 'guide' ? ' purchase-guide-page' : '') + '">' + navigation + content + '</main>';
  return template.replace(/<title>[\s\S]*?<\/title>/u, () => '<title>' + escapeHtml(page.title) + '</title>')
    .replace(/<meta\s+name="description"[^>]*>/u, '')
    .replace('</head>', () => metadata + '</head>')
    .replace('<div id="root"></div>', () => '<div id="root">' + body + '</div>');
}

export function registerPublicPages(adapter: FastifyAdapter, options: PublicPagesOptions): void {
  const server = adapter.getInstance();
  const catalogPaths = options.catalogPage ? [options.catalogPage.path] : [];
  const guides = options.guidePages ?? [];
  const guidePaths = ['/guide', ...guides.map(page => page.path)];
  const origin = siteOrigin(options.siteUrl);
  const resourceSitemap = options.getOfficialReference
    ? registerResourcePages(adapter, origin, options.getOfficialReference, options.catalogPage?.path, Boolean(options.getReportPaths)) : undefined;
  const excluded = ['/api/', '/v1/', '/metrics', '/ready', '/health'];
  // React replaces the server HTML and needs these public read endpoints to render.
  // Exact/path-query rules avoid accidentally allowing similarly prefixed private routes.
  const renderResources = ['/api/catalog$', '/api/catalog?', '/api/catalog/facets$', '/api/catalog/facets?',
    '/api/catalog/products$', '/api/catalog/products?', '/api/catalog/products/', '/api/quality/catalog$'];
  if (options.renderHome) renderResources.push('/api/home$');
  server.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0]!;
    if (/^\/(?:admin|assistant|api|v1)(?:\/|$)/u.test(path) || ['/metrics', '/ready', '/health'].includes(path)) {
      reply.header('X-Robots-Tag', 'noindex, nofollow');
    }
  });
  // The wildcard policy also applies to Googlebot, Bingbot, Baiduspider and AI search crawlers.
  // Admin is deliberately crawlable so crawlers can see its noindex directive.
  server.get('/robots.txt', async (_request, reply) => reply.type('text/plain; charset=utf-8')
    .send(['User-agent: *', 'Allow: /', ...renderResources.map(path => 'Allow: ' + path),
      ...excluded.map(path => 'Disallow: ' + path), 'Sitemap: ' + origin + '/sitemap.xml', ''].join('\n')));
  server.get('/sitemap.xml', async (request, reply) => {
    try {
      const products = await options.getProducts();
      const features = new Set<string>();
      if (options.getSitemapFeatures) {
        const byId = new Map(products.items.map(product => [product.id, product]));
        try {
          for (const { id, feature } of await options.getSitemapFeatures()) {
            const product = byId.get(id);
            if (product && feature !== 'unclassified' && supportsFeature(product, feature)) features.add(productPagePath(id, 1, feature));
          }
        } catch { request.log.warn('product feature sitemap unavailable'); }
      }
      const reports = new Set<string>();
      if (options.getReportPaths) {
        try {
          for (const path of await options.getReportPaths()) {
            if (/^\/(?:en\/)?reports(?:\/[a-z0-9-]+)*$/u.test(path)) reports.add(path);
          }
        } catch { request.log.warn('report sitemap unavailable'); }
      }
      let resources: readonly string[] = [];
      if (resourceSitemap) {
        try { resources = await resourceSitemap(); }
        catch {
          request.log.warn('resource price sitemap unavailable');
          resources = RESOURCE_STATIC_PATHS;
        }
      }
      return reply.type('application/xml; charset=utf-8').header('Cache-Control', 'no-cache')
        .send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
          + ['/', ...catalogPaths, ...(options.toolsMode === 'hidden' ? [] : ['/tools']), ...guidePaths, ...products.items.map(product => productPagePath(product.id)), ...features, ...resources, ...reports]
            .map(path => '<url><loc>' + escapeHtml(origin + path) + '</loc></url>').join('') + '</urlset>');
    } catch {
      request.log.warn('public product sitemap unavailable');
      return reply.code(503).header('Retry-After', '60').header('X-Robots-Tag', 'noindex, nofollow').send('Sitemap temporarily unavailable');
    }
  });
  for (const path of ['/products/:id', '/products/:id/features/:kind']) server.get(path, async (request, reply) => {
    const { id, kind } = request.params as { id: string; kind?: string };
    const pageNumber = publicPageNumber((request.query as Record<string, unknown>).page);
    reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache');
    const missing = (message = '商品不存在') => reply.code(404).header('X-Robots-Tag', 'noindex, nofollow')
      .send(renderPage(options, 'public', origin, '<h1>' + message + '</h1>', true));
    if (!pageNumber) return missing('商品分页不存在');
    if (!/^[1-9][0-9]{0,18}$/u.test(id) || BigInt(id) >= 2n ** 63n) return missing();
    if (kind !== undefined && !MEMBERSHIP_GROUPS.includes(kind as MembershipGroup)) return missing();
    const membershipKind = kind as MembershipGroup | undefined;
    const { quantity, tag, currency = 'CNY' } = request.query as Record<string, string | string[]>;
    let filters;
    try { filters = normalizeCatalogQuery({ quantity, tag, currency }); }
    catch { return missing('购买条件无效'); }
    const params = new URLSearchParams();
    if (filters.quantity) params.set('quantity', String(filters.quantity));
    if (filters.currency !== 'CNY') params.set('currency', filters.currency!);
    for (const condition of filters.tags) params.append('tag', JSON.stringify(condition));
    const scopedUrl = (path: string) => params.size ? path + (path.includes('?') ? '&' : '?') + params : path;
    try {
      const product = await options.getProduct(id);
      if (!product) return missing();
      if (product.mergedIntoId) return reply.code(308).redirect(scopedUrl(productPagePath(product.mergedIntoId, pageNumber, mergedFeature(product.identity, membershipKind))));
      if (membershipKind && !supportsFeature(product, membershipKind)) return missing();
      const catalog = await options.getCatalog({ standardProductId: id, detailKind: 'offers', detailPage: pageNumber - 1, detailPageSize: PRODUCT_PAGE_SIZE, currency: filters.currency, offerSort: 'price',
        ...(filters.quantity ? { quantity: filters.quantity } : {}),
        ...(filters.tags.length ? { tags: filters.tags } : {}),
        ...(membershipKind ? { membershipKinds: [membershipKind] } : {}) });
      const item = catalog.items[0];
      const offers = item?.detail?.kind === 'offers' ? item.detail.entries : item?.offers ?? [];
      if (pageNumber > 1 && !offers.length) return missing('商品分页不存在');
      const total = item?.detail?.total ?? offers.length;
      if (pageNumber > 1 && (pageNumber - 1) * PRODUCT_PAGE_SIZE >= total) return missing('商品分页不存在');
      const page = productPageMetadata(product, pageNumber, membershipKind);
      const schema = productPageSchema(product, origin, pageNumber, membershipKind);
      const content = '<h1>' + escapeHtml(standardProductDisplayName(product.name) + (membershipKind ? ' · ' + membershipKindLabel(membershipKind, product.identity) : '')) + '</h1>'
        + '<h2 id="catalog-quotes">商铺报价与来源</h2>'
        + (offers.length ? '<ul>' + offers.map(renderOffer).join('') + '</ul>' : '<p>暂无可用报价，请稍后再试。</p>')
        + '<nav aria-label="报价分页">'
        + (pageNumber > 1 ? '<a rel="prev" href="' + escapeHtml(scopedUrl(productPagePath(id, pageNumber - 1, membershipKind))) + '">上一页报价</a> · ' : '')
        + '<span>第' + pageNumber + '页</span>'
        + (pageNumber * PRODUCT_PAGE_SIZE < total ? ' · <a rel="next" href="' + escapeHtml(scopedUrl(productPagePath(id, pageNumber + 1, membershipKind))) + '">下一页报价</a>' : '') + '</nav>';
      return reply.send(renderPage(options, 'public', origin, content, false, { page, schema }));
    } catch {
      request.log.warn('public product HTML unavailable');
      return reply.code(503).header('Retry-After', '60').header('X-Robots-Tag', 'noindex, nofollow')
        .send(renderPage(options, 'public', origin, '<h1>商品报价暂时不可用</h1><p>请稍后重试。</p>', true));
    }
  });
  for (const path of ['/', ...catalogPaths]) server.get(path, async (request, reply) => {
    reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache');
    const renderHome = path === '/' && options.renderHome;
    const metadata = path === '/' ? undefined : options.catalogPage;
    const cursor = renderHome ? undefined : (request.query as Record<string, unknown>).cursor;
    if (cursor !== undefined) {
      try {
        if (typeof cursor !== 'string' || cursor.length > 1024 || decodeCatalogCursor(cursor).sort) throw new Error();
      } catch {
        return reply.code(404).header('X-Robots-Tag', 'noindex, nofollow')
          .send(renderPage(options, 'public', origin, '<h1>商品分页不存在</h1>', true));
      }
    }
    try {
      if (renderHome) {
        return reply.send(renderPage(options, 'public', origin, await renderHome(), false, {
          page: PAGE_METADATA.public,
          schema: { '@context': 'https://schema.org', '@type': 'WebPage', url: origin + '/', name: PAGE_METADATA.public.title },
        }));
      }
      // Reuses CatalogService's bounded summary and existing versioned cache; no bot-specific content.
      const catalog = await options.getCatalog(cursor ? { cursor: cursor as string, limit: 20 } : undefined);
      if (cursor && !catalog.items.length) return reply.code(404).header('X-Robots-Tag', 'noindex, nofollow')
        .send(renderPage(options, 'public', origin, '<h1>商品分页不存在</h1>', true));
      return reply.send(renderPage(options, 'public', origin, catalogContent(catalog, metadata), false,
        { page: catalogPageMetadata(cursor as string | undefined, metadata) }));
    } catch {
      request.log.warn('public catalog HTML unavailable');
      return reply.code(503).header('Retry-After', '60').header('X-Robots-Tag', 'noindex, nofollow')
        .send(renderPage(options, 'public', origin, '<h1>商品报价暂时不可用</h1><p>请稍后重试。</p>', true));
    }
  });
  const directory = guides.length ? '<nav aria-label="选购主题">' + guides.map(page =>
    `<a href="${escapeHtml(page.path)}">${escapeHtml(page.heading)}</a>`).join(' · ') + '</nav>' : '';
  server.get('/guide', async (_request, reply) => reply.type('text/html; charset=utf-8')
    .send(renderPage(options, 'guide', origin, guideContent(directory))));
  for (const page of guides) {
    if (!/^\/guide\/[a-z0-9-]+$/u.test(page.path)) throw new Error('Invalid guide path');
    const body = `<a href="/guide">选购指南</a><h1>${escapeHtml(page.heading)}</h1><p>${escapeHtml(page.description)}</p>${page.content}`;
    server.get(page.path, async (_request, reply) => reply.type('text/html; charset=utf-8')
      .send(renderPage(options, 'guide', origin, body, false, { page })));
  }
  if (options.toolsMode !== 'custom') server.get('/tools', async (_request, reply) => {
    if (options.toolsMode === 'hidden') reply.header('X-Robots-Tag', 'noindex, nofollow');
    return reply.type('text/html; charset=utf-8').send(renderPage(options, 'tools', origin, toolsContent()));
  });
  server.get('/admin', async (_request, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store')
    .send(renderPage(options, 'admin', origin, '<h1>管理端</h1><p>请启用 JavaScript 并登录。</p>')));
  server.get('/assistant', async (_request, reply) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store')
    .send(renderPage(options, 'assistant', origin, '<h1>导购助手</h1><p>启用 JavaScript 后查看服务状态并开始独立对话。</p><p><a href="/guide">查看选购指南</a> · <a href="/">返回商品列表</a></p>')));
  server.get('/mcp', async (_request, reply) => reply.type('text/html; charset=utf-8')
    .header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex, nofollow')
    .send(renderPage(options, 'public', origin,
      '<h1>Skill / MCP 接入</h1><p>一次申请，共用密钥。通过 Skill 或 MCP 查询商品、商铺报价与价格历史，统一审核、限流和有效期。</p><p><a href="/assets/access/skill.md">Skill 接入说明</a> · <a href="/assets/access/mcp.md">MCP 接入说明</a></p><p>启用 JavaScript 后登录、提交申请或领取密钥。</p>',
      true, { page: { path: '/mcp', title: 'Skill / MCP 接入 - ' + SITE_NAME, description: '一次申请，共用密钥，通过 Skill 或 MCP 查询商品、商铺报价与价格历史。' } })));
  for (const path of [...catalogPaths, '/tools', '/admin', ...guidePaths, '/assistant', '/mcp']) server.get(path + '/', async (request, reply) => {
    const queryIndex = request.url.indexOf('?');
    return reply.code(308).redirect(path + (queryIndex < 0 ? '' : request.url.slice(queryIndex)));
  });
}
