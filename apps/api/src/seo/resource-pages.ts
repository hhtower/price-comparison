import type { FastifyAdapter } from '@nestjs/platform-fastify';
import { formatPeriod, formatPlanName, googlePlanIdentity } from '@price-comparison/catalog/official-reference';
import { Cache, createMemoryStore } from '../cache/cache.js';
import { REFERENCE_APPS } from '../official-reference/official-reference.catalog.js';
import type { ReferenceCatalog, ReferenceCatalogPlan, ReferenceCatalogPrice } from '../official-reference/official-reference.types.js';
import { escapeHtml as html } from './html.js';
import { pageSchema, publicSourceUrl, SITE_NAME } from './page-metadata.js';

const guides = [
  { path: '/resources/price-history', title: '数字商品的历史低价怎么看？',
    description: '用一份月卡的例子，读懂近 30 天价格走势、降价幅度和缺失日期。',
    sections: [
      ['今天便宜了多少？', '假设同一款月卡，7 天前最低 35 元，今天最低 29 元，差价就是 6 元。如果你在 3 天前以 32 元关注，和关注时相比只降了 3 元。两个数字都成立，区别在于拿哪一天做比较。'],
      ['先看低价对应的条件', '打开商品的价格走势，展开历史记录，找到低价当天对应的商铺、规格、实测数量和支付方式。比如 25 元需要一次买 5 份，29 元可以单买。只买一份时，可以先把实测数量设为 1，再看低价日期。'],
      ['曲线断开了怎么办？', '缺少记录的日期无法判断当日价格，不能按零元或前一天的价格计算。某天的低价也可能来自已经下架的商铺。若上周只有两天有记录，能确认的是这两天里观察到的最低价。'],
      ['什么情况下值得再看一眼？', '如果今天的报价接近过去的低点，先确认使用期限、交付方式和售后是否相同，再到来源商铺核对库存和应付金额。历史低价可以帮助衡量当前报价，无法预测下一次降价。'],
    ] },
  { path: '/resources/checkout-price', title: '单价更低，为什么结算时反而要多付？',
    description: '从起订量、手续费和订阅期限入手，算清单件价格与这次实际要支付的总额。',
    sections: [
      ['先算这次要付多少', '假设甲店的月卡每份 29 元，可以单买。乙店每份 25 元，至少买 5 份。买一份只需在甲店付 29 元，选择乙店则要一次支付 125 元。如果确实需要 5 份，甲店共 145 元，这时乙店可以省 20 元。'],
      ['同样买一份，为什么还有差价？', '举例来说，商品页显示 28 元，结算时所选支付方式另收 2 元，实际应付 30 元。另一家标价 29 元，结算不加收费用，最终少付 1 元。核对订单明细时，已经包含在应付总额里的费用无需再加一次。'],
      ['按月折算也要看期限', '一年 240 元，平均每月 20 元。如果只打算使用两个月，每月 29 元的月付方案总共需要 58 元。比较时还应确认能否按月取消、是否自动续费，以及折扣是否仅限首次购买。'],
      ['下单前再核一次', '在商品页筛选需要的规格、期限和数量，再到来源商铺确认支付方式、优惠资格和最终金额。若报价只给出预估值，先查看实际结算页，再决定是否下单。'],
    ] },
  { path: '/resources/quote-comparison', title: '数字商品价格比较',
    description: '比较 ChatGPT、Claude 和 Gemini 等第三方订阅报价时，先核对购买条件，再看结算价。付款前回到来源商铺确认库存和应付金额。',
    sections: [
      ['核对 5 项购买条件', '同名套餐可能包含不同权益。先核对交付方式、使用期限、账号归属、售后范围和起订量。例如，给自己的账号代充一个月，和租用商家的账号一个月，交付方式和账号归属都不同。'],
      ['区分 2 种价格口径', '标价来自商品页面，结算价用于比较实际付款金额。选好规格、数量和支付方式后，再比较同一条件下的结算价。预估价或缺失的价格不能当作成交价。'],
      ['最多并排比较 3 条报价', '打开商品详情，在报价旁勾选“对比”，并排查看商铺、价格、规格和更新时间。如果一条报价更便宜，先确认它是否要求一次购买多份，或只提供更短的使用期限。'],
    ],
    faq: [
      { question: '如何比较 ChatGPT、Claude 和 Gemini 的第三方订阅报价？',
        answer: '先选择平台和套餐，再核对交付方式、使用期限、账号归属与售后。条件一致后比较结算价，并打开来源商铺确认库存。' },
      { question: 'AI 订阅商品的标价与结算价为什么不同？',
        answer: '支付方式、手续费、优惠和起订量可能改变结算金额。标价与结算价分开展示，最终金额以商家结算页为准。' },
      { question: '页面中的报价采集时间是否代表现在仍有库存？',
        answer: '不代表。采集时间只说明观测发生的时间，价格、库存和售后可能变化，付款前需回到来源商铺确认。' },
      { question: `${SITE_NAME}是否销售账号或提供交易担保？`,
        answer: '不销售、不代收货款，也不提供交易担保。本站仅展示报价信息，付款、交付、退款和售后由买家与商家处理。' },
    ] },
];
export const RESOURCE_STATIC_PATHS = ['/resources', '/resources/methodology', ...guides.map(page => page.path)];
const platforms = [
  { slug: 'chatgpt', appId: '6448311069' },
  { slug: 'claude', appId: '6473753684' },
  { slug: 'gemini', appId: '6477489729' },
].map(platform => ({ ...platform, ...REFERENCE_APPS.find(app => app.id === platform.appId)!,
  path: '/resources/prices/' + platform.slug }));
