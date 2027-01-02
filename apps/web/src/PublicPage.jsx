import OfferTagDetails, { OfferFacts, offerConditions } from './OfferTagDetails.jsx';
import ModalDialog from './components/ModalDialog.jsx';
import { GuideTopicsContext, PurchaseGuideLink } from './PurchaseGuide.jsx';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Virtuoso } from 'react-virtuoso';
import Brand, { logoUrl } from './Brand.jsx';
import alipayIcon from './assets/platform-icons/alipay.svg';
import wechatIcon from './assets/platform-icons/wechat.svg';
import tetherIcon from './assets/platform-icons/tether.svg';
import CommunityDialog from './CommunityDialog.jsx';
import { CommunityLinks, DisclaimerDialog, ShopSubmissionDialog } from './CatalogActions.jsx';
import { usePageAnalytics } from './usePageAnalytics.js';
import { trackUsage } from './analytics.js';
import { exposure, linkActions, quoteContext, recordBehavior } from './behavior.js';
import { keepPreviousData, QueryClient, QueryClientProvider, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { CATALOG_PLATFORMS, groupCatalogPlatforms, normalizeCatalogPlatform } from '@price-comparison/catalog/platform-groups';
import { supportedClients, MAX_DURATION_DAYS, minimumDaysDimension, normalizeCatalogFilter, parseCatalogSearch, parseOfferSearch, tagValueKey } from '@price-comparison/catalog/purchase-attributes';
import { PURCHASE_GUIDE_FIELDS } from '@price-comparison/catalog/purchase-guide-content';
import { FilterRow, SearchFilterRow } from './components/PurchaseFilterRow.jsx';
import { standardProductDisplayName } from '@price-comparison/catalog/catalog-display';
import { MEMBERSHIP_GROUPS, TEAM_MEMBERSHIP_KINDS, TEAM_MEMBERSHIP_IDENTITIES, isTeamMembership, isTeamMembershipSearch, membershipKindLabel, membershipSearchKinds, membershipSearchPattern, membershipGroupKinds, membershipFilterKinds, normalizeMembershipSelection, membershipSelections, isNewcomerMembership, isGoogleMail, mergedFeature } from '@price-comparison/catalog/membership-policy';
import { REFERENCE_WEBSITES } from '@price-comparison/catalog/official-reference';
import { updatePageMetadata } from './page-metadata.js';
import { PRODUCT_PAGE_SIZE, productPagePath, publicPageNumber } from '../../api/src/seo/page-metadata.ts';
import { formatMoney } from './money.js';
import { readCatalog, formatPeriod, catalogOfficialPrice, formatOfficialDiscount, referenceTitle } from './official-reference.js';
import PriceHistory from './PriceHistory.jsx';
import PlatformIcon from './PlatformIcon.jsx';
import { displayPurchaseTagText, displayPurchaseTagValue } from './purchase-tag-values.js';

const OFFER_PAGE_SIZE = 4;
const QUERY_DEBOUNCE_MS = 240;
async function fetchCatalog(url, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw Object.assign(new Error('catalog failed'), { status: response.status });
  return response.json();
}
const EMPTY_LIST = [];
const NOOP = () => {};
const CATALOG_OVERSCAN = { top: 300, bottom: 500 };
const catalogItemKey = (_index, item) => item.key || item.id;
const BROWSING_MODE_KEY = 'catalog-browsing-mode';
const membershipWords = new RegExp(membershipSearchPattern(), 'giu');
const membershipNegation = new RegExp(`(?:不(?:要|需要|想要?|接受|支持|提供|适合|能|是)?|没有|未明确|未说明|无需|禁止|非(?!轮转)|是否|可能|或许|不确定)\\s*(?:是|为)?\\s*(?:${membershipWords.source})|(?:${membershipWords.source})\\s*(?:状态)?\\s*(?:不(?:要|支持|提供|可用|确定|保证)|未说明|未知)`, 'iu');
const membershipFilterLabel = (kind, identity) => kind === 'rental' ? '租号（共享）' : membershipKindLabel(kind, identity);

function MembershipHint({ kind }) {
  if (!isNewcomerMembership(kind)) return null;
  return <>
    <span className="membership-note">商家保订阅</span>
    <span aria-hidden="true"> · </span>
  </>;
}

function membershipSearch(query, enabled, identity, allowTeam = isTeamMembership(identity)) {
  const kinds = new Set();
  const text = enabled && !membershipNegation.test(query) ? query.replace(membershipWords, word => {
    const matched = membershipSearchKinds(word);
    if (matched.some(kind => TEAM_MEMBERSHIP_KINDS.includes(kind)) ? !allowTeam : isTeamMembership(identity)) return word;
    for (const kind of matched) kinds.add(kind);
    return ' ';
  }).replace(/\s+/gu, ' ').trim() : query;
  return { text, kinds: MEMBERSHIP_GROUPS.filter(kind => kinds.has(kind)) };
}

function matchingProducts(products, query, platform) {
  const words = parseOfferSearch(membershipSearch(query, true, undefined, true).text).text.toLowerCase().split(/\s+/u).filter(Boolean);
  return products.filter(item => (platform === '全部' || normalizeCatalogPlatform(item.platform || '') === platform)
    && words.every(word => formatStandardName(item.name).toLowerCase().includes(word)));
}

function MembershipFilter({ value, onChange, identity }) {
  return <FilterRow label="AI会员类型" unlimited={!value.length} onClear={() => onChange([])}><div className="filter-options">
    {membershipGroupKinds(identity).filter(kind => kind !== 'unclassified').map(kind => {
      const selection = membershipFilterKinds(kind, identity);
      const checked = selection.every(candidate => value.includes(candidate));
      return <label key={kind} className={checked ? 'is-selected' : ''}>
        <input type="checkbox" aria-label={membershipFilterLabel(kind, identity)} checked={checked}
          onChange={() => onChange(MEMBERSHIP_GROUPS.filter(candidate =>
            selection.includes(candidate) ? !checked : value.includes(candidate)))} />
        <span>{membershipFilterLabel(kind, identity)}</span>
      </label>;
    })}
  </div></FilterRow>;
}

function membershipName(item, kind = '') {
  const name = formatStandardName(item.name);
  const label = MEMBERSHIP_GROUPS.includes(kind) ? membershipKindLabel(kind, item.identity) : '';
  return label ? `${name} · ${label}` : name;
}

function readBrowsingMode() {
  try {
    const mode = localStorage.getItem(BROWSING_MODE_KEY);
    return ['newcomer', 'browse'].includes(mode) ? mode : null;
  } catch { return null; }
}

function CatalogCoverage({ data }) {
  if (!data || ![data.shopCount, data.productCount].every(count => Number.isSafeInteger(count) && count >= 0)) return null;
  const shops = data.shopCount.toLocaleString('zh-CN');
  const products = data.productCount >= 10000 ? `${Math.floor(data.productCount / 1000) / 10}万` : data.productCount.toLocaleString('zh-CN');
  return <p className="catalog-coverage"><span>收录</span><span><strong>{shops}</strong> 家商铺</span><span aria-hidden="true">·</span><span><strong>{products}</strong>条报价</span></p>;
}

function equalTags(left, right) { return left.size === right.size && [...left].every(tag => right.has(tag)); }

function catalogParams(search, platform, selectedTags, standardProductId = '', newcomer = false, membershipKinds = []) {
  const params = new URLSearchParams({ q: search, platform: platform === '全部' ? '' : platform });
  for (const tag of [...selectedTags].sort()) params.append('tag', tag);
  if (standardProductId) params.set('standardProductId', standardProductId);
  if (newcomer || membershipKinds.length) params.set('newcomer', String(newcomer && !membershipKinds.length));
  for (const kind of membershipKinds) params.append('membershipKind', kind);
  return params;
}

const preferenceKeys = ['platform', 'sort', 'tag', 'membershipKind', 'standardProductId'];

function catalogPreferences(params) {
  return new URLSearchParams([...params].filter(([key]) => preferenceKeys.includes(key)));
}

function initialCatalogParams(catalogPage) {
  const params = new URLSearchParams(window.location.search);
  if (!catalogPage?.preferencesKey || params.size || window.history.state?.catalogNewcomer !== undefined) return params;
  try { return catalogPreferences(new URLSearchParams(localStorage.getItem(catalogPage.preferencesKey) || '')); }
  catch { return params; }
}

function readCatalogLocation(params, catalogPage) {
  const mode = catalogPage ? 'browse' : readBrowsingMode();
  const explicitMode = ['true', 'false'].includes(params.get('newcomer'));
  let invalidFilters = params.has('warrantyDaysMin');
  const tags = params.getAll('tag').slice(0, 50).flatMap(value => {
    try {
      const tag = JSON.parse(value);
      const normalized = normalizeCatalogFilter(tag);
      if (!normalized.length) invalidFilters = true;
      return normalized.map(tagKey);
    } catch { invalidFilters = true; return []; }
  });
  return { query: (params.get('q') || '').slice(0, 500), platform: normalizeCatalogPlatform(params.get('platform') || '') || '全部',
    sort: ['price', 'updated', 'sales'].includes(params.get('sort')) ? params.get('sort') : 'default',
    tags: new Set(tags), invalidFilters, product: params.get('standardProductId') || '', cursor: params.get('cursor') || '',
    membershipKinds: MEMBERSHIP_GROUPS.filter(kind => params.getAll('membershipKind').includes(kind)),
    newcomer: catalogPage ? false : explicitMode ? params.get('newcomer') === 'true'
      : params.has('cursor') ? false
        : typeof window.history.state?.catalogNewcomer === 'boolean' ? window.history.state.catalogNewcomer : mode === 'newcomer' };
}

function trackProduct(name, item, kind, detail) {
  const feature = kind && kind !== 'unclassified' ? kind : undefined;
  trackUsage(name, item.id ? { standardProductId: item.id, feature } : undefined, detail);
}

function navigateProduct(event, href, item, kind) {
  trackProduct('product_detail', item, kind, { entry: 'catalog', control: 'more_quotes', standardProductId: item.id, feature: kind || undefined });
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const catalogScroll = window.scrollY;
  const catalogUrl = window.location.pathname + window.location.search;
  window.history.replaceState({ ...window.history.state, catalogScroll }, '', catalogUrl);
  window.history.pushState({ catalogUrl, catalogScroll }, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.scrollTo(0, 0);
}

function returnToCatalog(event) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (window.history.state?.catalogUrl) window.history.back();
  else { window.history.pushState({}, '', '/'); window.dispatchEvent(new PopStateEvent('popstate')); window.scrollTo(0, 0); }
}

function currentInventory(offer) {
  return !offer.stale && offer.inStock !== false;
}

function availableOffer(offer) {
  return ['verified', 'expired', 'estimated'].includes(offer?.priceStatus) && !offer.stale && offer.inStock !== false && offer.price != null && Number.isFinite(Number(offer.price)) && Number(offer.price) >= 0;
}

function verifiedBulk(offer) {
  return offer?.priceStatus === 'verified' && offer.settlementQuantity > 1 && availableOffer(offer);
}

function observeToolbarHeight(panel, scope, property) {
  if (!panel) return;
  const container = panel.closest(scope);
  const measure = () => container.style.setProperty(property, `${Math.ceil(panel.getBoundingClientRect().height)}px`);
  measure();
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(measure);
  observer.observe(panel, { box: 'border-box' });
  return () => observer.disconnect();
}

function alignPinnedRow(target, toolbar, list, index) {
  const heading = target.closest('header');
  const headingTop = heading.getBoundingClientRect().top;
  const toolbarBottom = toolbar.getBoundingClientRect().bottom;
  if (Math.abs(headingTop - toolbarBottom) < 1 && headingTop > heading.parentElement.getBoundingClientRect().top) {
    list.scrollToIndex({ index, align: 'start', offset: -toolbarBottom });
  }
}

function positionOfferHint(tooltip) {
  const payment = tooltip.previousElementSibling.classList.contains('quote-payment');
  const toolbar = tooltip.closest('.product-page-heading') ? null : tooltip.closest('.product-page-details')?.querySelector('.detail-query-panel');
  const shopHeading = tooltip.closest('.quote-row')?.closest('.shop-group')?.querySelector('.shop-group-heading');
  function update() {
    const anchor = tooltip.offsetParent?.getBoundingClientRect();
    if (!anchor) return;
    const above = anchor.top - ((shopHeading ?? toolbar)?.getBoundingClientRect().bottom ?? 0);
    const below = window.innerHeight - anchor.bottom;
    const needed = tooltip.offsetHeight + 8;
    tooltip.toggleAttribute('data-below', (payment && below >= needed) || (above < needed && below > above));
  }
  update();
  window.addEventListener('scroll', update, { passive: true });
  window.addEventListener('resize', update);
  return () => {
    window.removeEventListener('scroll', update);
    window.removeEventListener('resize', update);
  };
}

function OfferHint({ children, note, className }) {
  const [open, setOpen] = useState(false);
  const dismissOnTap = useRef(false);
  const id = React.useId();
  return <span className="offer-hint" onPointerLeave={event => { if (event.pointerType !== 'touch') setOpen(false); }}>
    <button type="button" className={className} aria-expanded={open} aria-describedby={open ? id : undefined}
      onPointerEnter={event => { if (event.pointerType !== 'touch') setOpen(true); }}
      onPointerDown={event => { dismissOnTap.current = event.pointerType === 'touch' && open; }}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
      onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        setOpen(!dismissOnTap.current);
        dismissOnTap.current = false;
      }}
      onKeyDown={event => { if (open && event.key === 'Escape') { event.stopPropagation(); setOpen(false); } }}>{children}</button>
    {open && <span role="tooltip" id={id} ref={positionOfferHint}>{note}</span>}
  </span>;
}

const ESTIMATE_NOTE = '按标价估算，以商家为准';

const paymentIcons = [
  [/^(?:支付宝(?:支付)?|alipay\b)/iu, '支付宝', alipayIcon],
  [/^(?:微信(?:支付)?|wechat(?:\s*pay)?\b)/iu, '微信支付', wechatIcon],
  [/^(?:USDT(?![a-z0-9])(?:支付)?|U支付|U$)/iu, 'USDT', tetherIcon],
];

function QuotePayment({ offer }) {
  const method = offer.paymentMethod?.trim();
  if (!method || method === '公开支付渠道' || method === '支付价（预估：售价）') return null;
  const channel = method.match(/^支付价（预估：网页渠道 (.+)）$/u)?.[1] ?? method;
  const icon = paymentIcons.find(([pattern]) => pattern.test(channel));
  const percent = channel.normalize('NFKC').match(/\d+(?:\.\d+)?\s*%/gu)?.at(-1);
  let fee = percent ? parseFloat(percent) : /[免无]手续费/u.test(channel) ? 0 : null;
  let zeroDetail = '免手续费';
  if (fee === null) {
    const listed = Number(offer.listedPrice);
    const paid = Number(offer.price);
    if (offer.priceStatus === 'verified' && (offer.settlementQuantity ?? 1) === 1 && !(offer.merchantMinimum > 1) && listed > 0 && paid >= listed) {
      fee = Number(((paid - listed) * 100 / listed).toFixed(2));
      if (fee === 0) zeroDetail = paid === listed ? '结算价与标价一致' : '价差不足 0.01%';
    }
  }
  const name = channel.match(/^USDT(?:-\w+|[（(]\w+[）)])/iu)?.[0] ?? icon?.[1] ?? (percent ? '' : channel);
  const rate = fee === null ? '—' : fee === 0 ? '' : `${percent ? '' : '≈'}${fee}%`;
  const feeLabel = /预估：(?:售价加|含)/u.test(channel) ? '预估手续费' : '手续费';
  const detail = fee === null ? '手续费未知' : fee === 0 ? zeroDetail : `${feeLabel}${percent ? '' : '约'} ${fee}%`;
  const note = name ? `${name} · ${detail}` : detail;
  return <OfferHint className="quote-payment" note={note}>
    {icon ? <img src={icon[2]} width="18" height="18" alt={icon[1]} />
      : <svg role="img" aria-label="费用明细" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
        <path d="M4 2h12v16l-3-2-3 2-3-2-3 2zM7 7h6M7 11h6" />
      </svg>}
    {rate && <span>{rate}</span>}
  </OfferHint>;
}