const indexPage = { path: '/resources', title: 'AI 订阅价格与选购资料',
  description: '查看 ChatGPT、Claude、Gemini 的官方订阅地区价，了解标价、结算价、预估价和购买条件，再进入知途 · 拾价比较商铺报价。' };
const methodPage = { path: '/resources/methodology', title: 'AI 订阅报价怎么看：价格、期限与质保口径',
  description: '理解 AI 订阅的标价、结算价、预估价和起订量，区分期限、交付方式、订阅保障与使用保障，核对来源和采集时间。' };

export function renderDocument({ origin, catalogPath }: { origin: string; catalogPath: string | undefined },
  page: typeof indexPage & { lang?: 'zh-CN' | 'en'; alternate?: string }, content: string, noindex = false): string {
  const title = page.title + ' - ' + SITE_NAME;
  const url = origin + page.path;
  const schema = noindex ? null : pageSchema('guide', origin, { ...page, title });
  const english = page.lang === 'en';
  const alternate = page.alternate && !noindex ? origin + page.alternate : null;
  return `<!doctype html><html lang="${english ? 'en' : 'zh-CN'}"><head><meta charset="UTF-8">`
    + (alternate ? `<link rel="alternate" hreflang="zh-CN" href="${html(english ? alternate : url)}">`
      + `<link rel="alternate" hreflang="en" href="${html(english ? url : alternate)}">` : '')
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + html(title) + '</title><meta name="description" content="' + html(page.description) + '">'
    + '<meta name="robots" content="' + (noindex ? 'noindex, follow' : 'index, follow, max-image-preview:large') + '">'
    + '<link rel="canonical" href="' + html(url) + '"><link rel="icon" type="image/png" href="/assets/favicon.png">'
    + '<link rel="stylesheet" href="/assets/resources.css">'
    + `<meta property="og:type" content="website"><meta property="og:locale" content="${english ? 'en_US' : 'zh_CN'}">`
    + '<meta property="og:site_name" content="' + html(SITE_NAME) + '"><meta property="og:title" content="' + html(title) + '">'
    + '<meta property="og:description" content="' + html(page.description) + '"><meta property="og:url" content="' + html(url) + '">'
    + '<meta name="twitter:card" content="summary"><meta name="twitter:title" content="' + html(title) + '">'
    + '<meta name="twitter:description" content="' + html(page.description) + '">'
    + (schema ? '<script type="application/ld+json">' + JSON.stringify(schema).replace(/</gu, '\\u003c') + '</script>' : '')
    + `</head><body class="resource-document"><a class="skip-link" href="#content">${english ? 'Skip to content' : '跳到正文'}</a>`
    + '<header class="resource-header"><a class="resource-brand" href="/"><img src="/assets/favicon.png" width="43" height="43" alt="">'
    + html(SITE_NAME) + (english ? '</a><nav aria-label="Main"><a href="/">Home</a>'
      + (catalogPath ? `<a href="${html(catalogPath)}">Market (ZH)</a>` : '') + '</nav></header>'
      + '<main id="content" class="resource-main">' : '</a><nav aria-label="主导航"><a href="/">首页</a>'
    + (catalogPath ? `<a href="${html(catalogPath)}">商品行情</a>` : '')
    + '<a href="/guide">选购指南</a><a href="/resources"' + (page.path.startsWith('/resources') ? ' aria-current="true"' : '') + '>比价资料</a></nav></header>'
    + '<main id="content" class="resource-main"><nav class="resource-nav" aria-label="资料导航"><a href="/resources"'
    + (page.path === '/resources' ? ' aria-current="page"' : '') + '>价格与选购资料</a><a href="/resources/methodology"'
    + (page.path === '/resources/methodology' ? ' aria-current="page"' : '') + '>报价口径</a></nav>')
    + (alternate ? `<a href="${html(alternate)}" lang="${english ? 'zh-CN' : 'en'}">${english ? '简体中文' : 'English'}</a>` : '')
    + '<div class="resource-heading"><h1>' + html(page.title) + '</h1><p>' + html(page.description) + '</p></div>'
    + content + (english ? '</main><footer class="resource-footer"><a class="home-link" href="/">Compare prices (ZH)</a></footer></body></html>'
      : '</main><footer class="resource-footer"><div><strong>继续比较商铺报价</strong>'
    + '<p>按套餐、交付方式、期限和售后筛选；成交前请回到来源商铺确认。</p></div>'
    + '<a class="home-link" href="/">进入比价首页</a></footer></body></html>');
}

function indexContent(reports: boolean): string {
  return '<section class="resource-panel"><h2>官方订阅地区价</h2><p>先了解官方订阅的价格和购买条件，再按同一套餐比较第三方报价。'
    + '以下资料来自已发布的官方页面观测，按订阅方案和计费周期分别展示，不代表所有渠道或所有地区。</p><div class="resource-cards">'
    + platforms.map(platform => '<a class="resource-card" href="' + platform.path + '"><strong>' + html(platform.name)
      + ' 官方地区价</strong><span>查看已采集套餐、原币标价、人民币换算及来源时间。</span><span class="resource-card-action">查看地区价 →</span></a>').join('')
    + '</div></section><section class="resource-panel"><h2>买之前，先统一比较条件</h2>'
    + '<ol class="resource-checklist"><li><strong>确认比较对象。</strong>官方订阅、给自己的账号代充、成品号与租号交付不同；同名商品不代表权益相同。</li>'
    + '<li><strong>核对期限和保障。</strong>使用期限、订阅保障和使用保障分别核对，不能把短期体验与整月订阅直接比较。</li>'
    + '<li><strong>检查价格口径。</strong>标价、结算价和预估价分开看；支付方式、优惠资格及起订量都可能改变实际金额。</li>'
    + '<li><strong>打开来源确认。</strong>采集时间只说明观测时间，价格、库存和售后可能变化。</li></ol>'
    + '<p><a href="/resources/methodology">查看完整报价口径</a> · <a href="/guide">查看现有选购指南</a></p></section>'
    + '<section class="resource-panel"><h2>比价实例</h2><div class="resource-cards">'
    + guides.map(page => `<a class="resource-card" href="${page.path}"><strong>${html(page.title)}</strong><span>${html(page.description)}</span></a>`).join('')
    + '</div></section><section class="resource-panel"><h2>这些资料能帮助你做什么？</h2><p>'
    + html(SITE_NAME) + '提供 AI 订阅与账号的价格信息。你可以先读这里的官方价与比较方法，再进入首页搜索商品、比较商铺和'
    + (reports ? '<a href="/reports">查看价格走势</a>' : '查看价格走势') + '。'
    + '官方地区价不是第三方商铺的成交承诺，本站不销售商品、不代收货款，也不提供交易担保。</p></section>';
}