function OfferPrice({ offer, className = '', detailed = false, showListedCurrency = detailed }) {
  const available = availableOffer(offer);
  const amount = available ? formatMoney(offer.price, offer.currency) : '—';
  const listed = Number(offer?.listedPrice);
  const listedAmount = offer?.listedPrice != null && String(offer.listedPrice).trim() && Number.isFinite(listed) && listed >= 0
    ? formatMoney(listed, offer.currency) : '—';
  const estimated = offer?.priceStatus === 'estimated';
  const expired = offer?.priceStatus === 'expired';
  const showListed = listedAmount !== '—' && amount !== listedAmount;
  const measuredBulk = verifiedBulk(offer);
  const listedPrice = showListed && <span className="offer-listed-price">{!detailed && <span className="offer-price-separator" aria-hidden="true"> / </span>}标价 {showListedCurrency || !available ? listedAmount : formatMoney(listed, '')}{measuredBulk && '/件'}</span>;
  const minimum = measuredBulk && (offer.merchantMinimum ?? offer.settlementQuantity);
  const total = measuredBulk && offer.settlementTotalAmount != null ? formatMoney(offer.settlementTotalAmount, offer.currency) : null;
  const hint = available ? [offer.paymentMethod,
    offer.priceVerifiedAt ? `核价于 ${new Date(offer.priceVerifiedAt).toLocaleString('zh-CN')}` : null].filter(Boolean).join(' · ') : undefined;
  const label = expired ? '上次实测' : estimated ? '预估价' : measuredBulk ? '结算单价' : '结算价';
  return <span className={`offer-price ${className}${available ? '' : ' price-unavailable'}`} title={detailed ? undefined : hint}>
    <span aria-label={available ? `${label} ${amount}${hint ? `，${hint}` : ''}` : '暂无报价'}>{amount}</span>
    {measuredBulk && <span className="offer-price-suffix">/件</span>}
    {detailed && measuredBulk && <small className="bulk-note">{minimum} 件起购{total && <>
      {' · '}{minimum !== offer.settlementQuantity && `${offer.settlementQuantity} 件`}合计 <strong>{total}</strong>
    </>}</small>}
    {!detailed && total && <span className="offer-listed-price">{offer.settlementQuantity}件合计 {total}</span>}
    {available && estimated && (detailed
      ? <OfferHint className="price-estimate" note={ESTIMATE_NOTE}>预估</OfferHint>
      : <span className="offer-price-suffix price-estimate">预估</span>)}
    {!detailed && expired && <small>价格已过期{offer.priceVerifiedAt && ` · ${new Date(offer.priceVerifiedAt).toLocaleDateString('zh-CN')}`}</small>}
    {detailed && available ? <small className="quote-meta"><QuotePayment offer={offer} />{listedPrice}</small> : listedPrice}
  </span>;
}

function useCatalogRefresh(_data, refresh, enabled = true) {
  const [revision, tick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const recheck = () => { tick(value => value + 1); refresh(); };
    const visible = () => { if (document.visibilityState === 'visible') recheck(); };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [refresh, enabled]);
  return revision;
}

function useDebounced(value) {
  const [settled, setSettled] = useState(value);
  useEffect(() => { const timer = setTimeout(() => setSettled(value), QUERY_DEBOUNCE_MS); return () => clearTimeout(timer); }, [value]);
  return settled;
}

function FilterCount({ params, enabled, detail = false, current }) {
  const request = useDebounced(params);
  const preview = useQuery({ queryKey: ['filter-count', request], enabled: enabled && !current,
    queryFn: ({ signal }) => fetchCatalog('/api/catalog?' + request + '&limit=1', signal) });
  useCatalogRefresh(preview.data, preview.refetch, enabled && !current);
  const result = current || preview.data;
  return <span className="filter-count" role="status">{!current && (params !== request || preview.isFetching) ? '统计中…' : !current && preview.isError ? '数量暂不可用'
    : result ? detail ? `${result.offerTotal ?? 0} 条报价` : `${result.total ?? 0} 款 · ${result.offerTotal ?? 0} 条报价` : ''}</span>;
}

const TAG_LABELS = Object.fromEntries(Object.entries(PURCHASE_GUIDE_FIELDS).map(([name, field]) => [name, field.label]));
const regionNames = new Intl.DisplayNames(['zh-CN'], { type: 'region' });

const PLATFORM_LABELS = {
  anthropic: 'Anthropic', apple: 'Apple', email: '邮箱', google: 'Google',
  microsoft: 'Microsoft', openai: 'OpenAI', payment: '支付', platform: '平台', xai: 'xAI',
  ...Object.fromEntries(CATALOG_PLATFORMS.map(group => [group.id, group.label])), other: '其它',
};

const TAG_GROUPS = Object.entries(PURCHASE_GUIDE_FIELDS).filter(([name, field]) => name !== 'supported_client' && field.rule.filterable !== false).map(([name, field]) => ({
  id: name, label: name === 'access_channel' ? '使用入口/支持工具' : field.label,
  names: name === 'access_channel' ? ['access_channel', 'supported_client'] : [name],
}));

function tagKey(tag) { return `{"name":${JSON.stringify(tag.name)},"value":${tagValueKey(tag.value)}}`; }

function displayTagName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '规格';
  if (TAG_LABELS[raw]) return TAG_LABELS[raw];
  if (raw.includes(':')) return raw.split(':').at(-1) || raw;
  return raw.replace(/[_-]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function displayPlatform(value) {
  const raw = String(value || '').trim();
  return PLATFORM_LABELS[raw.toLowerCase()] || raw || '未分类';
}
function displayTag(tag) {
  return `${displayTagName(tag.name)}：${displayPurchaseValue(tag)}`;
}

function displayPurchaseValue(tag) {
  return displayPurchaseTagValue(tag);
}


function searchIntentTags(query) {
  return parseCatalogSearch(query).tags;
}

function removeSearchIntent(query, tag) {
  const expressions = {
    supported_client: supportedClients.find(client => client.value === tag.value)?.support,
    sms_verification: { verified: /已接码|已接马|verified[ \t]+sms|sms[ \t]+verified/iu, unverified: /未接码|未接马|unverified[ \t]+sms|sms[ \t]+unverified/iu },
    subscription_override: /不可覆盖(?:现有)?订阅|不覆盖(?:现有)?订阅/iu,
    duration: /[0-9]+(?:[.][0-9]+)?\s*(?:分钟|小时|个月|月|年|天|日|周|minutes?|hours?|days?|weeks?|months?|years?)/giu,
  };
  const expression = expressions[tag.name];
  if (!expression) return query;
  const pattern = expression instanceof RegExp ? expression : expression[tag.value] || expression;
  return query.replace(pattern, match => tag.name !== 'duration' || parseCatalogSearch(match).tags.some(candidate => tagValueKey(candidate.value) === tagValueKey(tag.value)) ? ' ' : match).replace(/[ \t]{2,}/gu, ' ').trim();
}

function formatRelativeTime(value) {
  if (!value) return '更新时间未知';
  const raw = String(value);
  const date = new Date(raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`);
  if (Number.isNaN(date.getTime())) return '更新时间未知';
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return '刚刚更新';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前更新`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前更新`;
  if (seconds < 86400 * 30) return `${Math.floor(seconds / 86400)} 天前更新`;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} 更新`;
}

function formatStandardName(value) {
  return standardProductDisplayName(String(value || ''));
}

function uniqueTags(items) {
  const unique = new Map();
  for (const tag of items.flatMap(item => item || [])) {
    for (const normalized of normalizeCatalogFilter(tag)) {
      const key = tagKey(normalized);
      const previous = unique.get(key);
      unique.set(key, { ...tag, ...normalized, priority: Math.max(Number(previous?.priority ?? 0), Number(tag.priority ?? 0)) });
    }
  }
  return [...unique.values()];
}

function groupTags(tags) {
  const groups = TAG_GROUPS.map((group) => ({ ...group, tags: [] }));
  for (const tag of tags) {
    const group = groups.find(candidate => candidate.names.includes(minimumDaysDimension(tag.name) || tag.name));
    group?.tags.push(tag);
  }
  return groups.filter((group) => group.tags.length);
}

function useDesktopFilters() {
  const query = '(min-width: 761px)';
  const [desktop, setDesktop] = useState(() => window.matchMedia?.(query).matches ?? true);
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return undefined;
    const update = event => setDesktop(event.matches);
    setDesktop(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return desktop;
}

function PurchaseFacet({ group, draftTags, onChange }) {
  const selected = group.tags.filter(tag => draftTags.has(tagKey(tag)));
  const clear = () => { const next = new Set(draftTags); selected.forEach(tag => next.delete(tagKey(tag))); return next; };
  const toggle = key => { const next = new Set(draftTags); if (!next.delete(key)) next.add(key); onChange(next); };
  const props = { label: group.label, unlimited: !selected.length, onClear: () => onChange(clear()) };
  if (minimumDaysDimension(`${group.id}_min_days`)) {
    const minimum = selected.find(tag => minimumDaysDimension(tag.name));
    return <FilterRow {...props}><label className="filter-days">至少<input type="number" aria-label={`${group.label}至少天数`} min="1" max={MAX_DURATION_DAYS} step="1" placeholder="天数" value={minimum?.value ?? ''} onChange={event => {
      const next = clear();
      if (event.target.value) {
        const constraint = { name: `${group.id}_min_days`, value: event.target.valueAsNumber };
        if (!normalizeCatalogFilter(constraint).length) { event.target.reportValidity(); return; }
        next.add(tagKey(constraint));
      }
      onChange(next);
    }} />天</label>{selected.filter(tag => !minimumDaysDimension(tag.name)).map(tag => <button type="button" key={tagKey(tag)} className="filter-picked" onClick={() => toggle(tagKey(tag))}>{displayPurchaseValue(tag)} ×</button>)}</FilterRow>;
  }
  if (group.id === 'region' || group.id === 'access_channel' || group.tags.length > 6) {
    const options = group.tags.map(tag => ({ key: tagKey(tag), label: displayPurchaseValue(tag), keywords: `${tag.value} ${tag.name === 'region' && /^[a-z]{2}$/u.test(tag.value) ? regionNames.of(tag.value.toUpperCase()) : ''}` }));
    return <SearchFilterRow {...props} options={options} selected={options.filter(option => draftTags.has(option.key))} onChoose={toggle} onRemove={toggle} />;
  }
  return <FilterRow {...props}><div className="filter-options">{group.tags.map(tag => {
    const key = tagKey(tag);
    return <label key={key} className={draftTags.has(key) ? 'is-selected' : ''}><input type="checkbox" aria-label={displayTag(tag)} checked={draftTags.has(key)} onChange={() => toggle(key)} /><span>{displayPurchaseValue(tag)}</span></label>;
  })}</div></FilterRow>;
}

function FilterPanel({ open, inline, covered, tags, loading, error, onRetry, draftTags, draftProduct = '', onChangeTags, onClear, onApply, onClose, preview, children, extraCount = 0, id = 'catalog-purchase-filters' }) {
  const dialogRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const previousFocus = document.activeElement;
    const panel = dialogRef.current;
    const toolbar = panel?.parentElement?.previousElementSibling;
    if (inline && toolbar?.matches('.catalog-sticky-header')) {
      // Native focus scrolling can put a long panel underneath the sticky toolbar.
      panel.focus({ preventScroll: true });
      const overlap = toolbar.getBoundingClientRect().bottom - panel.getBoundingClientRect().top;
      if (overlap > 0) window.scrollBy(0, -overlap);
    } else panel?.focus();
    return () => previousFocus?.focus();
  }, [open]);
  useEffect(() => {
    if (!open || inline || covered) return;
    if (!dialogRef.current?.contains(document.activeElement)) dialogRef.current?.focus();
  }, [open, inline, covered]);
  useEffect(() => {
    if (!open || inline) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; };
  }, [open, inline]);
  if (!open) return null;
  const readableTags = uniqueTags([tags, [...draftTags].map(tag => JSON.parse(tag))]);
  const groups = groupTags(readableTags);
  const draftCount = draftTags.size + Number(Boolean(draftProduct)) + extraCount;
  return (
    <div className={inline ? 'filter-panel-container' : 'filter-drawer-layer'} hidden={!inline && covered} aria-hidden={covered || undefined} inert={covered || undefined} onMouseDown={(event) => { if (!inline && event.target === event.currentTarget) onClose(); }}>
      <section ref={dialogRef} id={id} className={`filter-drawer ${inline ? 'filter-panel--inline' : ''}`} role={inline ? 'region' : 'dialog'} tabIndex={-1} aria-modal={inline || covered ? undefined : true} aria-label="筛选报价" onKeyDown={inline || covered ? undefined : trapDialogFocus}>
        <div className="filter-drawer-body">
          {children}
          {loading ? <p role="status">正在加载筛选条件…</p> : error ? <div role="alert"><p>{error}</p><button type="button" className="text-button" onClick={onRetry}>重试筛选</button></div> : groups.length ? groups.map(group => <PurchaseFacet key={group.id} group={group} draftTags={draftTags} onChange={onChangeTags} />) : <p className="filter-empty">暂无明确的可选条件，可尝试搜索商品名称</p>}
        </div>
        <footer className="filter-drawer-footer"><button type="button" className="text-button" onClick={onClear}>清除全部</button>{preview}<div className="filter-drawer-actions">{inline ? null : <button type="button" className="text-button" aria-label="取消筛选" onClick={onClose}>取消</button>}<button type="button" className="primary-button" onClick={onApply}>应用筛选{draftCount ? `（${draftCount}）` : ''}</button></div></footer>
      </section>
    </div>
  );
}

function CatalogSkeleton() {
  return <div className="catalog-skeleton" aria-label="正在加载商品" role="status">{[1, 2].map((item) => <div className="skeleton-card" key={item}><span /><span /><span /><span /></div>)}</div>;
}

function trapDialogFocus(event) {
  if (event.key !== 'Tab') return;
  const candidates = [...event.currentTarget.querySelectorAll(':is(button, input, a[href], select):not(:disabled)')];
  const checkedGroups = new Set(candidates.filter(element => element.type === 'radio' && element.checked).map(element => element.name));
  const focusable = candidates.filter(element => element.type !== 'radio' || !element.name || element.checked || !checkedGroups.has(element.name));
  const first = focusable[0];
  const last = focusable.at(-1);
  if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) { event.preventDefault(); last?.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
}

const COMPARISON_FACTS = [...TAG_GROUPS.map(group => [group.id, group.label]), ['merchant_minimum', '商家起购量'], ['settlement_quantity', '结算数量']];
function offerFact(offer, name) {
  const facts = offerConditions(offer, displayPurchaseValue).filter(tag => tag.name === name || name === 'access_channel' && tag.name === 'supported_client');
  return [...new Set(facts.map(fact => fact.value))].sort().join(' · ');
}

function offerIdentity(offer, index) {
  return String(offer.productId || offer.productUrl || `${offer.shopId || offer.shop || 'offer'}-${offer.name || index}`);
}

const SHOP_RISK_NOTE = '风险相对更高';
function ShopScore({ offer, compact = false }) {
  const [open, setOpen] = useState(false);
  const details = offer.shopScoreDetails;
  const score = offer.shopScore;
  if ((typeof score !== 'string' && typeof score !== 'number') || String(score).trim() === '') return null;
  const value = Number(score);
  const display = compact ? Math.round(value) : Number(value.toFixed(2));
  return Number.isFinite(value) && value >= 0 && value <= 100
    ? <><span className="shop-score" role="button" tabIndex={0} aria-haspopup="dialog" aria-expanded={open}
      aria-label={`商铺评分 ${display}`}
      onClick={event => { event.stopPropagation(); event.currentTarget.focus(); setOpen(true); }}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault(); event.stopPropagation(); setOpen(true);
        }
      }}>评分 {display}</span>
      {open && createPortal(<div onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
        <ModalDialog open className="shop-score-dialog" aria-label="商铺评分说明" onClose={() => setOpen(false)}>
          <header className="dialog-header"><h2>商铺评分说明</h2><button type="button" aria-label="关闭评分说明" onClick={() => setOpen(false)}>×</button></header>
          <p className="shop-score-summary">{offer.shop || '商铺'} · <strong>{Number(value.toFixed(2))} / 100</strong></p>
          {details ? <table className="shop-score-breakdown">
            <thead><tr><th scope="col">计分项</th><th scope="col">依据</th><th scope="col">得分贡献</th></tr></thead>
            <tbody>
              <tr><th scope="row">押金</th><td>{details.deposit?.amountMinor != null
                ? `${Number((details.deposit.amountMinor / 100).toFixed(2)).toLocaleString('zh-CN')} ${details.deposit.currency === 'CNY' ? '元' : details.deposit.currency || ''}` : '未取得'}</td><td>{details.deposit ? `${Number(details.deposit.contribution)} 分` : '—'}</td></tr>
              <tr><th scope="row">全店销量</th><td>{details.volume
                ? `${details.volume.count.toLocaleString('zh-CN')}${details.volume.unit === 'people' ? ' 人' : '（公示计数）'}` : '未取得'}</td><td>{details.volume ? `${Number(details.volume.contribution)} 分` : '—'}</td></tr>
              <tr><th scope="row">商品销量</th><td>{details.productSales
                ? `已取得 ${details.productSales.observed} / ${details.productSales.total} 件商品` : '未取得'}</td><td>{details.productSales ? `${Number(details.productSales.contribution)} 分` : '—'}</td></tr>
              <tr><th scope="row">信息披露</th><td>{details.text ? `已审核 ${details.text.reviewed} / ${details.text.total} 件商品` : '未取得'}</td><td>{details.text ? `${Number(details.text.disclosureContribution)} 分` : '—'}</td></tr>
              <tr><th scope="row">描述一致性</th><td>{details.text ? `已审核 ${details.text.reviewed} / ${details.text.total} 件商品` : '未取得'}</td><td>{details.text ? `${Number(details.text.consistencyContribution)} 分` : '—'}</td></tr>
              {details.reports && <tr><th scope="row">核实举报</th><td>{details.reports.count} 件商品{details.reports.deception > 0 && `，其中 ${details.reports.deception} 件涉及欺骗或误导`}</td><td>−{details.reports.points} 分</td></tr>}
            </tbody>
          </table> : <p>暂无评分明细</p>}
          {details?.reports && <p className="shop-score-note">仅计入经管理员核实且未撤销的扣分，商铺总分最低为 0 分。</p>}
          {details?.volume || details?.productSales?.observed > 0 ? <p className="shop-score-note">销售数据未经真实性核验。</p> : null}
        </ModalDialog>
      </div>, document.body)}</> : null;
}
function ShopBadge({ offer }) {
  const [expanded, setExpanded] = useState(false);
  if (!offer?.independentShop) return null;
  return <span className="offer-shop-badge" role="button" tabIndex={0} aria-expanded={expanded} title={SHOP_RISK_NOTE}
    onClick={event => { event.stopPropagation(); event.currentTarget.focus(); setExpanded(value => !value); }}
    onKeyDown={event => {
      if (event.key === 'Enter' || event.key === ' ') { event.stopPropagation(); event.preventDefault(); setExpanded(value => !value); }
      else if (event.key === 'Escape' && expanded) { event.stopPropagation(); event.preventDefault(); setExpanded(false); }
    }}>
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 2.5a1.15 1.15 0 0 1 2 0l5.3 9.2a1.15 1.15 0 0 1-1 1.8H2.7a1.15 1.15 0 0 1-1-1.8Z" /><path d="M8 6v3M8 11v.1" /></svg>
    {expanded ? SHOP_RISK_NOTE : '自建站'}
  </span>;
}