function methodContent(): string {
  return '<section class="resource-panel"><h2>同名商品，先核对四项条件</h2>'
    + '<dl class="resource-definitions"><div><dt>套餐与交付方式</dt><dd>先确认平台、套餐权益，再区分代充、成品号、租号与短期使用。'
    + '资格账号、兑换码或团队席位的交付条件也要单独核对，不能只依据商品名中的套餐词判断。</dd></div>'
    + '<div><dt>期限与数量</dt><dd>确认报价对应的使用期限、账号或席位数量，以及是否需要多件起购。'
    + '例如，一条七天报价和一条整月报价，不能因为名称相同就直接判断哪条更划算。</dd></div>'
    + '<div><dt>订阅保障</dt><dd>关注购买的订阅权益是否在约定范围内持续有效，以及权益异常时的处理条件；不要从“可登录”推断订阅仍然有效。</dd></div>'
    + '<div><dt>使用保障</dt><dd>关注登录和使用问题的售后范围。使用保障不自动等于订阅保障，具体期限、限制和处理方式以商家说明为准。</dd></div></dl>'
    + '<p><a href="/guide">在选购指南中查看交付与保障说明</a></p></section>'
    + '<section class="resource-panel"><h2>标价、结算价和预估价有什么区别？</h2>'
    + '<dl class="resource-definitions"><div><dt>标价</dt><dd>来源商品页面展示的金额，是核对报价的起点。'
    + '规格、支付手续费、优惠和购买数量都可能影响最终付款。</dd></div>'
    + '<div><dt>结算价</dt><dd>报价用于比较的结算口径。需要结合币种、规格及起订量阅读；已核验的结算信息也不是库存保证或商家履约背书。</dd></div>'
    + '<div><dt>预估价与过期信息</dt><dd>预估或已过期的价格需要再次核对；缺失的价格不按零元处理。'
    + '不要把这些值当作现在一定能买到的价格，最终金额以商家结算页为准。</dd></div></dl></section>'
    + '<section class="resource-panel"><h2>官方地区价怎样比较？</h2>'
    + '<p>官方价资料按已采集的订阅方案、周期和每席位口径分别展示。不同 SKU 即使名称相似，也不会据此当作同一个方案。'
    + '软件本体和一次性购买不进入订阅价格表；Gemini 只展示已确认的 AI 套餐，不把纯网盘容量当作 AI 订阅。'
    + '同名方案后的编号仅用于区分不同记录，不代表权益等级。</p><p>人民币金额仅为换算参考。只有未标记过期、存在有效换算且周期明确的同一方案报价，'
    + '才参与该方案的人民币最低值摘要。暂无汇率的条目保留原币价，不参与人民币排序结论。</p>'
    + '<p>地区、税费、支付方式、账号资格及优惠可能影响能否开通和实际扣款。表格中的低价只限本页已采集范围，'
    + '不代表全球最低价，也不保证每位用户都能使用相同购买条件。</p></section>'
    + '<section class="resource-panel"><h2>来源、更新时间与纠错</h2>'
    + '<p>官方价格表保留原始来源链接和每条记录的采集时间，并单独展示汇率日期。页面显示的是已发布的观测，不是实时订单结果。'
    + '过去观察到价格或库存，并不代表它们现在仍然有效。</p><p>第三方报价请通过首页进入对应商品，打开来源商铺核对；'
    + '发现价格、库存或描述异常时，可以使用报价旁的举报入口反馈。本站仅提供信息，付款、交付、退款和售后由买家与商家处理。</p></section>';
}

function validPrice(price: ReferenceCatalogPrice): boolean {
  return Number.isFinite(price.amount) && price.amount >= 0
    && Number.isFinite(Date.parse(price.capturedAt)) && publicSourceUrl(price.sourceUrl) !== null;
}

function subscriptionPlans(catalog: ReferenceCatalog, appId: string): ReferenceCatalogPlan[] {
  return (catalog.apps.find(app => app.id === appId)?.plans ?? [])
    .filter(plan => plan.kind === 'subscription' && (appId !== '6477489729' || googlePlanIdentity(appId, plan) !== null))
    .map(plan => ({ ...plan, prices: plan.prices.filter(validPrice) }))
    .filter(plan => plan.prices.length > 0);
}

function converted(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0;
}

function time(value: string): string {
  const iso = new Date(value).toISOString();
  return '<time datetime="' + iso + '">' + iso.slice(0, 10) + ' ' + iso.slice(11, 16) + ' UTC</time>';
}

function sourceLink(price: ReferenceCatalogPrice): string {
  const url = publicSourceUrl(price.sourceUrl)!;
  const source = new URL(url).hostname === 'apps.apple.com' ? 'App Store' : '官方网页';
  return '<a class="resource-source" href="' + html(url) + '" rel="noopener noreferrer">' + source + '</a>';
}

function priceContent(catalog: ReferenceCatalog, plans: ReferenceCatalogPlan[]): string {
  return '<aside class="resource-note"><strong>先确认比较范围</strong><p>仅展示已经采集的官方订阅方案，不代表所有渠道或所有地区。'
    + '每个方案按原有计费周期分别比较，每席位价格不等于整个团队的总价。地区资格、税费和支付条件请回到官方来源核对。</p>'
    + '<p>汇率日期：' + html(catalog.exchangeDate ?? '暂无有效汇率') + '。标记过期或缺少换算的记录不参与人民币最低值摘要。</p></aside>'
    + plans.map((plan, index) => {
      const label = formatPlanName(plan) + ' · ' + (formatPeriod(plan.period, plan.unit) || '周期未标明');
      const eligible = /^P[1-9][0-9]*[DWMY]$/.test(plan.period ?? '')
        ? plan.prices.filter(price => !price.stale && converted(price.cnyAmount)) : [];
      const minimum = eligible.length ? eligible.reduce((best, price) => price.cnyAmount! < best.cnyAmount! ? price : best) : null;
      return '<details class="resource-panel resource-plan"' + (index === 0 ? ' open' : '') + '><summary><h2>'
        + html(label) + '<small>' + plan.prices.length + ' 条地区价</small></h2></summary><p class="price-summary">'
        + (minimum === null ? '暂无可用于人民币比较的有效报价，请核对原币价、周期和来源时间。'
          : html(label) + '：本页 ' + eligible.length + ' 条未过期且可换算的报价中，最低参考价为'
            + html(minimum.countryName) + ' ' + minimum.amount.toFixed(2) + ' ' + html(minimum.currency)
            + '（约 ¥' + minimum.cnyAmount!.toFixed(2) + '）。采集于 ' + time(minimum.capturedAt) + '，来源：' + sourceLink(minimum) + '。')
        + '</p><div class="resource-table-scroll" tabindex="0" role="region" aria-labelledby="price-table-' + index + '">'
        + '<table><caption id="price-table-' + index + '">' + html(label) + '官方价格与来源'
        + '<span class="resource-table-hint">横向滑动查看完整信息</span></caption>'
        + '<thead><tr><th scope="col">地区 / 渠道</th><th scope="col">原币标价</th><th scope="col">约合人民币</th>'
        + '<th scope="col">采集时间</th><th scope="col">状态</th></tr></thead><tbody>'
        + plan.prices.map(price => {
          return '<tr><th scope="row">' + html(price.countryName) + sourceLink(price) + '</th><td class="resource-money">'
            + price.amount.toFixed(2) + ' ' + html(price.currency) + '</td><td class="resource-money">'
            + (converted(price.cnyAmount) ? '¥' + price.cnyAmount.toFixed(2) : '暂无汇率') + '</td><td>'
            + time(price.capturedAt) + '</td><td><span class="' + (price.stale ? 'resource-stale' : 'resource-current') + '">'
            + (price.stale ? '价格或汇率已过期' : '已采集') + '</span></td></tr>';
        }).join('') + '</tbody></table></div></details>';
    }).join('')
    + '<section class="resource-panel"><h2>官方价与商铺报价怎样一起看？</h2>'
    + '<p>这里的表格提供官方公开价格参考。第三方报价可能对应代充、成品号、租号或不同期限，不能只依据套餐名称直接相减。'
    + '进入比价首页后，先统一交付方式、使用期限和保障条件，再比较结算价并打开商铺来源确认。</p>'
    + '<p><a href="/resources/methodology">查看报价与统计口径</a> · <a href="/resources">其他平台的地区价资料</a></p></section>';
}