function offerTitle(offer, item) {
  return offer.displayName || offer.name || item.name;
}

function merchantTitle(name, standardName) {
  if (!standardName || !name.startsWith(standardName)) return name;
  const suffix = name.slice(standardName.length);
  if (!/^\s+\S/.test(suffix)) return name;
  return <><span className="quote-prefix">{standardName}</span>{suffix}</>;
}

export const QuotePlatformContext = React.createContext(null);
export const OfferExtrasContext = React.createContext({});

function QuoteShopName({ offer, compact = false }) {
  const platform = React.useContext(QuotePlatformContext)?.(offer);
  const size = compact ? 16 : 20;
  return <>
    {platform ? <img src={platform.logo} alt={platform.name} title={platform.name} width={size} height={size} />
      : !compact && <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true"><path d="M3 3h14l1 5a2.7 2.7 0 0 1-5.33 0 2.67 2.67 0 0 1-5.34 0A2.7 2.7 0 0 1 2 8zM4 11v6h12v-6M8 17v-4h4v4" /></svg>}
    {offer.shop || '未知商铺'}
  </>;
}

function QuoteShopIdentity({ offer }) {
  return <>
    <strong><QuoteShopName offer={offer} /></strong>
    <ShopScore offer={offer} compact />
    {offer.independentShop && <OfferHint className="offer-shop-badge" note="商家独立运营，风险相对更高。付款前请核对商家身份、售后条款和支付保障。">⚠ 自建站</OfferHint>}
  </>;
}

function OfferCard({ offer, item, rank, onOfferDetails, comparison, onCompare, minPrice, quantity = 1, showHistory = false, membershipKinds = EMPTY_LIST, newcomer = false, factLimit = 2, row = false, grouped = false, hideShop = false, shopToggle, sort }) {
  const { Summary } = React.useContext(OfferExtrasContext);
  const amount = quantity > 1 ? offer.settlementTotalAmount : offer.price;
  const best = minPrice != null && amount != null && offer.priceStatus === 'verified' && availableOffer(offer)
    && (offer.settlementQuantity ?? 1) === quantity && !(offer.merchantMinimum > quantity) && Number(amount) === Number(minPrice);
  const checked = comparison?.some(entry => offerIdentity(entry.offer) === offerIdentity(offer));
  const fullName = offerTitle(offer, item);
  const context = quoteContext(showHistory ? 'quotes' : 'catalog', item.id, offer, rank, minPrice, quantity, sort);
  const details = () => onOfferDetails(offer, item, context);
  const compare = onCompare && <label className="offer-check">
    <input type="checkbox" aria-label={`对比报价 ${fullName} ${offer.shop || ''}`} checked={Boolean(checked)} disabled={!checked && comparison.length >= 3} onChange={() => onCompare(offer, item, context)} />
    {row && <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={checked ? 'M3 10l5 5 9-10' : 'M3 6h14l-4-4M17 14H3l4 4'} />
    </svg>}对比
  </label>;
  const merchantLink = offer.productUrl && currentInventory(offer) ? <a href={offer.productUrl} target="_blank" rel="nofollow noreferrer" {...linkActions(() => trackProduct('outbound', item, offer.membershipKind, context))}>去商家</a> : null;
  const stock = Number.isSafeInteger(offer.stockQuantity) && offer.stockQuantity > 0 ? `库存 ${offer.stockQuantity}` : '有货';
  const sales = Number.isSafeInteger(offer.soldCount) && offer.soldCount > 0 ? <span className="offer-sales" title="商家公示商品总销量，仅供参考">已售 {offer.soldCount.toLocaleString('zh-CN')}</span> : null;
  const history = showHistory && offer.productId ? <PriceHistory standardProductId={item.id} productId={String(offer.productId)} currency={offer.currency} quantity={offer.priceStatus === 'verified' ? offer.settlementQuantity : undefined} membershipKinds={membershipKinds} newcomer={newcomer} /> : null;
  const shopIdentity = !hideShop && <QuoteShopIdentity offer={offer} />;
  if (row) return <article className="shop-offer quote-row" data-exposure={exposure(context)}>
    <OfferPrice offer={offer} detailed className={`quote-price ${best ? 'best' : ''}`} />
    <div className="quote-spec">
      {grouped && shopIdentity && <div className="quote-shop">{shopIdentity}</div>}
      <button type="button" className="offer-name" title={fullName} aria-label={`${fullName}，查看商品说明`} aria-haspopup="dialog" onClick={details}>{merchantTitle(fullName, item.name)}</button>
      {Summary && <Summary offer={offer} />}
      <OfferFacts heading={fullName} formatValue={displayPurchaseValue} tags={offer.tags} merchantMinimum={verifiedBulk(offer) ? undefined : offer.merchantMinimum} membershipKind={offer.membershipKind} limit={factLimit} onOpenDetails={details} />
    </div>
    <div className="quote-shop">
      {!grouped && shopIdentity}
      <div className="quote-stock"><span title="采集时库存，实际数量以商家页面为准">{stock}</span>{sales}<small>{formatRelativeTime(offer.capturedAt)}</small></div>
      {shopToggle}
    </div>
    {compare}{history}{merchantLink}
  </article>;
  const rankClass = `rank-${Math.min(rank, 4)}`;
  return (
    <div className="shop-offer" data-exposure={exposure(context)} key={offerIdentity(offer, rank)}>
      <div className="shop-tile">
        <span className="offer-meta">
          <span className="offer-shop-identity"><span className={`offer-rank ${rankClass}`} aria-label={`第 ${rank} 条报价`}>{rank}</span><span className="offer-shop"><QuoteShopName offer={offer} compact /></span><ShopScore offer={offer} /><ShopBadge offer={offer} /></span>
          <span className="offer-availability">
            <span className="offer-stock" data-available={currentInventory(offer)} title="采集时显示有货，实际库存以商家页面为准">{stock}</span>
            {sales}
          </span>
          <span className="offer-updated">{formatRelativeTime(offer.capturedAt)}</span>
        </span>
        <strong className="offer-name" title={fullName}>{fullName}</strong>
        {Summary && <Summary offer={offer} />}
        <OfferFacts formatValue={displayPurchaseValue} tags={offer.tags} merchantMinimum={offer.merchantMinimum} settlementQuantity={offer.settlementQuantity} priceStatus={offer.priceStatus} membershipKind={offer.membershipKind} limit={factLimit} onOpenDetails={details} />
        <span className="offer-footer">
          <OfferPrice offer={offer} showListedCurrency className={`tile-price ${best ? 'best' : ''}`} />
          <span className="offer-actions">{compare}<button type="button" className="offer-details-button" onClick={details}>商品说明</button>{merchantLink}</span>
        </span>
        {history}
      </div>
    </div>
  );
}

function OfferComparison({ entries, onRemove, onClose, onOfferDetails }) {
  useCatalogRefresh({ items: [{ offers: entries.map(entry => entry.offer) }] }, NOOP);
  entries = entries.filter(({ offer }) => currentInventory(offer));
  const { facts } = React.useContext(OfferExtrasContext);
  const extra = entries.map(({ offer }) => facts?.(offer) ?? {});
  const labels = new Set(extra.flatMap(Object.keys));
  const conditions = [...Array.from(labels, label => [null, label]), ...COMPARISON_FACTS].flatMap(([name, label]) => {
    const values = entries.map(({ offer }, index) => name ? offerFact(offer, name) : extra[index][label]);
    const known = new Set(values.filter(Boolean));
    const differs = known.size > 1 ? '有差异' : !name && values.some(value => !value) ? '信息不全' : '';
    return known.size ? [{ label, values, differs }] : [];
  }).sort((left, right) => Number(Boolean(right.differs)) - Number(Boolean(left.differs)));
  return <ModalDialog open className="offer-comparison" style={{ '--comparison-columns': entries.length }} aria-labelledby="offer-comparison-title" onClose={onClose}>
    <header className="dialog-header"><h2 id="offer-comparison-title">报价对比</h2><button type="button" aria-label="关闭报价对比" onClick={onClose}>×</button></header>
    <div className="comparison-scroll" tabIndex={0} role="region" aria-label="报价对比表"><div className="comparison-table"><table><thead><tr><th scope="col">报价</th>{entries.map(({ offer, item }) => <th scope="col" key={offerIdentity(offer)} data-exposure={exposure(quoteContext('compare',item.id,offer))}><div className="comparison-offer-heading"><strong>{offerTitle(offer, item)}</strong><button type="button" aria-label={`移除${offerTitle(offer, item)}`} onClick={() => onRemove(offer, item)}>×</button></div></th>)}</tr></thead><tbody>
      {[['商品', ({ item }) => formatStandardName(item.name)],
        ['商铺', ({ offer }) => <>{offer.shop}<ShopScore offer={offer} /><ShopBadge offer={offer} /></>],
        ['价格', ({ offer }) => <OfferPrice offer={offer} />],
        ...conditions.map(({ label, values, differs }) => [label, (_, index) => values[index] || <span className="comparison-unknown">未说明</span>, differs]),
        ['规格', ({ offer }) => offer.spec || '未说明'], ['更新', ({ offer }) => formatRelativeTime(offer.capturedAt)],
      ].map(([label, value, differs]) => <tr key={label} className={label === '价格' ? 'comparison-price-row' : differs ? 'comparison-difference' : undefined}>
        <th scope="row">{label}{differs && <small>{differs}</small>}</th>
        {entries.map((entry, index) => <td key={offerIdentity(entry.offer)}>{value(entry, index)}</td>)}
      </tr>)}
      <tr><th scope="row">商品说明</th>{entries.map(({ offer, item }) => <td key={offerIdentity(offer)}><button type="button" onClick={() => onOfferDetails(offer, item)}>商品说明</button></td>)}</tr>
      <tr><th scope="row">购买</th>{entries.map(({ offer, item }) => <td key={offerIdentity(offer)}>{offer.productUrl ? <a className="comparison-merchant-link" href={offer.productUrl} target="_blank" rel="nofollow noreferrer" {...linkActions(() => trackProduct('outbound', item, offer.membershipKind, quoteContext('compare', item.id, offer)))}>去商家</a> : '—'}</td>)}</tr>
    </tbody></table></div></div>
  </ModalDialog>;
}

function priceRangeError({ priceMin, priceMax }) {
  if ([priceMin, priceMax].some(value => value !== '' && !/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/u.test(value))) return '价格须为非负金额，最多两位小数';
  return priceMin !== '' && priceMax !== '' && Number(priceMin) > Number(priceMax) ? '最低价不能高于最高价' : '';
}

function readDetailSearch(params, item) {
  const { query, tags, invalidFilters, newcomer, membershipKinds } = readCatalogLocation(params);
  const membership = membershipSearch(query, item.isAiMembership && params.get('searchMode') !== 'literal', item.identity);
  // Preserve inherited purchase intent as visible filters; new detail searches stay literal.
  const literal = params.get('searchMode') === 'literal' || item.isAiMembership && membershipNegation.test(query);
  const parsed = literal ? { text: query, tags: [] } : parseOfferSearch(membership.text);
  const explicitNames = new Set([...tags].map(key => JSON.parse(key).name));
  const inferred = parsed.tags.filter(tag => !explicitNames.has(tag.name));
  const identity = [item.name, item.identity?.product, ...(item.aliases ?? [])].join(' ').normalize('NFKC').toLowerCase();
  for (const client of supportedClients) {
    if (parsed.clients?.includes(client.value) && !client.terms.some(term => identity.includes(term))) {
      inferred.push({ name: 'supported_client', value: client.value });
    }
  }
  return { keyword: parsed.text.slice(0, 500),
    tags: [...new Set([...tags, ...inferred.map(tagKey)])], invalidFilters,
    offerSort: ['price', 'priceDesc', 'updated', 'sales'].includes(params.get('offerSort')) ? params.get('offerSort') : 'price',
    newcomer: params.has('newcomer') && newcomer,
    membershipKinds: item.isAiMembership ? membershipKinds.length ? membershipKinds : membership.kinds : [] };
}

export const ProductMarketContext = React.createContext(null);

function useDetailPages(params) {
  const url = '/api/catalog?' + params;
  const productId = params.get('standardProductId');
  const pageSize = Number(params.get('detailPageSize'));
  const isShops = params.get('detailKind') === 'shops';
  const products = page => (page?.items || []).filter(item => item.id === productId);
  const detailQuery = useInfiniteQuery({ queryKey: ['details', url],
    initialPageParam: Number(params.get('detailPage')),
    queryFn: ({ signal, pageParam }) => {
      const next = new URLSearchParams(params);
      next.set('detailPage', String(pageParam));
      return fetchCatalog('/api/catalog?' + next, signal);
    },
    getNextPageParam: (lastPage, _pages, page) => products(lastPage).some(item =>
      item.detail?.entries?.length && (page + 1) * pageSize < item.detail.total) ? page + 1 : undefined,
  });
  const revision = useCatalogRefresh(detailQuery.data, detailQuery.refetch);
  const visible = useMemo(() => {
    const entries = (detailQuery.data?.pages || EMPTY_LIST).flatMap(products).flatMap(item => item.detail?.entries || EMPTY_LIST);
    return [...new Map(entries.filter(entry => currentInventory(entry.offer || entry)).map(entry => [isShops ? entry.key : offerIdentity(entry), entry])).values()];
  }, [detailQuery.data, productId, isShops, revision]);
  return { url, detailQuery, visible, firstDetailItems: products(detailQuery.data?.pages[0]) };
}

function GroupQuotes({ params, entry, cardProps }) {
  const query = new URLSearchParams(params);
  const byName = query.has('groupByName');
  query.delete('groupByName');
  query.set(byName ? 'sameNameAs' : 'shopId', entry.key);
  query.set('detailKind', 'offers');
  query.set('detailPage', '0');
  query.set('detailPageSize', '6');
  const { detailQuery, visible } = useDetailPages(query);
  const offers = visible.filter(offer => offerIdentity(offer) !== offerIdentity(entry.offer));
  const more = { entry: 'quotes', standardProductId: cardProps.item.id, ...(byName
    ? { control: 'same_more', productId: entry.key } : { control: 'shop_more', shopId: entry.key }) };
  async function loadMore() {
    recordBehavior('click', more);
    const result = await detailQuery.fetchNextPage();
    recordBehavior(result.isError ? 'failure' : 'success', more);
  }
  return <div className="shop-quotes">
    {offers.map(offer => <OfferCard {...cardProps} hideShop={!byName} key={offerIdentity(offer)} offer={offer} />)}
    {detailQuery.isError ? <div role="alert" className="catalog-error">报价加载失败<button type="button" onClick={() => detailQuery.isFetchNextPageError ? detailQuery.fetchNextPage() : detailQuery.refetch()}>重试</button></div>
      : detailQuery.isPending ? <p role="status">正在加载…</p>
      : detailQuery.hasNextPage ? <button type="button" className="text-button" data-exposure={exposure(more)} disabled={detailQuery.isFetching} onClick={loadMore}>加载更多{byName ? '同名' : '店内'}报价</button>
      : !offers.length && <p role="status">暂无其他报价</p>}
  </div>;
}

const OFFER_SORT_LABELS = { price: '价格从低到高', priceDesc: '价格从高到低', sales: '销量优先', updated: '最近更新' };

function OfferSort({ mobile, value, onOpen, onChange }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = event => { if (!trigger.current?.parentElement.contains(event.target)) setOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);
  function close() {
    setOpen(false);
    trigger.current.focus({ preventScroll: true });
  }
  return <div className="detail-sort" onKeyDown={event => {
    if (open && event.key === 'Escape') { event.stopPropagation(); close(); }
  }}>
    <button ref={trigger} type="button" className="sort-trigger" aria-label="报价排序" aria-description={OFFER_SORT_LABELS[value]}
      aria-expanded={open} onClick={() => { if (!open) onOpen(); setOpen(!open); }}>
      {mobile ? <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4h9M3 9h6M3 14h3M15 4v12m-3-3 3 3 3-3" /></svg>
        : <>{OFFER_SORT_LABELS[value]}<span className="filter-chevron" aria-hidden="true" /></>}
    </button>
    {open && <div className="sort-options" role="group" aria-label="报价排序">
      {Object.entries(OFFER_SORT_LABELS).map(([key, label]) => <button type="button" key={key} aria-pressed={value === key}
        onClick={() => { close(); if (key !== value) onChange(key); }}>
        {label}
        {value === key && <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 10 4 4 8-8" /></svg>}
      </button>)}
    </div>}
  </div>;
}

function CatalogDetailDialog({ detail, onClose, onOfferDetails, comparison, onCompare, onOpenComparison, desktop, standalone = false, referenceRef, onProductLoaded }) {
  const ProductMarket = React.useContext(ProductMarketContext);
  const { Filter } = React.useContext(OfferExtrasContext);
  const fixedMembershipKind = detail.membershipKind;
  const topics = React.useContext(GuideTopicsContext);
  const guideTopic = topics?.features?.[fixedMembershipKind] ?? topics?.product;
  const title = membershipName(detail.item, fixedMembershipKind);
  const initial = { keyword: '', tags: [], shopId: '', shopName: '', priceMin: '', priceMax: '', quantity: '', currency: 'CNY',
    pageSize: PRODUCT_PAGE_SIZE, page: 1, offerSort: 'price', kind: detail.kind, scrollTop: 0 };
  const [queryState, setState] = useState(() => {
    if (!standalone) return { ...initial, ...readDetailSearch(new URLSearchParams(detail.query), detail.item) };
    const params = new URLSearchParams(window.location.search);
    return { ...initial, ...readDetailSearch(params, detail.item),
      priceMin: params.get('priceMin') || '', priceMax: params.get('priceMax') || '',
      currency: params.get('currency') || 'CNY',
      quantity: params.get('quantity') || '',
      checkoutKey: params.get('checkoutKey'),
      offerCondition: Filter ? params.get('offerCondition') : null,
      shopId: params.get('shopId') || '',
      page: publicPageNumber(params.getAll('page')) ?? 1,
      kind: params.get('detailKind') === 'shops' ? 'shops' : 'offers', offerSort: ['price', 'priceDesc', 'updated', 'sales'].includes(params.get('offerSort')) ? params.get('offerSort') : 'price' };
  });
  const state = fixedMembershipKind ? { ...queryState, membershipKinds: [fixedMembershipKind], newcomer: false } : queryState;
  const [draft, setDraft] = useState(() => ({ ...state, tags: new Set(state.tags) }));
  const [keyword, setKeyword] = useState(state.keyword);
  const [filterOpen, setFilterOpen] = useState(false);
  const [rangeError, setRangeError] = useState('');
  const [scrollElement, setScrollElement] = useState(null);
  const controls = useRef(null);
  const toolbar = useRef(null);
  const [queryPinned, setQueryPinned] = useState(false);
  const shopListState = useRef(null);
  const [expandedGroups, setExpandedGroups] = useState(() => new Set());
  const focusGroupToggle = useRef(null);
  const detailList = useRef(null);
  const restoreScroll = useRef(null);
  const scrollFrame = useRef(null);
  const onHeightChanged = useCallback(height => {
    if (height > 0 && restoreScroll.current !== null) {
      cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = requestAnimationFrame(() => {
        if (restoreScroll.current === null) return;
        if (standalone) window.scrollTo(0, restoreScroll.current);
        else if (scrollElement) scrollElement.scrollTop = restoreScroll.current;
        restoreScroll.current = null;
      });
    }
  }, [standalone, scrollElement]);
  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);
  const isShops = state.kind === 'shops';
  const label = isShops ? '商铺' : '报价';
  const groupByName = standalone && !isShops && !state.shopId;
  function queryFor(values) {
    const params = new URLSearchParams(detail.query);
    params.set('standardProductId', detail.item.id);
    params.set('q', values.keyword);
    params.set('searchMode', 'literal');
    params.set('newcomer', String(values.newcomer && !values.membershipKinds.length));
    params.delete('membershipKind');
    for (const kind of values.membershipKinds) params.append('membershipKind', kind);
    params.delete('tag');
    for (const tag of values.tags) params.append('tag', tag);
    params.delete('warrantyDaysMin');
    params.delete('shopQuery');
    for (const name of ['priceMin', 'priceMax', 'quantity']) {
      params.delete(name);
      if (values[name] !== '') params.set(name, values[name]);
    }
    params.set('currency', values.currency);
    if (values.checkoutKey) params.set('checkoutKey', values.checkoutKey);
    else params.delete('checkoutKey');
    params.delete('shopId');
    if (state.shopId) params.set('shopId', state.shopId);
    return params;
  }
  const params = queryFor(state);
  if (state.offerCondition) params.set('offerCondition', state.offerCondition);
  params.set('limit', '1');
  params.set('detailKind', state.kind); params.set('detailPage', String(state.page - 1));
  if (groupByName) params.set('groupByName', 'true');
  params.set('detailPageSize', String(state.pageSize)); params.set('offerSort', state.offerSort);
  const { url, detailQuery, visible, firstDetailItems } = useDetailPages(params);
  useEffect(() => {
    if (!standalone) return;
    const next = new URLSearchParams(url.split('?')[1]);
    for (const name of ['standardProductId', 'limit', 'platform', 'detailPage', 'detailPageSize', 'groupByName']) next.delete(name);
    next.delete('page');
    if (state.page > 1) next.set('page', String(state.page));
    if (!next.get('q')) next.delete('q');
    window.history.replaceState(window.history.state, '', window.location.pathname + '?' + next);
  }, [standalone, url]);
  const missingPage = standalone && state.page > 1 && detailQuery.data !== undefined
    && !firstDetailItems.some(item => item.detail?.entries?.length && (state.page - 1) * state.pageSize < item.detail.total);
  const loadedProductId = standalone && detailQuery.isSuccess && !missingPage ? firstDetailItems[0]?.id : null;
  useEffect(() => {
    if (!controls.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setQueryPinned(!entry.isIntersecting && entry.boundingClientRect.bottom < 1), { rootMargin: '-1px 0px 0px' });
    observer.observe(controls.current);
    return () => observer.disconnect();
  }, [standalone, missingPage]);
  useEffect(() => {
    if (!standalone || !controls.current) return;
    const disconnect = observeToolbarHeight(toolbar.current, '.product-page-details', '--detail-toolbar-height');
    const header = controls.current;
    let width = window.innerWidth;
    const resize = () => {
      if (width === window.innerWidth) return;
      width = window.innerWidth;
      header.style.removeProperty('--summary-height');
    };
    window.addEventListener('resize', resize);
    return () => {
      disconnect?.();
      window.removeEventListener('resize', resize);
    };
  }, [standalone, missingPage]);
  useEffect(() => {
    if (loadedProductId) onProductLoaded?.(loadedProductId);
  }, [loadedProductId, onProductLoaded]);
  useEffect(() => {
    if (!standalone) return;
    if (missingPage) {
      updatePageMetadata('product-error', { id: detail.item.id, name: '商品分页不存在' }, state.page, fixedMembershipKind);
      return;
    }
    updatePageMetadata('product', detail.item, state.page, fixedMembershipKind);
  }, [standalone, detail.item, state.page, missingPage, fixedMembershipKind]);
  const facetParams = queryFor(state).toString();
  const facets = useQuery({ queryKey: ['detail-facets', facetParams], enabled: filterOpen,
    queryFn: ({ signal }) => fetchCatalog('/api/catalog/facets?' + facetParams, signal) });
  useCatalogRefresh(facets.data, facets.refetch, filterOpen);
  const loading = detailQuery.isPending;
  const error = detailQuery.isError && !detailQuery.data;
  const total = firstDetailItems[0]?.detail?.total ?? 0;
  const quoteCount = groupByName ? firstDetailItems[0]?.productCount ?? total : total;
  const countUnit = isShops ? '家商铺' : quoteCount > total ? '组报价' : '条报价';
  const columns = !standalone && !isShops && desktop ? 2 : 1;
  const rows = useMemo(() => Array.from({ length: Math.ceil(visible.length / columns) }, (_, index) => visible.slice(index * columns, (index + 1) * columns)), [visible, columns]);
  const loadNextPage = useCallback(() => {
    if (detailQuery.hasNextPage && !detailQuery.isFetching && !detailQuery.isError) void detailQuery.fetchNextPage({ cancelRefetch: false });
  }, [detailQuery.hasNextPage, detailQuery.isFetching, detailQuery.isError, detailQuery.fetchNextPage]);
  const queryScrollTop = () => {
    const header = controls.current;
    if (!header) return window.scrollY;
    const { height, bottom } = header.getBoundingClientRect();
    if (!header.querySelector('.price-history-content, .detail-conditions, .dialog-header, [role=alert]')) {
      header.style.setProperty('--summary-height', `${height}px`);
    }
    return Math.ceil(window.scrollY + Math.min(0, bottom));
  };
  const update = patch => {
    const control = patch.offerSort ? 'sort' : patch.quantity != null && patch.quantity !== state.quantity ? 'quantity'
      : patch.membershipKinds && String(patch.membershipKinds) !== String(state.membershipKinds) ? 'feature'
        : patch.checkoutKey !== undefined ? 'payment' : patch.keyword !== undefined ? 'search' : 'filter';
    recordBehavior('filter', { standardProductId: detail.item.id, control, sort: patch.offerSort,
      quantity: Number(patch.quantity) || undefined, feature: patch.membershipKinds?.[0] });
    setExpandedGroups(new Set());
    restoreScroll.current = null;
    if (standalone) window.scrollTo(0, queryScrollTop());
    else if (scrollElement) scrollElement.scrollTop = 0;
    setState(current => ({ ...current, checkoutKey: patch.offerSort ? current.checkoutKey : null, scrollTop: 0, page: 1, ...patch }));
  };
  useEffect(() => {
    if (keyword.trim() === state.keyword) return undefined;
    const timer = window.setTimeout(() => update({ keyword: keyword.trim() }), QUERY_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [keyword, state.keyword]);
  useEffect(() => {
    if (!filterOpen) return undefined;
    const dismiss = event => { if (!toolbar.current?.contains(event.target)) setFilterOpen(false); };
    const measure = () => {
      const panel = toolbar.current;
      if (panel) panel.style.setProperty('--detail-filter-top', `${panel.getBoundingClientRect().bottom}px`);
    };
    measure();
    document.addEventListener('mousedown', dismiss);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, { passive: true });
    return () => {
      document.removeEventListener('mousedown', dismiss);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure);
    };
  }, [filterOpen]);
  function apply(event) {
    event?.preventDefault();
    if (draft.quantity && (!/^[1-9][0-9]{0,9}$/u.test(draft.quantity) || Number(draft.quantity) > 2147483647)) {
      setRangeError('请输入有效的正整数数量'); return;
    }
    if (priceRangeError(draft)) { setRangeError(priceRangeError(draft)); return; }
    setRangeError('');
    update({ priceMin: draft.priceMin, priceMax: draft.priceMax, quantity: draft.quantity, tags: [...draft.tags],
      membershipKinds: draft.membershipKinds, newcomer: draft.membershipKinds.length ? false : state.newcomer });
    setFilterOpen(false);
  }
  function navigate(patch) {
    setExpandedGroups(new Set());
    restoreScroll.current = patch.scrollTop ?? null;
    if (standalone) window.scrollTo(0, patch.scrollTop ?? queryScrollTop());
    else if (scrollElement) scrollElement.scrollTop = patch.scrollTop ?? 0;
    const values = { ...state, scrollTop: 0, page: 1, ...patch };
    setState(values); setKeyword(values.keyword); setDraft({ ...values, tags: new Set(values.tags) }); setRangeError(''); setFilterOpen(false);
  }
  const field = (name, value) => { setDraft(current => ({ ...current, [name]: value })); setRangeError(''); };
  const extraFilters = values => Number(Boolean(values.priceMin || values.priceMax)) + Number(Boolean(values.quantity)) + (fixedMembershipKind ? 0 : values.membershipKinds.length);
  const selectedCount = state.tags.length + extraFilters(state);
  const filtered = selectedCount > 0 || state.newcomer || state.keyword || state.checkoutKey || state.offerCondition || state.invalidFilters;
  const hideReset = standalone && !filtered && state.offerSort === 'price';
  function resetFilters() {
    navigate({ keyword: '', tags: [], priceMin: '', priceMax: '', quantity: '', offerSort: 'price', membershipKinds: [], offerCondition: null,
      ...(standalone && { checkoutKey: null, newcomer: false, invalidFilters: false }) });
  }
  function openShop(entry) {
    shopListState.current = { ...state, scrollTop: standalone ? window.scrollY : scrollElement?.scrollTop || 0 };
    navigate({ kind: 'offers', shopId: entry.key, shopName: entry.name });
  }
  const minPrice = firstDetailItems[0]?.minPrice;
  const quantity = Number(state.quantity || 1);
  const cardProps = { item: detail.item, minPrice, quantity, sort: state.offerSort, membershipKinds: state.membershipKinds, newcomer: state.newcomer, onOfferDetails, comparison, onCompare,
    factLimit: desktop ? 2 : 1, showHistory: true, row: standalone, grouped: isShops };
  function renderEntry(row, index) {
    const rank = (state.page - 1) * state.pageSize + index + 1;
    if (!isShops && !(row.sameNameCount > 1)) return <OfferCard {...cardProps} key={offerIdentity(row, index)} offer={row} rank={rank} />;
    const entry = isShops ? row : { key: row.productId, name: offerTitle(row, detail.item), count: row.sameNameCount, offer: row };
    const shop = { entry: 'quotes', standardProductId: detail.item.id, shopId: entry.key, rank, control: 'shop_quotes' };
    if (isShops && !standalone) return <button type="button" className="catalog-shop-entry" key={entry.key} data-exposure={exposure(shop)}
      onClick={() => { recordBehavior('shop_open', shop); openShop(entry); }}>
      <span className="catalog-shop-identity"><span className="offer-rank">{rank}</span><span className="catalog-shop-copy"><strong><span className="catalog-shop-name">{entry.name}</span><ShopScore offer={entry.offer} /><ShopBadge offer={entry.offer} /></strong><span>{entry.count} 条报价</span></span></span><strong className="catalog-shop-price"><OfferPrice offer={entry.offer} /> →</strong>
    </button>;
    const expanded = entry.count > 1 && expandedGroups.has(entry.key);
    const label = expanded ? '收起' : `另有 ${entry.count - 1} 条${isShops ? '' : '同名'}报价`;
    const toggle = entry.count > 1 && <button type="button" className="shop-toggle" aria-expanded={expanded} aria-label={`${entry.name}，${label}`}
      data-exposure={isShops && !expanded ? exposure(shop) : undefined}
      ref={button => {
        if (button && focusGroupToggle.current === entry.key) {
          button.focus({ preventScroll: true });
          focusGroupToggle.current = null;
        }
      }}
      onClick={event => {
        if (isShops && !expanded) recordBehavior('shop_open', shop);
        if (event.currentTarget === document.activeElement) focusGroupToggle.current = entry.key;
        const next = new Set(expandedGroups);
        if (expanded) {
          alignPinnedRow(event.currentTarget, toolbar.current, detailList.current, index);
          next.delete(entry.key);
        } else next.add(entry.key);
        setExpandedGroups(next);
      }}><span className="history-disclosure">{label}</span></button>;
    return <div className="shop-group" key={entry.key} role="group" aria-label={`${entry.name}的报价`}>
      {expanded && <header className="shop-group-heading">
        <div className="quote-shop">{isShops ? <QuoteShopIdentity offer={entry.offer} /> : <strong className="quote-group-name" title={entry.name}>{entry.name}</strong>}<span>共 {entry.count} 条报价</span></div>
        {toggle}
      </header>}
      <OfferCard {...cardProps} offer={entry.offer} rank={rank} hideShop={isShops && expanded} shopToggle={!expanded && toggle} />
      {expanded && <GroupQuotes params={params} entry={entry} cardProps={cardProps} />}
    </div>;
  }
  if (missingPage) return <section className="product-route-state" role="alert"><h1>商品分页不存在</h1><header className="product-page-heading"><a href={productPagePath(detail.item.id, 1, fixedMembershipKind)}>返回商品首页</a><a href="/" onClick={returnToCatalog}>返回</a><span className="official-reference-slot" ref={referenceRef} /></header></section>;
  const Container = standalone ? 'section' : ModalDialog;
  const Controls = standalone ? 'div' : React.Fragment;
  const mobile = standalone && !desktop;
  const newcomerToggle = detail.item.isAiMembership && !fixedMembershipKind && <label className="catalog-newcomer-toggle"><input type="checkbox" role="switch" aria-label="新手" checked={state.newcomer && !state.membershipKinds.length}
    onChange={event => update({ newcomer: event.target.checked, membershipKinds: [] })} /><span>新手</span></label>;
  const marketScope = state.offerCondition ? null : fixedMembershipKind ? { feature: fixedMembershipKind }
    : state.invalidFilters || state.newcomer || state.membershipKinds.length || state.keyword || state.shopId || state.priceMin || state.priceMax ? null
    : { quantity, currency: state.currency, tags: state.tags, checkoutKey: state.checkoutKey };
  const useOfferPrices = !ProductMarket || !marketScope || fixedMembershipKind;
  const commonPrice = useOfferPrices && firstDetailItems[0]?.detail?.commonPrice;
  const conditions = (state.checkoutKey || state.quantity || (standalone && state.tags.length > 0)) && <div className="detail-conditions">
    {state.checkoutKey && <button type="button" aria-label="仅看相同规格和支付方式 ×" onClick={() => update({ checkoutKey: null })}>同规格和支付方式 ×</button>}
    {state.quantity && <button type="button" onClick={() => update({ quantity: '' })}>实测 {state.quantity} 件 ×</button>}
    {standalone && state.tags.map(key => {
      const tag = JSON.parse(key);
      return <button type="button" key={key} onClick={() => update({ tags: state.tags.filter(value => value !== key) })}>
        {tag.name === 'duration' && '使用期限：'}{displayPurchaseTagText(tag)} ×
      </button>;
    })}
  </div>;
  const history = !state.offerCondition && <PriceHistory compact={standalone} wide={standalone && desktop} key={`${detail.item.id}:${state.currency}`} standardProductId={detail.item.id} currency={state.currency} quantity={state.quantity} checkoutKey={state.checkoutKey}
    shopId={state.shopId} keyword={state.keyword} priceMin={state.priceMin} priceMax={state.priceMax}
    tags={state.tags} membershipKinds={state.membershipKinds} newcomer={state.newcomer} />;
  const count = !state.shopId && <span>{loading || error ? '–' : quoteCount}</span>;
  const views = standalone && <div className="detail-kind-tabs" role="group" aria-label="报价视图">
    <button type="button" aria-label="全部报价" title="全部报价" aria-pressed={!isShops} onClick={() => navigate({ kind: 'offers', shopId: '', shopName: '' })}>
      全部报价{!isShops && count}
    </button>
    <button type="button" aria-label="按商铺" title="按商铺" aria-pressed={isShops} onClick={() => navigate({ kind: 'shops', shopId: '', shopName: '' })}>
      按商铺{isShops && count}
    </button>
  </div>;
  const backArrow = <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 12H4m7-7-7 7 7 7" /></svg>;
  return <Container {...(standalone ? {} : { open: true, onClose })} className={standalone ? 'product-page-details' : 'catalog-detail-dialog'} aria-labelledby="catalog-detail-title">
    <Controls {...(standalone ? { ref: controls, className: 'product-detail-controls', id: 'catalog-quotes' } : {})}>
    {standalone && <header className="product-page-heading">
      <a className="product-back-link" aria-label="返回" href={window.history.state?.catalogUrl || '/'} onClick={returnToCatalog}>{backArrow}</a>
      {mobile && views}
      <span className="product-mark" aria-hidden="true">
        <PlatformIcon platform={detail.item.platform} />
        {detail.item.platform === '云存储' ? <svg width="46" height="46" viewBox="0 0 48 48" fill="currentColor" aria-hidden="true">
          <path d="M12 39a10 10 0 0 1-1-20 14 14 0 0 1 27 1 9.6 9.6 0 0 1-1.5 19Z" /><path d="M24 34V21m-7 7 7-7 7 7" stroke="white" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </svg> : <span>{Array.from(title)[0]}</span>}
      </span>
      <div className="product-page-title">
        <h1 id="catalog-detail-title">{title}</h1>
        {isNewcomerMembership(fixedMembershipKind) && <span className="membership-note">商家保订阅</span>}
        {useOfferPrices && firstDetailItems[0] && <span className="single-minimum">{minPrice == null ? '暂无实测价'
          : <strong>{quantity > 1 && `${quantity} 份 `}{formatMoney(minPrice, state.currency)} 起</strong>}</span>}
        {commonPrice && <span className="common-price">常见价 <strong>
          {formatMoney(commonPrice[0], state.currency)}{Number(commonPrice[0]) !== Number(commonPrice[1]) && ` – ${formatMoney(commonPrice[1], state.currency)}`}
        </strong></span>}
        {ProductMarket && marketScope && <ProductMarket standardProductId={String(detail.item.id)} {...marketScope} />}
        {history}
        {guideTopic && <PurchaseGuideLink field={guideTopic}>选购图解</PurchaseGuideLink>}
      </div>
      {mobile && newcomerToggle}
      <span className="official-reference-slot" ref={referenceRef} />
    </header>}
    {state.invalidFilters && <p role="alert">部分筛选条件已失效，请重新选择。</p>}
    {(!standalone || state.shopId) && <header className="dialog-header">
      {(!standalone || state.shopId) && <div>
        {state.shopId ? <button type="button" className="text-button" onClick={() => navigate(shopListState.current || { shopId: '', shopName: '', kind: 'shops' })}>← 返回商铺列表</button> : null}
        {standalone ? state.shopName : <>
          <h2 id="catalog-detail-title">{title} · {label}{state.shopName ? ` · ${state.shopName}` : ''}</h2>
          <p><MembershipHint kind={fixedMembershipKind} />{loading ? '…' : total} {countUnit}</p>
        </>}
      </div>}
      {!standalone && <div className="detail-header-actions">
        {comparison.length ? <button type="button" className="text-button" onClick={onOpenComparison}>对比（{comparison.length}）</button> : null}
        {!standalone && <button type="button" aria-label={`关闭${label}详情`} onClick={onClose}>×</button>}
      </div>}
    </header>}
    </Controls>
    <div className="detail-query-panel" ref={toolbar} onKeyDown={event => {
      if (event.key === 'Escape' && filterOpen) { event.preventDefault(); event.stopPropagation(); setFilterOpen(false); }
    }}>
      <form id="detail-query-form" className="detail-toolbar" aria-label="详情查询" onSubmit={event => { event.preventDefault(); if (keyword.trim() !== state.keyword) update({ keyword: keyword.trim() }); }} noValidate>
        {standalone && queryPinned && <a className="detail-back" aria-label="返回" href={window.history.state?.catalogUrl || '/'} onClick={returnToCatalog}>
          {backArrow}
        </a>}
        {!mobile && views}
        <label className="search-field">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" /></svg>
          <input aria-label="搜索商品名称、描述或规格" placeholder={mobile && selectedCount ? '搜索' : '搜名称、描述或规格'} maxLength={500} value={keyword} onChange={event => setKeyword(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault(); }} />
          {keyword ? <button type="button" className="text-button" aria-label="清除搜索" onClick={() => setKeyword('')}>×</button> : null}
        </label>
        {standalone ? <OfferSort mobile={mobile} value={state.offerSort} onOpen={() => setFilterOpen(false)} onChange={offerSort => update({ offerSort })} /> :
          <label className="detail-sort">
            <select aria-label="报价排序" value={state.offerSort} onChange={event => update({ offerSort: event.target.value })}>
              {Object.entries(OFFER_SORT_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>}
        {!mobile && newcomerToggle}
        <button type="button" className={`filter-open-button ${selectedCount ? 'has-selection' : ''}`} aria-label={selectedCount ? `筛选（${selectedCount}）` : '筛选'} aria-busy={filterOpen && facets.isPending} aria-expanded={filterOpen && !facets.isPending} aria-controls="detail-purchase-filters" onClick={() => { if (filterOpen) setFilterOpen(false); else { setDraft({ ...state, tags: new Set(state.tags) }); setRangeError(''); setFilterOpen(true); } }}>
          {standalone && selectedCount > 0 && <span className="detail-filter-count">{selectedCount}</span>}
          {standalone && <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M3 7h5m4 0h9M3 17h10m4 0h4" /><circle cx="10" cy="7" r="2" /><circle cx="15" cy="17" r="2" /></svg>}
          筛选{!standalone && selectedCount ? `（${selectedCount}）` : ''}<span className="filter-chevron" aria-hidden="true" />
        </button>
        <button type="button" className="text-button" disabled={hideReset} aria-hidden={hideReset} onClick={resetFilters}>重置</button>
      </form>
      {conditions}
      <div className="detail-filter-popover">{filterOpen && facets.isPending && <span className="filter-loading-status" role="status">正在加载筛选条件…</span>}
      <FilterPanel id="detail-purchase-filters" open={filterOpen && !facets.isPending} inline extraCount={extraFilters(draft)} tags={facets.data?.tagFacets || EMPTY_LIST} loading={facets.isFetching && !facets.data} error={facets.isError ? '筛选条件加载失败' : ''} onRetry={() => facets.refetch()}
        draftTags={draft.tags}
        onChangeTags={tags => field('tags', tags)}
        onClear={() => { setDraft(current => ({ ...current, tags: new Set(), priceMin: '', priceMax: '', quantity: '', membershipKinds: [] })); setRangeError(''); }} onApply={apply} onClose={() => setFilterOpen(false)}>
        <FilterRow label="实测数量" unlimited={!draft.quantity} onClear={() => field('quantity', '')}>
          <div className="detail-price-range"><label><input aria-label="实测结算数量" type="text" inputMode="numeric" maxLength={10} placeholder="不限" value={draft.quantity} onChange={event => field('quantity', event.target.value)} /><span>件</span></label></div>
        </FilterRow>
        {detail.item.isAiMembership && !fixedMembershipKind ? <MembershipFilter identity={detail.item.identity} value={draft.membershipKinds} onChange={membershipKinds => field('membershipKinds', membershipKinds)} /> : null}
        <FilterRow label="价格区间" unlimited={!draft.priceMin && !draft.priceMax} onClear={() => { setDraft(current => ({ ...current, priceMin: '', priceMax: '' })); setRangeError(''); }}><div className="detail-price-range" role="group" aria-label="人民币金额区间"><label><span aria-hidden="true">¥</span><input type="number" aria-label="最低价格" placeholder="最低价" min="0" max="999999999999.99" step="0.01" value={draft.priceMin} aria-invalid={Boolean(rangeError)} aria-describedby={rangeError ? 'detail-price-error' : undefined} onChange={event => field('priceMin', event.target.value)} /></label><span>—</span><label><span aria-hidden="true">¥</span><input type="number" aria-label="最高价格" placeholder="最高价" min="0" max="999999999999.99" step="0.01" value={draft.priceMax} aria-invalid={Boolean(rangeError)} aria-describedby={rangeError ? 'detail-price-error' : undefined} onChange={event => field('priceMax', event.target.value)} /></label></div>{rangeError ? <span id="detail-price-error" role="alert" className="report-error detail-query-error">{rangeError}</span> : null}</FilterRow>
      </FilterPanel>
      </div>
    </div>
    <div className="detail-scroll" ref={setScrollElement}>
      {!standalone && history}
      {Filter && <Filter detail={firstDetailItems[0]?.detail} value={state.offerCondition} onChange={offerCondition => update({ offerCondition, checkoutKey: state.checkoutKey })} />}
      {loading ? <p role="status" className="detail-loading">正在加载{label}…</p> : error ? <div role="alert" className="catalog-error"><span>报价加载失败，请重试</span><button type="button" onClick={() => detailQuery.refetch()}>重试</button></div> : !visible.length ? standalone ? (
        <div className="product-no-quotes">
          <svg viewBox="0 0 128 90" width="128" height="90" fill="none" aria-hidden="true">
            <ellipse cx="64" cy="79" rx="53" ry="6" fill="var(--detail-soft)" />
            <rect x="24" y="17" width="72" height="57" rx="10" fill="currentColor" opacity=".16" transform="rotate(-9 24 17)" />
            <rect x="30" y="16" width="72" height="60" rx="10" fill="white" stroke="currentColor" strokeOpacity=".45" strokeWidth="2" />
            <path d="M43 33h31M43 44h19M43 55h12" stroke="currentColor" opacity=".5" strokeWidth="4" strokeLinecap="round" />
            <circle cx="86" cy="54" r="16" fill="var(--detail-soft)" stroke="currentColor" strokeWidth="4" />
            <path d="m98 66 11 11M80 54h12" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
          </svg>
          <strong role="status">没有匹配的{label}</strong>
          {filtered ? <button type="button" onClick={resetFilters}>清除筛选</button>
            : state.shopId ? <button type="button" onClick={() => navigate({ shopId: '', shopName: '' })}>查看其他商铺</button>
            : fixedMembershipKind ? <a href={productPagePath(detail.item.id)}>查看该商品全部报价</a>
            : <a href="/">去首页找商品</a>}
        </div>
      ) : <p className="detail-empty">没有匹配的{label}</p> : standalone || scrollElement ? <div className={standalone ? 'quote-list' : undefined}>
        <Virtuoso ref={detailList} key={url} useWindowScroll={standalone} customScrollParent={standalone ? undefined : scrollElement} data={rows} computeItemKey={(_index, row) => isShops ? row[0].key : offerIdentity(row[0])}
          increaseViewportBy={CATALOG_OVERSCAN} totalListHeightChanged={onHeightChanged} endReached={loadNextPage} itemContent={(index, row) =>
            <div className={isShops && !standalone ? 'product-shop-row' : 'product-offer-row'}>{row.map((entry, column) => renderEntry(entry, index * columns + column))}</div>} />
      </div> : null}
      {detailQuery.isFetchingNextPage ? <p className="catalog-infinite-end" role="status">正在加载更多{label}…</p> : detailQuery.isError && visible.length ? <div className="catalog-error" role="alert"><span>{detailQuery.isFetchNextPageError ? `更多${label}加载失败` : `${label}刷新失败`}</span><button type="button" onClick={() => detailQuery.isFetchNextPageError ? detailQuery.fetchNextPage() : detailQuery.refetch()}>重试加载</button></div> : detailQuery.hasNextPage ? <button type="button" className="text-button product-load-more" disabled={detailQuery.isFetching} onClick={() => detailQuery.fetchNextPage()}>加载更多{label}</button> : visible.length ? <p className="catalog-infinite-end">{state.page > 1 ? '已显示本页起的全部 ' + visible.length : '已显示全部 ' + total} {countUnit}</p> : null}
    </div>
  </Container>;
}

function hasOfficialReference(item, group) {
  return group ? isNewcomerMembership(group.kind)
    : item.name === 'Notion Business' || REFERENCE_WEBSITES.some(source => source.plans.some(plan =>
      referenceTitle(plan.name, source.appId) === referenceTitle(item.name, source.appId)));
}

const StandardProductCard = memo(function StandardProductCard({ entry, index, expanded, onToggle, activeTagLabels, onOpenDetail, onOfferDetails, comparison, onCompare, newcomer, factLimit, referenceCatalog, offerSort }) {
  const { item, group, heading, extra } = entry;
  const toggle = event => {
    recordBehavior(expanded ? 'close' : 'click', { standardProductId: item.id, control: 'expand', rank: index + 1 });
    onToggle(entry.key, index, expanded ? event.currentTarget : null);
  };
  const kind = group?.kind || '';
  const offers = group?.offers || item.offers || EMPTY_LIST;
  const currency = offers[0]?.currency || 'CNY';
  const { minPrice } = group ?? item;
  const shopOffers = offers.filter(currentInventory);
  const visible = shopOffers.slice(0, OFFER_PAGE_SIZE);
  const latestCapturedAt = group ? group.latestCapturedAt : item.latestCapturedAt;
  const updatedTime = formatRelativeTime(latestCapturedAt);
  const updatedLabel = entry.hasListHeader ? updatedTime.replace(/\s*更新$/u, '') : updatedTime;
  const shopCount = Number(group ? group.shopCount : item.shopCount ?? new Set(offers.map((offer) => offer.shopId || offer.shop)).size);
  const productCount = Number(group ? group.productCount : item.productCount ?? offers.length);
  const titleId = `product-${item.id}-${kind || 'standard'}-title`;
  const offersId = `${titleId}-offers`;
  const detailParams = new URLSearchParams(kind ? {} : { newcomer: String(newcomer) });
  if (offerSort && offerSort !== 'default') detailParams.set('offerSort', offerSort);
  const detailHref = (kind ? productPagePath(item.id, 1, kind) : productPagePath(item.id))
    + (detailParams.size ? '?' + detailParams : '');
  const reference = hasOfficialReference(item, group)
    ? catalogOfficialPrice(item.name, { price: minPrice, currency }, referenceCatalog) : null;
  const discount = formatOfficialDiscount(reference?.percentage);

  return (
    <article className="standard-product-card" data-exposure={exposure({ entry: 'catalog', standardProductId: item.id, rank: index + 1 })} aria-labelledby={titleId}>
      <header className="standard-product-header" data-expanded={expanded} onClick={event => {
        if (!event.target.closest('a, button, .membership-note')) toggle(event);
      }}>
        <div className="product-heading">
          <h2 id={titleId}><button type="button" data-exposure={exposure({ entry: 'catalog', standardProductId: item.id, control: 'expand', rank: index + 1 })} aria-label={membershipName(item, kind)} aria-expanded={expanded} aria-controls={offersId} onClick={toggle}><PlatformIcon platform={item.platform} /><span>{heading ?? membershipName(item, kind)}</span></button></h2>
          <p className="product-counts">
            {heading == null && <MembershipHint kind={kind} />}
            <button type="button" className="count-link" data-exposure={exposure({ entry:'catalog', control:'shop_list', standardProductId:item.id })} onClick={() => onOpenDetail(item, 'shops', kind ? [kind] : [])}>{shopCount} 家商铺</button><span aria-hidden="true">·</span>
            <button type="button" className="count-link" data-exposure={exposure({ entry:'catalog', control:'quote_list', standardProductId:item.id })} onClick={() => onOpenDetail(item, 'offers', kind ? [kind] : [])}>{productCount} 条报价</button><span aria-hidden="true">·</span>
            {updatedLabel === '更新时间未知' ? <span className="product-updated">{updatedLabel}</span> : <time className="product-updated" dateTime={latestCapturedAt} title={'最近采集：' + new Date(latestCapturedAt).toLocaleString('zh-CN')}>{updatedLabel}</time>}
          </p>
          {activeTagLabels.length ? <div className="product-active-tags">{activeTagLabels.map((label) => <span key={label}>{label}</span>)}</div> : null}
        </div>
        {extra}
        <div className="standard-product-summary">
          <div className="product-lowest-price">
            {minPrice == null ? <span className="lowest-note price-unavailable">暂无实测价</span>
              : <span className="offer-price lowest-note"><span>{formatMoney(minPrice, currency)}</span><span className="offer-price-suffix"> 起</span></span>}
          </div>
          <svg className="product-offers-indicator" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </div>
        {reference ? <div className="product-official-reference" role="note" aria-label="官方最低参考价" title={`已采集的${reference.sourceKind === 'website' ? '官网' : ' App Store '}最低参考价，人民币金额为折算参考；折扣为商家最低价与官方最低价的金额之比，购买周期与条件可能不同`}>
          <span>官方 {formatMoney(reference.cnyAmount)}/{reference.unit === 'seat' ? '席位/' : ''}{formatPeriod(reference.period).replace(/^每/u, '')}</span>
          <span>· {reference.countryName}</span>
          {discount ? <span className="product-official-percentage" data-price-relation={reference.percentage < 100 ? 'lower' : reference.percentage > 100 ? 'higher' : 'same'}>· {discount}</span> : null}
        </div> : null}
      </header>
      {expanded ? <div className="product-offers-panel" id={offersId}>
        <div className="shop-grid">
        {visible.map((offer, index) => <OfferCard key={offerIdentity(offer, index)} offer={offer} item={item} rank={index + 1} sort={offerSort} minPrice={minPrice} onOfferDetails={onOfferDetails} comparison={comparison} onCompare={onCompare} factLimit={factLimit} />)}
        </div>
        <div className="product-offers-more"><a href={detailHref} aria-label={`更多报价：${membershipName(item, kind)}`} data-exposure={exposure({ entry:'catalog', control:'more_quotes', standardProductId:item.id })} {...linkActions(event => navigateProduct(event, detailHref, item, kind))}>更多</a></div>
      </div> : null}
    </article>
  );
});

const CatalogList = memo(function CatalogList({ items, toolbar, activeTagLabels, onOpenDetail, onOfferDetails, onEndReached, comparison, onCompare, priceRevision, onHeightChanged, newcomer, factLimit, offerSort }) {
  const list = useRef(null);
  const [expandedProducts, setExpandedProducts] = useState(() => new Set());
  const referenceQuery = useQuery({
    queryKey: ['official-reference'], queryFn: ({ signal }) => readCatalog(signal), staleTime: 60_000,
    enabled: items.some(entry => hasOfficialReference(entry.item, entry.group)),
  });
  const toggleProduct = useCallback((key, index, collapseTarget) => {
    if (collapseTarget) alignPinnedRow(collapseTarget, toolbar.current, list.current, index);
    setExpandedProducts(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }, [toolbar]);
  const renderItem = useCallback((index, entry) => (
    <div className="catalog-virtual-item"><StandardProductCard entry={entry} index={index} expanded={expandedProducts.has(entry.key)} onToggle={toggleProduct} priceRevision={priceRevision} activeTagLabels={activeTagLabels} onOpenDetail={onOpenDetail} onOfferDetails={onOfferDetails} comparison={comparison} onCompare={onCompare} newcomer={newcomer} factLimit={factLimit} referenceCatalog={referenceQuery.data} offerSort={offerSort} /></div>
  ), [expandedProducts, toggleProduct, activeTagLabels, onOpenDetail, onOfferDetails, comparison, onCompare, priceRevision, newcomer, factLimit, referenceQuery.data, offerSort]);
  if (!items.length) return null;
  return <div className="catalog-list-surface"><Virtuoso ref={list} useWindowScroll data={items} computeItemKey={catalogItemKey} itemContent={renderItem} endReached={onEndReached} totalListHeightChanged={onHeightChanged} increaseViewportBy={CATALOG_OVERSCAN} /></div>;
});

function PublicCatalog({ catalogPage, productId, membershipKind, invalidProductRoute, onPlatformChange, onProductChange, assistantEnabled, referenceRef, restoreCatalogScroll }) {
  usePageAnalytics('catalog');
  const [loadedProductId, setLoadedProductId] = useState(null);
  useEffect(() => {
    if (!loadedProductId) return undefined;
    const recordView = () => trackUsage('product_view', { standardProductId: loadedProductId });
    const onPageShow = event => { if (event.persisted) recordView(); };
    // Start the visit first, including when navigation reuses cached query data.
    const timer = window.setTimeout(() => {
      recordView();
      window.addEventListener('pageshow', onPageShow);
    }, 0);
    return () => { window.clearTimeout(timer); window.removeEventListener('pageshow', onPageShow); };
  }, [loadedProductId]);
  const requestedProductPage = publicPageNumber(new URLSearchParams(window.location.search).getAll('page'));
  const invalidProductPage = Boolean(productId && requestedProductPage === null);
  const [initial] = useState(() => readCatalogLocation(initialCatalogParams(catalogPage), catalogPage));
  const [restorePosition] = useState(() => {
    const saved = window.history.state?.catalogScroll;
    const historyNavigation = window.performance.getEntriesByType?.('navigation')?.[0]?.type === 'back_forward';
    if (!Number.isFinite(saved)) return null;
    return restoreCatalogScroll || historyNavigation ? saved : 0;
  });
  const scrollRestored = useRef(false);
  const [newcomer, setNewcomer] = useState(initial.newcomer);
  useEffect(() => {
    if (productId || catalogPage) return;
    try { localStorage.setItem(BROWSING_MODE_KEY, newcomer ? 'newcomer' : 'browse'); }
    catch { /* Storage restrictions should not prevent browsing. */ }
  }, [newcomer, productId, catalogPage]);
  const [query, setQuery] = useState(initial.query);
  const [search, setSearch] = useState(initial.query);
  const pendingSearch = useRef(null);
  const [composing, setComposing] = useState(false);
  const submitSearch = useCallback(value => {
    pendingSearch.current = value || null;
    setSearch(value);
  }, []);
  const [platform, setPlatform] = useState(initial.platform);
  useEffect(() => { onPlatformChange?.(productId || platform === '全部' ? null : platform); }, [platform, productId, onPlatformChange]);
  const [sort, setSort] = useState(initial.sort);
  const [cursor, setCursor] = useState(initial.cursor);
  const [selectedProduct, setSelectedProduct] = useState(initial.product);
  const [draftProduct, setDraftProduct] = useState(initial.product);
  const [membershipKinds, setMembershipKinds] = useState(initial.membershipKinds);
  const [draftMembershipKinds, setDraftMembershipKinds] = useState(initial.membershipKinds);
  const [listMeasured, setListMeasured] = useState(false);
  const onHeightChanged = useCallback(height => { if (height > 0) setListMeasured(true); }, []);
  const [shopDialogOpen, setShopDialogOpen] = useState(false);
  const [communityOpen, setCommunityOpen] = useState(false);
  const [disclaimerOpen, setDisclaimerOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [platformPickerOpen, setPlatformPickerOpen] = useState(false);
  const desktopFilters = useDesktopFilters();
  useEffect(() => { if (desktopFilters) setPlatformPickerOpen(false); }, [desktopFilters]);
  const [draftTags, setDraftTags] = useState(() => new Set());
  const [selectedTags, setSelectedTags] = useState(initial.tags);
  const [invalidFilters, setInvalidFilters] = useState(initial.invalidFilters);
  const [offerDetails, setOfferDetails] = useState(null);
  const openOfferDetails = useCallback((offer, item, context) => {
    setOfferDetails({ offer, item });
    trackProduct('product_detail', item, offer.membershipKind, context ?? quoteContext('compare', item.id, offer));
  }, []);
  const [reportOffer, setReportOffer] = useState(null);
  const [catalogDetail, setCatalogDetail] = useState(null);
  const [comparison, setComparison] = useState([]);
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const [reportError, setReportError] = useState('');
  const [submittingReport, setSubmittingReport] = useState(false);
  const [toast, setToast] = useState('');
  const toastTimer = useRef(null);
  const brandHeader = useRef(null);
  const [brandVisible, setBrandVisible] = useState(true);
  const catalogToolbar = useRef(null);
  const searchInput = useRef(null);
  useEffect(() => {
    const header = brandHeader.current;
    if (!header || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setBrandVisible(entry.isIntersecting));
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
  useEffect(() => observeToolbarHeight(catalogToolbar.current, '.compact-catalog', '--catalog-toolbar-height'), []);
  useEffect(() => {
    if (composing || query.trim() === search) return undefined;
    const timer = window.setTimeout(() => submitSearch(query.trim()), QUERY_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, search, composing, submitSearch]);
  useEffect(() => {
    if (!filterOpen && !shopDialogOpen && !communityOpen && !reportOffer && !catalogDetail) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (communityOpen) { setCommunityOpen(false); return; }
      if (reportOffer) { if (!submittingReport) setReportOffer(null); return; }
      if (catalogDetail) { setCatalogDetail(null); return; }
      if (shopDialogOpen) { setShopDialogOpen(false); return; }
      setFilterOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filterOpen, shopDialogOpen, communityOpen, reportOffer, catalogDetail, submittingReport]);
  useEffect(() => () => { if (toastTimer.current) window.clearTimeout(toastTimer.current); }, []);

  const queryClient = useQueryClient();
  const coverageQuery = useQuery({
    queryKey: ['catalog-coverage'], staleTime: 5_000, enabled: !productId && !catalogPage,
    queryFn: ({ signal }) => fetchCatalog('/api/catalog/coverage', signal),
  });
  const lookupProductId = productId || selectedProduct;
  const productQuery = useQuery({ queryKey: ['product', lookupProductId], enabled: Boolean(lookupProductId) && !invalidProductPage && !invalidProductRoute, queryFn: ({ signal }) => fetchCatalog('/api/catalog/products/' + encodeURIComponent(lookupProductId), signal) });
  const invalidFeature = invalidProductRoute || Boolean(membershipKind && productQuery.data && !productQuery.data.mergedIntoId
    && ((!productQuery.data.isAiMembership && !isGoogleMail(productQuery.data.identity)) || !membershipGroupKinds(productQuery.data.identity).includes(membershipKind)));
  const assistantProduct = lookupProductId && !invalidFeature && !invalidProductPage && productQuery.isSuccess && !productQuery.data.mergedIntoId
    ? membershipName(productQuery.data, membershipKind) : null;
  useEffect(() => {
    onProductChange?.(assistantProduct);
    return () => onProductChange?.(null);
  }, [assistantProduct, onProductChange]);
  const hasMembershipWords = Boolean(search.match(membershipWords));
  const productsQuery = useQuery({ queryKey: ['public-products'], enabled: !productId && (filterOpen || hasMembershipWords || Boolean(membershipKinds.length)),
    queryFn: ({ signal }) => fetchCatalog('/api/catalog/products', signal) });
  const products = productsQuery.data?.items || EMPTY_LIST;
  const matchedProducts = matchingProducts(products, search, platform);
  const searchIdentity = selectedProduct ? productQuery.data?.identity
    : matchedProducts.length > 0 && matchedProducts.every(item => isTeamMembership(item.identity)) ? matchedProducts[0].identity : undefined;
  const teamSearch = (platform === '全部' || TEAM_MEMBERSHIP_IDENTITIES.some(identity => identity.family === platform))
    && isTeamMembershipSearch(parseCatalogSearch(search).text, searchIdentity);
  const aiSearch = selectedProduct ? productQuery.data?.isAiMembership === true
    : teamSearch || matchedProducts.length > 0 && matchedProducts.every(item => item.isAiMembership);
  const searchMembership = useMemo(() => membershipSearch(search, aiSearch, searchIdentity, teamSearch), [search, aiSearch, searchIdentity, teamSearch]);
  const selectedNonAi = selectedProduct ? productQuery.data?.isAiMembership === false
    : matchedProducts.length > 0 && matchedProducts.every(item => item.isAiMembership === false);
  const effectiveKinds = selectedNonAi ? EMPTY_LIST : membershipKinds.length ? membershipKinds : searchMembership.kinds;
  const effectiveNewcomer = newcomer && !effectiveKinds.length;
  const request = catalogParams(searchMembership.text, platform, selectedTags, selectedProduct, effectiveNewcomer, effectiveKinds).toString();
  const membershipReady = (!hasMembershipWords && !membershipKinds.length || !productsQuery.isPending) && (!selectedProduct || !productQuery.isPending);
  useEffect(() => {
    if (!productId) return;
    if (invalidFeature || invalidProductPage) {
      updatePageMetadata('product-error', { id: productId, name: invalidFeature ? '商品特性不存在' : '商品分页不存在' }, requestedProductPage || 1, membershipKind);
      return;
    }
    const product = productQuery.data;
    if (product?.mergedIntoId) {
      window.history.replaceState(window.history.state, '', productPagePath(product.mergedIntoId, 1, mergedFeature(product.identity, membershipKind)) + window.location.search);
      window.dispatchEvent(new PopStateEvent('popstate')); return;
    }
    if (productQuery.isError) updatePageMetadata('product-error', { id: productId, name: productQuery.error?.status === 404 ? '商品不存在或已下架' : '商品暂时无法加载' }, requestedProductPage || 1, membershipKind);
  }, [productId, productQuery.data, productQuery.isError, productQuery.error, invalidProductPage, invalidFeature, membershipKind, requestedProductPage]);
  const locationReady = useRef(false);
  const unfilteredCatalog = !search && platform === '全部' && !selectedTags.size && !selectedProduct && !newcomer && !membershipKinds.length && sort === 'default';
  const startCursor = unfilteredCatalog ? cursor : '';
  useEffect(() => {
    if (productId || !membershipReady || (window.location.pathname.replace(/\/$/, '') || '/') !== (catalogPage?.path ?? '/')) return;
    const next = new URL(window.location.href);
    for (const key of ['q', 'platform', 'tag', 'warrantyDaysMin', 'sort', 'standardProductId', 'newcomer', 'cursor', 'membershipKind']) next.searchParams.delete(key);
    if (startCursor) next.searchParams.set('cursor', startCursor);
    if (!unfilteredCatalog && cursor) setCursor('');
    for (const [key, value] of new URLSearchParams(request)) if (value) next.searchParams.append(key, value);
    next.searchParams.delete('q');
    if (search) next.searchParams.set('q', search);
    next.searchParams.delete('membershipKind');
    if (!selectedNonAi) for (const kind of membershipKinds) next.searchParams.append('membershipKind', kind);
    if (sort !== 'default') next.searchParams.set('sort', sort);
    if (catalogPage) next.searchParams.delete('newcomer');
    else if (newcomer || new URLSearchParams(window.location.search).has('newcomer')) next.searchParams.set('newcomer', String(effectiveNewcomer));
    const historyState = { ...window.history.state, catalogNewcomer: newcomer };
    if (next.href !== window.location.href) {
      window.history[locationReady.current ? 'pushState' : 'replaceState'](historyState, '', next);
    } else if (window.history.state?.catalogNewcomer !== newcomer) {
      window.history.replaceState(historyState, '', next);
    }
    locationReady.current = true;
    updatePageMetadata(catalogPage ?? 'public');
    if (catalogPage?.preferencesKey && !startCursor) {
      try { localStorage.setItem(catalogPage.preferencesKey, catalogPreferences(next.searchParams).toString()); }
      catch { return; }
    }
  }, [catalogPage, request, sort, productId, newcomer, effectiveNewcomer, search, membershipKinds, selectedNonAi, membershipReady, startCursor, unfilteredCatalog, cursor]);
  useEffect(() => {
    const restore = () => {
      const value = readCatalogLocation(new URLSearchParams(window.location.search), catalogPage);
      pendingSearch.current = null;
      setSelectedProduct(value.product); setDraftProduct(value.product);
      setQuery(value.query); setSearch(value.query); setPlatform(value.platform); setSort(value.sort);
      setSelectedTags(value.tags); setDraftTags(new Set(value.tags)); setInvalidFilters(value.invalidFilters);
      setNewcomer(value.newcomer);
      setMembershipKinds(value.membershipKinds); setDraftMembershipKinds(value.membershipKinds);
      setCursor(value.cursor);
      setCatalogDetail(null); setFilterOpen(false);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [catalogPage]);
  const catalogQuery = useInfiniteQuery({
    queryKey: ['catalog', request, sort, startCursor],
    enabled: !productId && membershipReady,
    // platformFacets do not depend on the platform param (global navigation),
    // so keep the previous page rendered while a switched request loads.
    placeholderData: keepPreviousData,
    initialPageParam: startCursor || null,
    queryFn: ({ signal, pageParam }) => {
      const params = new URLSearchParams(request);
      params.set('limit', '20'); params.set('offerSort', sort === 'default' ? 'price' : sort);
      if (sort === 'price' || (catalogPage && sort === 'updated')) params.set('sort', sort);
      if (pageParam) params.set('cursor', pageParam);
      return fetchCatalog('/api/catalog?' + params, signal);
    },
    getNextPageParam: (lastPage, _pages, _lastParam, pageParams) => lastPage.nextCursor && !pageParams.includes(lastPage.nextCursor) ? lastPage.nextCursor : undefined,
  });
  useEffect(() => {
    if (pendingSearch.current !== search || productId || !membershipReady || catalogQuery.isFetching || catalogQuery.isPlaceholderData) return;
    const first = catalogQuery.data?.pages[0];
    if (!first && !catalogQuery.isError) return;
    pendingSearch.current = null;
    if (catalogQuery.isError) trackUsage('search');
    else trackUsage('search', { term: search, empty: (first.total ?? first.items.length) === 0 });
  }, [search, productId, membershipReady, catalogQuery.data, catalogQuery.isFetching, catalogQuery.isPlaceholderData, catalogQuery.isError]);
  const facetQuery = useQuery({
    queryKey: ['facets', request],
    enabled: !productId && filterOpen && membershipReady,
    queryFn: ({ signal }) => fetchCatalog('/api/catalog/facets?' + request, signal),
  });
  useCatalogRefresh(facetQuery.data, facetQuery.refetch, !productId && filterOpen);
  const data = useMemo(() => {
    const pages = catalogQuery.data?.pages || EMPTY_LIST;
    const last = pages.at(-1) || {};
    return { ...last, items: pages.flatMap(page => page.items || EMPTY_LIST),
      platformFacets: last.platformFacets || EMPTY_LIST };
  }, [catalogQuery.data]);
  const priceRevision = useCatalogRefresh(data, catalogQuery.refetch, !productId);
  useEffect(() => {
    if (!productId && listMeasured && catalogQuery.data && !scrollRestored.current && Number.isFinite(restorePosition)) {
      const frame = requestAnimationFrame(() => {
        scrollRestored.current = true;
        window.scrollTo(0, restorePosition);
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [productId, Boolean(catalogQuery.data), listMeasured, restorePosition]);
  const loading = catalogQuery.isFetching || !membershipReady;
  const error = catalogQuery.isError && !catalogQuery.isFetchNextPageError ? '商品加载失败' : '';
  const facetTags = facetQuery.data?.tagFacets || EMPTY_LIST;
  const facetLoading = filterOpen && (productsQuery.isPending || !membershipReady || facetQuery.isPending);
  const facetError = productsQuery.isError || facetQuery.isError ? '筛选条件加载失败' : '';
  const platforms = useMemo(() => ['全部', ...groupCatalogPlatforms([...data.platformFacets.filter(item => item !== '全部'), ...(platform === '全部' ? [] : [platform])])], [data.platformFacets, platform]);
  const allTags = useMemo(() => uniqueTags([facetTags, [...selectedTags].map(tag => JSON.parse(tag))]), [selectedTags, facetTags]);
  const queryMembership = membershipSearch(query, aiSearch, searchIdentity, teamSearch);
  const intentTags = aiSearch && membershipNegation.test(query) ? EMPTY_LIST : searchIntentTags(queryMembership.text);
  const hasRecognizedIntent = intentTags.length > 0 || searchMembership.kinds.length > 0;
  const selectedTagList = useMemo(() => allTags.filter(tag => selectedTags.has(tagKey(tag))), [allTags, selectedTags]);
  const activeTagLabels = useMemo(() => selectedTagList.map(displayTag), [selectedTagList]);
  const selectedMemberships = membershipSelections(effectiveKinds, productQuery.data?.identity);
  const selectedCount = selectedTags.size + Number(Boolean(selectedProduct)) + selectedMemberships.length;
  const draftProductData = products.find(item => item.id === draftProduct) || (draftProduct === selectedProduct ? productQuery.data : undefined);
  const showMembershipFilter = draftProduct ? draftProductData?.isAiMembership : matchedProducts.some(item => item.isAiMembership);
  const draftKinds = draftProductData?.isAiMembership === false ? EMPTY_LIST : draftMembershipKinds;
  const changeDraftProduct = id => {
    const selected = products.find(item => item.id === id);
    setDraftProduct(id);
    setDraftMembershipKinds(current => selected?.isAiMembership === false ? []
      : normalizeMembershipSelection(current, selected?.identity));
  };
  const draftRequest = catalogParams(searchMembership.text, platform, draftTags, draftProduct, newcomer, draftKinds).toString();
  const replacingCatalog = catalogQuery.isPlaceholderData || !membershipReady;
  const { SearchLayout = React.Fragment, ListHeader, EmptyResults, ItemExtra, itemHeading } = catalogPage ?? {};
  const conditionCount = intentTags.length + selectedCount;
  const showClearAll = ListHeader && conditionCount > 1;
  const visibleItems = useMemo(() => (catalogQuery.data?.pages ?? EMPTY_LIST).flatMap(page =>
    (page.items ?? EMPTY_LIST).flatMap(item => {
      const entry = group => ({ item, group, key: `${item.id}:${group?.kind || 'standard'}`, hasListHeader: Boolean(ListHeader),
        heading: itemHeading?.(item, group, formatStandardName(item.name)),
        extra: ItemExtra && <ItemExtra page={page} item={item} group={group} request={request} /> });
      if (!item.isAiMembership && !item.membershipGroups) {
        if (item.offers?.length && !item.offers.some(currentInventory)) return [];
        return [entry(null)];
      }
      const groups = (item.membershipGroups || EMPTY_LIST).filter(group => (group.offers || EMPTY_LIST).some(currentInventory));
      return groups.filter(group => group.kind !== 'unclassified').map(entry);
    })),
  [catalogQuery.data, priceRevision, ListHeader, ItemExtra, itemHeading, request]);
  const clearFilters = () => { if (selectedCount) { setSelectedTags(new Set()); setSelectedProduct(''); setMembershipKinds([]); if (searchMembership.kinds.length) changeSearch(searchMembership.text); trackUsage('filter'); } setDraftTags(new Set()); setDraftProduct(''); setDraftMembershipKinds([]); };
  const clearIntents = () => setQuery(parseCatalogSearch(queryMembership.text).text);
  const clearConditions = () => {
    clearFilters();
    if (intentTags.length) clearIntents();
  };
  const editSearch = () => {
    searchInput.current.focus();
    searchInput.current.select();
  };
  const applyFilters = () => {
    if (!equalTags(selectedTags, draftTags) || selectedProduct !== draftProduct || membershipKinds.join() !== draftKinds.join()) {
      setSelectedTags(new Set(draftTags)); setSelectedProduct(draftProduct); setMembershipKinds(draftKinds);
      if (draftKinds.length) setNewcomer(false);
      if (searchMembership.kinds.length) { setQuery(searchMembership.text); setSearch(searchMembership.text); }
      trackUsage('filter');
    }
    setFilterOpen(false);
  };
  const changeSort = value => { setSort(value); trackUsage('filter', undefined, { control: 'sort', sort: value }); };
  const changeNewcomer = enabled => {
    setNewcomer(enabled); setComparison([]);
    if (enabled) { setMembershipKinds([]); setDraftMembershipKinds([]); setQuery(searchMembership.text); setSearch(searchMembership.text); }
    trackUsage('filter');
  };
  const loadNextPage = useCallback(() => {
    if (!replacingCatalog && !catalogQuery.isFetching && catalogQuery.hasNextPage && !catalogQuery.isError) void catalogQuery.fetchNextPage({ cancelRefetch: false });
  }, [replacingCatalog, catalogQuery.isFetching, catalogQuery.hasNextPage, catalogQuery.isError, catalogQuery.fetchNextPage]);
  const lastPageHasVisibleItems = useMemo(() => {
    const page = catalogQuery.data?.pages.at(-1);
    return Boolean(page?.items?.some(item => !item.isAiMembership && !item.membershipGroups
      ? !item.offers?.length || item.offers.some(currentInventory)
      : item.membershipGroups?.some(group => group.kind !== 'unclassified' && group.offers?.some(currentInventory))));
  }, [catalogQuery.data]);
  useEffect(() => {
    if (catalogQuery.data && !catalogQuery.isPlaceholderData && !catalogQuery.isFetching && !catalogQuery.isError
      && catalogQuery.hasNextPage && !lastPageHasVisibleItems) loadNextPage();
  }, [catalogQuery.data, catalogQuery.isPlaceholderData, catalogQuery.isFetching, catalogQuery.isError,
    catalogQuery.hasNextPage, lastPageHasVisibleItems, loadNextPage]);
  const openDetail = useCallback((item, kind, detailMembershipKinds = []) => {
    const key = `${request}:${sort}:${item.id}:${kind}:${detailMembershipKinds.join(',')}`;
    const params = new URLSearchParams(request);
    params.set('offerSort', sort === 'default' ? 'price' : sort);
    params.set('newcomer', String(effectiveNewcomer && !detailMembershipKinds.length));
    params.delete('membershipKind');
    for (const membershipKind of detailMembershipKinds) params.append('membershipKind', membershipKind);
    setCatalogDetail({ kind, item, membershipKind: detailMembershipKinds[0], query: params.toString(), key });
    trackProduct('product_detail', item, detailMembershipKinds[0], { entry:'catalog', control:kind === 'shops' ? 'shop_list' : 'quote_list', standardProductId:item.id, feature:detailMembershipKinds[0] });
  }, [request, effectiveNewcomer, sort]);
  const toggleComparison = useCallback((offer, item, context) => {
    const selected = comparison.some(entry => offerIdentity(entry.offer) === offerIdentity(offer));
    if (!selected && comparison.length >= 3) return;
    recordBehavior(selected ? 'compare_remove' : 'compare_add', context ?? quoteContext('compare', item.id, offer));
    setComparison(selected ? comparison.filter(entry => offerIdentity(entry.offer) !== offerIdentity(offer)) : [...comparison, { offer, item }]);
  }, [comparison]);
  const openComparison = () => { recordBehavior('compare_open'); setComparisonOpen(true); };
  useEffect(() => { if (comparison.length < (productId ? 2 : 1)) setComparisonOpen(false); }, [comparison.length, productId]);
  const report = useCallback(offer => { recordBehavior('click', { control:'report' }); setReportOffer(offer); setReportError(''); }, []);
  const refreshCatalog = () => { void queryClient.resetQueries(); };

  const showToast = (message) => {
    setToast(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 3200);
  };

  const submitReport = async (event) => {
    event.preventDefault();
    if (!reportOffer) return;
    const formData = new FormData(event.currentTarget);
    setReportError(''); setSubmittingReport(true);
    try {
      const response = await fetch('/api/product-reports', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productId: String(reportOffer.productId), reason: formData.get('reason'), details: formData.get('details') }) });
      if (!response.ok) throw new Error('report failed');
      setReportOffer(null);
      showToast('举报已提交，我们会核查此报价');
      trackUsage('report_submit', undefined, { control:'report' });
    } catch { recordBehavior('failure', { control:'report' }); setReportError('提交失败，请稍后重试'); } finally { setSubmittingReport(false); }
  };

  const productDetail = useMemo(() => productQuery.data ? { item: productQuery.data, kind: 'offers', membershipKind, query: '' } : null, [productQuery.data, membershipKind]);
  const selectedProductName = formatStandardName(productQuery.data?.name || data.items.find(item => item.id === selectedProduct)?.name || '已选商品');
  const clearSelectedProduct = () => {
    setSelectedProduct(''); setDraftProduct('');
    setMembershipKinds(current => normalizeMembershipSelection(current, undefined));
    setDraftMembershipKinds(current => normalizeMembershipSelection(current, undefined));
  };
  const changeSearch = value => { setQuery(value); if (selectedProduct) clearSelectedProduct(); else { setSelectedProduct(''); setDraftProduct(''); } };
  const changePlatform = value => {
    setPlatformPickerOpen(false);
    if (value === platform) return;
    setPlatform(value); setSelectedProduct(''); setDraftProduct(''); setMembershipKinds([]); setDraftMembershipKinds([]); trackUsage('filter', undefined, { control: 'platform' });
    window.scrollTo(0, 0);
  };
  const platformLabel = platform === '全部' ? '全部平台' : displayPlatform(platform);

  return (
    <main className={`public-layout compact-catalog${productId ? ' product-detail-layout' : ''}`}>
      {!productId ? <>
      <h1 className="catalog-heading">本站商品报价与来源</h1>
      {!catalogPage && <header ref={brandHeader} className="site-header community-header">
        <div className="brand-block"><div className="public-brand-row"><Brand /><CatalogCoverage data={coverageQuery.data} /></div></div>
        <div className="public-header-actions">
          <span className="community-links">
            <a className="community-trigger mcp-access-link" href="/mcp" aria-label="Skill / MCP 接入" title="Skill / MCP 接入">
              {/* Official symbol geometry: modelcontextprotocol/modelcontextprotocol docs/favicon.svg. */}
              <svg width="24" height="24" viewBox="0 0 180 180" fill="none" stroke="currentColor" strokeWidth="11.0667" strokeLinecap="round" aria-hidden="true" focusable="false">
                <path d="M23.5996 85.2532L86.2021 22.6507C94.8457 14.0071 108.86 14.0071 117.503 22.6507C126.147 31.2942 126.147 45.3083 117.503 53.9519L70.2254 101.23" />
                <path d="M70.8789 100.578L117.504 53.952C126.148 45.3083 140.163 45.3083 148.806 53.952L149.132 54.278C157.776 62.9216 157.776 76.9357 149.132 85.5792L92.5139 142.198C89.6327 145.079 89.6327 149.75 92.5139 152.631L104.14 164.257" />
                <path d="M101.853 38.3013L55.553 84.6011C46.9094 93.2447 46.9094 107.258 55.553 115.902C64.1966 124.546 78.2106 124.546 86.8543 115.902L133.154 69.6025" />
              </svg>
            </a>
            <a className="community-trigger" href="/tools" aria-label="检测工具">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                <path d="M14.7 6.3a5 5 0 0 0-6.4 6.4L3 18a2.1 2.1 0 0 0 3 3l5.3-5.3a5 5 0 0 0 6.4-6.4L14 13l-3-3Z" />
              </svg>
            </a>
            {assistantEnabled && <a className="community-trigger" href="/assistant" aria-label="导购助手">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true" focusable="false">
                <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" /><path d="M7 9h10M7 13h6" />
              </svg>
            </a>}
            <CommunityLinks communityOpen={communityOpen} onCommunityOpen={() => setCommunityOpen(true)} />
          </span>
          <span className="official-reference-slot" ref={referenceRef} />
          <button type="button" className="submit-shop-button" onClick={() => setShopDialogOpen(true)}>提交商铺</button>
        </div>
        <div className="catalog-notice">
          <span>本站不参与交易<span aria-hidden="true"> · </span></span>
          <button type="button" className="catalog-disclaimer-trigger" aria-haspopup="dialog" aria-expanded={disclaimerOpen} aria-controls="catalog-disclaimer-dialog" onClick={() => setDisclaimerOpen(true)}>免责声明</button>
          <span aria-hidden="true">·</span>
          <PurchaseGuideLink>选购指南 →</PurchaseGuideLink>
        </div>
      </header>}
      <div ref={catalogToolbar} className="catalog-sticky-header">
      <section className="search-panel" aria-label="搜索和筛选">
        <div className="catalog-search-row">
        {!brandVisible ? <a className="catalog-home-link" href="/" aria-label="返回首页"><img src={logoUrl} width="28" height="28" alt="" aria-hidden="true" /></a> : null}
        <SearchLayout>
          <label className="search-field"><span aria-hidden="true">⌕</span><input ref={searchInput} aria-label="搜索商品" value={query} maxLength={500} placeholder={catalogPage && !desktopFilters ? '搜索商品' : '搜索商品，如 Plus、Claude'} autoComplete="off" onChange={(event) => changeSearch(event.target.value)}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onKeyDown={event => { if (event.key === 'Enter' && !composing && !event.nativeEvent.isComposing && query.trim() !== search) submitSearch(query.trim()); }} />{query ? <button type="button" className="text-button" aria-label="清除搜索" onClick={() => changeSearch('')}>×</button> : null}</label>
          {catalogPage?.manualRefresh !== false && <button type="button" className={`icon-button ${loading ? 'is-refreshing' : ''}`} title={loading ? '正在刷新价格' : '刷新价格'} aria-label={loading ? '正在刷新价格' : '刷新价格'} aria-busy={loading} onClick={refreshCatalog}><span className="refresh-icon" aria-hidden="true">↻</span></button>}
        </SearchLayout>
        </div>
        <div className="catalog-toolbar" role="group" aria-label="平台与排序">
          {desktopFilters ? <div className="platform-tabs" role="group" aria-label="商品平台">{platforms.map((item) => <button key={item} type="button" aria-pressed={item === platform} className={item === platform ? 'active' : ''} onClick={() => changePlatform(item)}>{displayPlatform(item)}</button>)}</div>
            : <button type="button" className={`platform-picker-trigger${platform !== '全部' ? ' has-selection' : ''}`} aria-label={`选择平台：${platformLabel}`} aria-haspopup="dialog" aria-expanded={platformPickerOpen} aria-controls="catalog-platform-picker" onClick={() => setPlatformPickerOpen(true)}><span>{platformLabel}</span><span className="filter-chevron" aria-hidden="true" /></button>}
          <div className="catalog-actions">
            {!catalogPage && <label className="catalog-newcomer-toggle"><input type="checkbox" role="switch" aria-label="新手" checked={effectiveNewcomer} onChange={event => changeNewcomer(event.target.checked)} /><span>新手</span></label>}
            <label className="sort-control"><select value={sort} onChange={event => changeSort(event.target.value)} aria-label="商品排序" title={sort === 'sales' ? '按商品公示销量排序' : undefined}><option value="default">默认顺序</option><option value="price">起价最低</option><option value="sales">销量优先</option><option value="updated">最近更新</option></select></label>
            <button type="button" className={`filter-open-button ${selectedCount ? 'has-selection' : ''}`} aria-busy={facetLoading} aria-expanded={filterOpen && !facetLoading} aria-controls="catalog-purchase-filters" onClick={() => { if (filterOpen) setFilterOpen(false); else { setDraftTags(new Set(selectedTags)); setDraftProduct(selectedProduct); setDraftMembershipKinds(effectiveKinds); setFilterOpen(true); } }}>筛选{selectedCount ? `（${selectedCount}）` : ''}<span className="filter-chevron" aria-hidden="true" /></button>
          </div>
        </div>
      </section>
      </div>
      </> : null}
      {productId ? <div className="product-page-content">
        {invalidFeature || invalidProductPage || productQuery.isPending || productQuery.isError ? <header className="product-page-heading"><a className="product-back-link" href={window.history.state?.catalogUrl || '/'} onClick={returnToCatalog}>返回</a><span className="official-reference-slot" ref={referenceRef} /></header> : null}
        {invalidFeature || invalidProductPage ? <section className="product-route-state" role="alert"><h1>{invalidFeature ? '商品特性不存在' : '商品分页不存在'}</h1></section> : productQuery.isPending ? <CatalogSkeleton /> : productQuery.isError ? <section className="product-route-state" role="alert"><h1>{productQuery.error?.status === 404 ? '商品不存在或已下架' : '商品暂时无法加载'}</h1>{productQuery.error?.status !== 404 ? <button type="button" className="primary-button" onClick={() => productQuery.refetch()}>重试</button> : null}</section> : productDetail && !productQuery.data.mergedIntoId ? <>
          <CatalogDetailDialog key={productId} standalone desktop={desktopFilters} detail={productDetail} onOfferDetails={openOfferDetails} comparison={comparison} onCompare={toggleComparison} onOpenComparison={openComparison} referenceRef={referenceRef} onProductLoaded={setLoadedProductId} />
        </> : null}
      </div> : <>
      {!desktopFilters && platformPickerOpen ? <ModalDialog open id="catalog-platform-picker" className="platform-picker-dialog" aria-labelledby="platform-picker-title" onClose={() => setPlatformPickerOpen(false)}>
        <div className="dialog-header"><h2 id="platform-picker-title">选择平台</h2><button type="button" aria-label="关闭平台选择" onClick={() => setPlatformPickerOpen(false)}>×</button></div>
        <div className="platform-picker-options" role="group" aria-label="商品平台">{platforms.map(item => <button key={item} type="button" aria-pressed={item === platform} onClick={() => changePlatform(item)}><span>{item === '全部' ? '全部平台' : displayPlatform(item)}</span><span aria-hidden="true">{item === platform ? '✓' : ''}</span></button>)}</div>
      </ModalDialog> : null}
      {invalidFilters && <p role="alert">部分旧筛选条件已失效，请重新选择。<button type="button" className="text-button" onClick={() => setInvalidFilters(false)}>知道了</button></p>}
      {facetLoading && <span className="filter-loading-status" role="status">正在加载筛选条件…</span>}
      <FilterPanel open={filterOpen && !facetLoading} inline={desktopFilters} covered={Boolean(platformPickerOpen || catalogDetail || reportOffer || shopDialogOpen || communityOpen || comparisonOpen || disclaimerOpen)} tags={allTags} loading={facetLoading} error={facetError} onRetry={() => { if (productsQuery.isError) productsQuery.refetch(); if (facetQuery.isError) facetQuery.refetch(); }} draftTags={draftTags} draftProduct={draftProduct} extraCount={membershipSelections(draftKinds, draftProductData?.identity).length} onChangeTags={setDraftTags} onClear={() => { setDraftTags(new Set()); setDraftProduct(''); setDraftMembershipKinds([]); }} onClose={() => setFilterOpen(false)} onApply={applyFilters}
        preview={filterOpen && membershipReady ? <FilterCount params={draftRequest} enabled={draftRequest !== request} current={draftRequest === request && catalogQuery.data && !catalogQuery.isPlaceholderData ? data : undefined} /> : null}>
        {products.length || draftProduct ? <SearchFilterRow single label="标准商品" options={products.filter(item => platform === '全部' || normalizeCatalogPlatform(item.platform || '') === platform).map(item => ({ key: item.id, label: membershipName(item), keywords: item.identityNames?.join(' ') }))} selected={draftProduct ? [{ key: draftProduct, label: draftProductData ? membershipName(draftProductData) : selectedProductName }] : []} onClear={() => changeDraftProduct('')} onRemove={() => changeDraftProduct('')} onChoose={changeDraftProduct} /> : null}
        {showMembershipFilter ? <MembershipFilter identity={draftProductData?.identity} value={draftKinds} onChange={setDraftMembershipKinds} /> : null}
      </FilterPanel>
      <div className="catalog-scroll">
        {conditionCount > 0 && <div className="catalog-conditions">
          {intentTags.length > 0 && <div className="intent-chips" aria-label="已识别购买条件">
            {intentTags.map(tag => <button type="button" key={tagKey(tag)} aria-label={`移除${displayPurchaseValue(tag)}`} onClick={() => setQuery(removeSearchIntent(query, tag))}>{displayPurchaseValue(tag)} <span aria-hidden="true">×</span></button>)}
            {!ListHeader && <button type="button" className="intent-clear" onClick={clearIntents}>清除已识别条件</button>}
          </div>}
          {selectedCount > 0 && <div className="selected-filters" aria-label="已选筛选条件">
            {selectedProduct && <button type="button" onClick={() => { clearSelectedProduct(); trackUsage('filter'); }}>{selectedProductName} ×</button>}
            {selectedMemberships.map(({ kind, kinds }) => <button type="button" key={kind} onClick={() => {
              const next = effectiveKinds.filter(value => !kinds.includes(value)); setMembershipKinds(next); setDraftMembershipKinds(next);
              if (searchMembership.kinds.length) { setQuery(searchMembership.text); setSearch(searchMembership.text); }
            }}>AI会员：{membershipKindLabel(kind, productQuery.data?.identity)} ×</button>)}
            {selectedTagList.map(tag => <button type="button" key={tagKey(tag)} onClick={() => { const next = new Set(selectedTags); next.delete(tagKey(tag)); setSelectedTags(next); setDraftTags(next); trackUsage('filter'); }}>{minimumDaysDimension(tag.name) ? `${TAG_LABELS[minimumDaysDimension(tag.name)]}至少 ${tag.value} 天` : displayPurchaseTagText(tag, displayPurchaseValue(tag))} ×</button>)}
            {!ListHeader && <button type="button" className="clear-filter-button" onClick={clearFilters}>清除全部</button>}
          </div>}
          {showClearAll && <button type="button" className="text-button" onClick={clearConditions}>清除全部</button>}
        </div>}
        {error ? <div className="catalog-error" role="alert"><span>{error}</span><button type="button" onClick={() => catalogQuery.refetch()}>重新加载</button></div> : null}
        {loading && !visibleItems.length ? <CatalogSkeleton /> : null}
        {ListHeader && visibleItems.length > 0 && <ListHeader sort={sort} onSort={changeSort} />}
        <section id="catalog-quotes" className="catalog" aria-label="商品列表" aria-busy={loading} inert={replacingCatalog || undefined}><CatalogList toolbar={catalogToolbar} offerSort={sort} items={visibleItems} priceRevision={priceRevision} onHeightChanged={onHeightChanged} activeTagLabels={activeTagLabels} onOpenDetail={openDetail} onOfferDetails={openOfferDetails} onEndReached={loadNextPage} comparison={comparison} onCompare={toggleComparison} newcomer={effectiveNewcomer} factLimit={desktopFilters ? 2 : 1} /></section>
        {catalogQuery.isFetchingNextPage ? <p className="catalog-infinite-end catalog-loading-more" role="status" aria-label="正在加载更多商品"><span className="catalog-loading-spinner" aria-hidden="true" />正在为你加载更多商品…</p> : null}
        {catalogQuery.isFetchNextPageError ? <div className="catalog-error" role="alert"><span>更多商品暂时没能加载出来</span><button type="button" onClick={() => catalogQuery.fetchNextPage()}>重试加载</button></div> : null}
        {!catalogQuery.hasNextPage && !catalogQuery.isFetching && visibleItems.length ? <p className="catalog-infinite-end">已经到底啦，当前符合条件的商品都在这里了。</p> : null}
        {!visibleItems.length && !loading && !error && !catalogQuery.isFetchNextPageError && (
          EmptyResults ? <EmptyResults query={query.trim()} editSearch={editSearch} clearConditions={conditionCount ? clearConditions : undefined} /> :
          <section className="empty-state">
            <strong>{hasRecognizedIntent || selectedCount ? '没有同时满足这些条件的报价' : '还没有匹配结果'}</strong>
            <span>{hasRecognizedIntent ? '可以移除一个条件，或换个关键词继续找。' : selectedCount ? '清除部分筛选，或换个关键词试试。' : '试试其他关键词或商品平台。'}</span>
            {!showClearAll && (hasRecognizedIntent ? <button type="button" className="primary-button" onClick={clearIntents}>清除已识别条件</button> : selectedCount ? <button type="button" className="primary-button" onClick={clearFilters}>清除筛选</button> : null)}
          </section>
        )}
      </div>
      </>}
      {toast ? <div className="catalog-toast" role="status" aria-live="polite">{toast}</div> : null}
      {comparison.length ? <div className="comparison-bar" role="region" aria-label="已选报价">
        {productId && <><strong aria-live="polite">已选 {comparison.length} / 3</strong><div className="comparison-picks">
          {comparison.map(({ offer, item }) => <button className="comparison-remove" type="button" key={offerIdentity(offer)} aria-label={`取消对比 ${offer.shop || ''} ${offerTitle(offer, item)}`} onClick={() => toggleComparison(offer, item)}>
            <span>{offer.shop || offerTitle(offer, item)}</span> ×
          </button>)}
        </div></>}
        <button type="button" className="text-button" onClick={() => { recordBehavior('compare_clear'); setComparison([]); }}>清空</button>
        <button type="button" className="primary-button" disabled={Boolean(productId) && comparison.length < 2} onClick={openComparison}>{productId ? comparison.length < 2 ? '再选一条' : '开始对比' : `对比（${comparison.length}）`}</button>
      </div> : null}
      {catalogDetail ? <CatalogDetailDialog key={catalogDetail.key} desktop={desktopFilters} detail={catalogDetail} onClose={() => setCatalogDetail(null)} onOfferDetails={openOfferDetails} comparison={comparison} onCompare={toggleComparison} onOpenComparison={openComparison} /> : null}
      {comparisonOpen && comparison.length ? <OfferComparison onOfferDetails={openOfferDetails} entries={comparison} onRemove={toggleComparison} onClose={() => { recordBehavior('compare_close'); setComparisonOpen(false); }} /> : null}
      {offerDetails ? <OfferTagDetails formatValue={displayPurchaseValue} {...offerDetails} onClose={() => setOfferDetails(null)} onReport={report}>
        {productId && <OfferPrice offer={offerDetails.offer} className="detail-payment" />}
      </OfferTagDetails> : null}
      {reportOffer ? <ModalDialog open className="report-dialog" aria-labelledby="report-dialog-title" onClose={() => { if (!submittingReport) setReportOffer(null); }}><form onSubmit={submitReport}><div className="dialog-header"><h2 id="report-dialog-title">举报此报价</h2><button type="button" aria-label="关闭举报" disabled={submittingReport} onClick={() => setReportOffer(null)}>×</button></div><p className="report-product-name">{reportOffer.name} · {reportOffer.shop}</p><label>举报原因<select name="reason" required defaultValue=""><option value="" disabled>请选择原因</option><option value="price_mismatch">价格或库存与商家页面不符</option><option value="invalid_link">商品链接失效</option><option value="misleading">商品描述有误导</option><option value="unsafe">疑似欺诈或违规商品</option><option value="other">其他问题</option></select></label><label>补充说明<textarea name="details" rows="4" maxLength="1000" placeholder="可填写实际价格、问题位置等信息" /></label><p className="report-help">本站会核查举报；下单前请以商家页面的实际信息为准。</p>{reportError ? <p className="report-error" role="alert">{reportError}</p> : null}<div className="report-dialog-actions"><button type="button" className="text-button" disabled={submittingReport} onClick={() => setReportOffer(null)}>取消</button><button type="submit" className="primary-button" disabled={submittingReport}>{submittingReport ? '提交中…' : '提交举报'}</button></div></form></ModalDialog> : null}
      {communityOpen && <CommunityDialog onClose={() => setCommunityOpen(false)} />}
      {disclaimerOpen && <DisclaimerDialog onClose={() => setDisclaimerOpen(false)} />}
      {shopDialogOpen && <ShopSubmissionDialog onClose={() => setShopDialogOpen(false)} onSuccess={() => { setShopDialogOpen(false); showToast('已提交审核'); }} />}
    </main>
  );
}


export default function PublicPage({ catalogPage, productId, membershipKind, invalidProductRoute = false, onPlatformChange, onProductChange, assistantEnabled = false, referenceRef }) {
  const previousProductId = useRef(productId);
  const restoreCatalogScroll = !productId && Boolean(previousProductId.current);
  useEffect(() => { previousProductId.current = productId; }, [productId]);
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: {
    staleTime: 5_000, gcTime: 300_000, retry: false, refetchOnWindowFocus: false,
  } } }));
  useEffect(() => () => client.clear(), [client]);
  return <QueryClientProvider client={client}><PublicCatalog catalogPage={catalogPage} key={productId ? `${productId}:${membershipKind || ''}:${invalidProductRoute}` : 'catalog'} productId={productId} membershipKind={membershipKind} invalidProductRoute={invalidProductRoute} onPlatformChange={onPlatformChange} onProductChange={onProductChange} assistantEnabled={assistantEnabled} referenceRef={referenceRef} restoreCatalogScroll={restoreCatalogScroll} /></QueryClientProvider>;
}