export function registerResourcePages(adapter: FastifyAdapter, origin: string,
  getReference: () => Promise<ReferenceCatalog>, catalogPath?: string, reports = false): () => Promise<string[]> {
  const site = { origin, catalogPath };
  const server = adapter.getInstance();
  const cache = new Cache({ stores: [createMemoryStore(60_000, 1)], ttl: 60_000, maxBytes: 2 * 1024 * 1024 });
  const readReference = () => cache.wrap('reference', getReference);
  const articles = guides.map(page => {
    const sections = page.sections.map(([title, text]) =>
      `<section class="resource-panel"><h2>${html(title)}</h2><p>${html(text)}</p></section>`).join('');
    const faq = page.faq?.length ? '<section class="resource-panel" id="faq"><h2>报价与购买常见问题</h2><dl class="resource-definitions">'
      + page.faq.map(item => `<div><dt>${html(item.question)}</dt><dd>${html(item.answer)}</dd></div>`).join('')
      + '</dl><p><a href="/guide">查看选购说明</a> · <a href="/resources/checkout-price">核对结算价</a></p></section>' : '';
    return [page, sections + faq] as const;
  });
  for (const [page, content] of [[indexPage, indexContent(reports)], [methodPage, methodContent()], ...articles] as const) {
    server.get(page.path, async (_request, reply) => reply.type('text/html; charset=utf-8')
      .header('Cache-Control', 'public, max-age=300').send(renderDocument(site, page, content)));
  }
  for (const platform of platforms) {
    const page = { path: platform.path, title: platform.name + ' 官方订阅地区价比较',
      description: '比较 ' + platform.name + ' 已采集订阅方案的官方地区价、原币金额和人民币换算，按周期与席位区分，保留来源、采集时间及过期状态。' };
    server.get(page.path, async (request, reply) => {
      reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache');
      try {
        const catalog = await readReference();
        const plans = subscriptionPlans(catalog, platform.appId);
        if (plans.length) return reply.send(renderDocument(site, page, priceContent(catalog, plans)));
      } catch { request.log.warn('resource official prices unavailable'); }
      return reply.code(503).header('Retry-After', '60').header('X-Robots-Tag', 'noindex, follow')
        .send(renderDocument(site, page, '<section class="resource-panel"><h2>官方价格暂时不可用</h2>'
          + '<p>当前没有可展示的已发布价格，请稍后重试。你仍可进入比价首页查看第三方商铺报价。</p></section>', true));
    });
  }
  for (const path of [...RESOURCE_STATIC_PATHS, ...platforms.map(platform => platform.path)]) {
    server.get(path + '/', async (_request, reply) => reply.code(308).redirect(path));
  }
  server.get('/resources/*', async (_request, reply) => reply.code(404).type('text/html; charset=utf-8')
    .header('X-Robots-Tag', 'noindex, follow')
    .send(renderDocument(site, { ...indexPage, title: '资料页不存在' },
      '<section class="resource-panel"><p>这个资料地址不存在。请查看<a href="/resources">价格与选购资料</a>，或返回比价首页。</p></section>', true)));
  return async () => {
    const catalog = await readReference();
    return [...RESOURCE_STATIC_PATHS, ...platforms.filter(platform => subscriptionPlans(catalog, platform.appId).length)
      .map(platform => platform.path)];
  };
}
