import { buildSourceEvidence, captureRatingText, rawProductContent, publicSoldCount, settlementEvidence } from './source-evidence.js';
import { isDeepStrictEqual } from 'node:util';
import { collectSettlements, minimumPurchaseQuantity, settlementJson, settlementCents, SettlementUnavailableError, SettlementDeferredError } from './settlement.js';
import { specificationText } from '../products/product-spec.js';
import { parse } from 'parse5';
import { usdPerCnyRate, usdToCny } from './exchange-rate.js';
import { estimateSettlement } from './settlement-estimate.js';

export const id = 'acg-faka';
const PAGE_SIZE = 12, MAX_PAGES = 1000;
const fail = message => { throw new Error(`${id} goods API: ${message}`); };
const unavailable = () => { throw Object.assign(new Error(`${id} goods API: product unavailable`), { name: 'ProductUnavailableError' }); };
const isUnavailable = payload => payload?.code === 0 && ['商品不存在', '商品已下架', '商品已经下架', '该商品暂未上架'].includes(payload.msg);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const estimatedGuestShop = url => { try { return new URL(url).origin === 'https://shopcardai.click'; } catch { return false; } };
const productId = value => Number.isSafeInteger(value) && value > 0;
const price = value => {
  const text = ['string', 'number'].includes(typeof value) ? String(value).trim() : '';
  if (!/^\d+(?:\.\d+)?$/.test(text) || !Number.isFinite(Number(text))) fail('invalid price');
  return text;
};

function configurationVariables(script) {
  let rest = script.trim();
  if (!/^(?:setVar\s*\(|window\s*\.\s*_data_var\s*[.=])/.test(rest)) return [];
  if (!/\bsetVar\s*\(\s*(["'])(?:CURRENCY|CAT_ID)\1\s*,|\bwindow\s*\.\s*_data_var\s*\.\s*(?:CURRENCY|CAT_ID)\s*=/.test(rest)) return [];
  rest = rest.replace(/^window\s*\.\s*_data_var\s*=\s*window\s*\.\s*_data_var\s*\|\|\s*\{\}\s*;\s*/, '');
  const variables = [];
  // Accept only whole data-only blocks; quoted punctuation is data, never another declaration.
  while (rest) {
    const call = rest.match(/^setVar\s*\(\s*(["'])([A-Z_]+)\1\s*,\s*((?:"(?:[^"\\]|\\.)*"|[^";])+?)\s*\)\s*(?:;|$)/);
    const assignment = call ? null : rest.match(/^window\s*\.\s*_data_var\s*\.\s*([A-Z_]+)\s*=\s*((?:"(?:[^"\\]|\\.)*"|[^";])+?)\s*(?:;|$)/);
    if (!call && !assignment) fail('invalid currency configuration');
    let value;
    try { value = JSON.parse(call ? call[3] : assignment[2]); } catch { fail('invalid currency configuration'); }
    variables.push({ key: call ? call[2] : assignment[1], value });
    rest = rest.slice((call ?? assignment)[0].length).trim();
  }
  return variables;
}

function pageCurrency(html) {
  const document = parse(html, { sourceCodeLocationInfo: true });
  if (!document.childNodes.find(node => node.tagName === 'html')?.sourceCodeLocation?.endTag) fail('incomplete currency page');
  const scripts = node => node.tagName === 'script'
    ? [node]
    : (node.childNodes ?? []).flatMap(scripts);
  const nodes = scripts(document).filter(node => {
    const attrs = Object.fromEntries((node.attrs ?? []).map(attr => [attr.name, attr.value]));
    const type = (attrs.type ?? (attrs.language ? `text/${attrs.language}` : '')).trim().toLowerCase();
    return node.namespaceURI === 'http://www.w3.org/1999/xhtml' && !Object.hasOwn(attrs, 'nomodule')
      && ['', 'text/javascript', 'application/javascript'].includes(type);
  });
  const variables = nodes.filter(node => !node.attrs?.some(attr => attr.name === 'src'))
    .flatMap(node => configurationVariables(node.childNodes?.map(child => child.value ?? '').join('') ?? ''));
  const declarations = variables.filter(variable => variable.key === 'CURRENCY');
  if (!declarations.length) {
    // Only the pre-multicurrency ACG shell proves legacy CNY; arbitrary HTML does not.
    const legacy = nodes.some(node => node.attrs?.some(attr => {
      if (attr.name !== 'src' || !/^(?:https:\/\/yiciyuan\.hk\.static\.haocunai\.cn)?\/assets\/common\/js\/ready(?:\.language-layout-20261103-v2)?\.js\?/.test(attr.value)) return false;
      const versions = new URL(attr.value, 'https://acg.invalid').searchParams.getAll('v');
      return versions.length === 1 && /^3\.[0-6]\.\d+(?:\.\d+)*$/.test(versions[0]);
    }))
      && variables.some(variable => variable.key === 'CAT_ID' && Number.isSafeInteger(variable.value) && variable.value >= 0);
    return legacy ? 'CNY' : undefined;
  }
  if (declarations.length !== 1) fail('conflicting currency');
  const config = declarations[0].value;
  if (!['CNY', 'USD'].includes(config?.code)) fail('unsupported currency');
  return config.code;
}

async function readCurrency(shop, fetchImpl, options = {}, itemId) {
  const readPage = async path => {
    options.signal?.throwIfAborted();
    const response = await fetchImpl(new URL(path, shop.url).href, {
      headers: { accept: 'text/html' }, ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) fail(`currency HTTP ${response.status}`);
    const html = await response.text();
    options.signal?.throwIfAborted();
    return html;
  };
  const html = await readPage('/');
  let currency = pageCurrency(html);
  if (!currency && /^[1-9]\d*$/.test(String(itemId))) currency = pageCurrency(await readPage(`/item/${itemId}`));
  if (!currency) fail('missing currency');
  return { currency, html };
}

async function readPricing(shop, fetchImpl, options, itemId) {
  const page = await readCurrency(shop, fetchImpl, options, itemId);
  return { ...page, rate: page.currency === 'USD' ? await usdPerCnyRate(fetchImpl, options.signal, options.cnyPerUsd) : undefined };
}

async function read(shop, path, fetchImpl, options, form) {
  options.signal?.throwIfAborted();
  const response = await fetchImpl(new URL(path, shop.url).href, {
    headers: { accept: 'application/json', ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    ...(options.signal ? { signal: options.signal } : {}),
    ...(form ? { method: 'POST', body: form.toString() } : {}),
  });
  if (!response.ok) fail(`HTTP ${response.status}`);
  const payload = await response.json();
  options.signal?.throwIfAborted();
  if ((path.startsWith('/user/api/index/commodityDetail?') || ['/user/api/index/stock', '/user/api/index/valuation'].includes(path))
    && isUnavailable(payload)) unavailable();
  // 附带原始 payload: 调用方需区分"规格级不存在"与真异常(见 normalize)
  if (payload?.code !== 200) throw Object.assign(new Error(`${id} goods API: invalid response`), { payload });
  return payload;
}

async function page(shop, current, fetchImpl, options) {
  const payload = await read(shop, `/user/api/index/commodity?page=${current}&limit=${PAGE_SIZE}`, fetchImpl, options);
  if (!Array.isArray(payload.data) || !Number.isSafeInteger(payload.total) || payload.total < 0
    || payload.total > PAGE_SIZE * MAX_PAGES
    || payload.data.length > Math.min(PAGE_SIZE, Math.max(0, payload.total - (current - 1) * PAGE_SIZE))) fail('invalid pagination');
  for (const item of payload.data) {
    if (!productId(item?.id) || typeof item.name !== 'string' || !item.name.trim() || ![0, 1].includes(item.status)) fail('invalid product');
  }
  if (new Set(payload.data.map(item => item.id)).size !== payload.data.length) fail('duplicate product ID');
  return payload;
}

function validateListings(payload, limit) {
  if (!Array.isArray(payload?.data) || payload.data.length > limit) fail('invalid pagination');
  for (const item of payload.data) {
    if (!productId(item?.id) || typeof item.name !== 'string' || !item.name.trim() || ![0, 1].includes(item.status)) fail('invalid product');
  }
  if (new Set(payload.data.map(item => item.id)).size !== payload.data.length) fail('duplicate product ID');
  return payload;
}

async function categoryPage(shop, categoryId, current, fetchImpl, options, limit = PAGE_SIZE) {
  const query = `categoryId=${categoryId}&page=${current}&limit=${limit}`;
  return validateListings(await read(shop, `/user/api/index/commodity?${query}`, fetchImpl, options), limit);
}

// A successful discovery with no populated categories uses the flat listing.
async function discoverListings(shop, fetchImpl, options) {
  const collected = new Map();
  const payload = await read(shop, '/user/api/index/data', fetchImpl, options);
  if (!Array.isArray(payload.data) || payload.data.some(cat => (!productId(cat?.id) && cat?.id !== 'recommend')
    || !Number.isSafeInteger(cat?.commodity_count) || cat.commodity_count < 0 || cat.commodity_count > PAGE_SIZE * MAX_PAGES)
    || new Set(payload.data.map(cat => cat.id)).size !== payload.data.length) fail('invalid categories');
  const active = payload.data.filter(cat => cat.commodity_count > 0);
  const categories = active.length, categoryClaims = active.reduce((sum, cat) => sum + cat.commodity_count, 0);
  let flatTotal = null, duplicates = 0;
  let partial = false;
  for (const cat of active) {
    let categoryItems = new Map();
    let pageTotal, validTotals = true;
    for (let current = 1; current <= Math.ceil(cat.commodity_count / PAGE_SIZE); current++) {
      const batch = await categoryPage(shop, cat.id, current, fetchImpl, options);
      const offset = (current - 1) * PAGE_SIZE;
      const expected = Math.min(PAGE_SIZE, cat.commodity_count - offset);
      if (batch.data.length > expected) fail('invalid pagination');
      if (current === 1) pageTotal = batch.total;
      if (!Number.isSafeInteger(batch.total) || batch.total < 0 || batch.total > cat.commodity_count
        || batch.total !== pageTotal || batch.data.length > Math.max(0, batch.total - offset)) validTotals = false;
      if (batch.data.some(item => categoryItems.has(item.id))) {
        if (!validTotals || pageTotal !== cat.commodity_count || pageTotal > 100) fail('duplicate product ID');
        const whole = await categoryPage(shop, cat.id, 1, fetchImpl, options, pageTotal);
        const verified = new Map(whole.data.map(item => [item.id, item]));
        if (whole.total !== pageTotal || verified.size !== pageTotal || [...categoryItems.values(), ...batch.data]
          .some(item => verified.get(item.id)?.status !== item.status)) fail('inconsistent category snapshot');
        categoryItems = verified;
        break;
      }
      for (const item of batch.data) categoryItems.set(item.id, item);
    }
    if (categoryItems.size !== cat.commodity_count) {
      if (!options.onPartialList || !validTotals) fail('incomplete category pagination');
      partial = true;
    }
    for (const item of categoryItems.values()) {
      const existing = collected.get(item.id);
      if (existing) {
        if (existing.status !== item.status) fail('conflicting product status');
        duplicates++;
      } else collected.set(item.id, item);
    }
  }
  if (!active.length) {
    for (let current = 1; current <= MAX_PAGES; current++) {
      const batch = await page(shop, current, fetchImpl, options);
      if (flatTotal !== null && batch.total !== flatTotal) fail('pagination changed during crawl');
      flatTotal = batch.total;
      for (const item of batch.data) {
        if (collected.has(item.id)) fail('duplicate product ID');
        collected.set(item.id, item);
      }
      if (collected.size > flatTotal) fail('invalid pagination');
      // Permission filtering can leave short or empty pages before the final advertised page.
      if (current >= Math.ceil(flatTotal / PAGE_SIZE)) break;
    }
    if (collected.size !== flatTotal) {
      if (!options.onPartialList || !collected.size) fail('incomplete flat pagination');
      partial = true;
    }
  }
  if (partial) {
    if (!collected.size) fail('incomplete category pagination');
    options.onPartialList();
  }
  options.onListStats?.({ unique: collected.size, duplicates, categories, categoryClaims, flatTotal, ...(partial ? { partial: true } : {}) });
  return [...collected.values()];
}

function combinations(config) {
  if (!object(config) && !(Array.isArray(config) && config.length === 0)) fail('invalid specification configuration');
  const choices = value => {
    if (value === undefined || (Array.isArray(value) && value.length === 0)) return [];
    if (!object(value)) fail('invalid specification choices');
    return Object.entries(value).map(([name, amount]) => {
      if (!name.trim()) fail('invalid specification label');
      price(amount);
      return name;
    });
  };
  const races = choices(config.category);
  let result = (races.length ? races : ['']).map(race => ({ race, sku: {} }));
  if (config.sku !== undefined && !(Array.isArray(config.sku) && !config.sku.length) && !object(config.sku)) fail('invalid SKU groups');
  for (const [group, values] of Object.entries(config.sku ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const names = choices(values).sort();
    if (!group.trim() || !names.length) fail('incomplete SKU group');
    if (result.length * names.length > 64) fail('specification combination limit exceeded');
    result = result.flatMap(selected => names.map(value => ({ race: selected.race, sku: { ...selected.sku, [group]: value } })));
  }
  // ponytail: bound public variant enumeration; raise only with a measured request budget.
  if (result.length > 64) fail('specification combination limit exceeded');
  return result;
}

async function normalize(shop, listing, fetchImpl, options, preview = false, settlementProduct, freshProducts, pricing) {
  const { data: item } = await read(shop, `/user/api/index/commodityDetail?commodityId=${listing.id}`, fetchImpl, options);
  if (item?.id === listing.id && (item.status === 0 || item.draft_status === 1)) unavailable();
  if (!item || item.id !== listing.id || typeof item.name !== 'string' || !item.name.trim()
    || item.status !== 1 || ![0, 1].includes(item.inventory_hidden)
    || !Number.isSafeInteger(item.minimum) || item.minimum < 0 || item.draft_status !== 0) fail('invalid or unsupported detail');
  const selections = combinations(item.config), result = [];
  const ratingText = captureRatingText(item.id, item.name, item.description);
  const guestEstimate = estimatedGuestShop(shop.url);
  if (settlementProduct && (item.only_user === 1 && !guestEstimate || item.purchase_count > 0
    || (item.maximum > 0 && Math.max(1, item.minimum) > item.maximum))) unavailable();
  // One preview keeps the homepage currency read within the six-request detection budget.
  for (const selected of preview ? selections.slice(0, 1) : selections) {
    const originalSpec = [selected.race ? `类型: ${selected.race}` : '', ...Object.entries(selected.sku).map(([group, value]) => `${group}: ${value}`)].filter(Boolean).join(' / ');
    const externalId = String(item.id) + (originalSpec ? `:${encodeURIComponent(JSON.stringify(selected))}` : '');
    const spec = specificationText([
      ...(selected.race ? [{ name: '类型', value: selected.race }] : []),
      ...Object.entries(selected.sku).map(([name, value]) => ({ name: `规格.${name}`, value })),
    ]);
    if (settlementProduct && externalId !== String(settlementProduct.externalId)) continue;
    const form = new URLSearchParams({ item_id: String(item.id), num: '1' });
    if (selected.race) form.set('race', selected.race);
    for (const [group, value] of Object.entries(selected.sku)) form.set(`sku[${group}]`, value);
    let stock, quote;
    try {
      ({ data: stock } = await read(shop, '/user/api/index/stock', fetchImpl, options, form));
      ({ data: quote } = await read(shop, '/user/api/index/valuation', fetchImpl, options, form));
    } catch (error) {
      // 站长已删的类型选项仍挂在商品上(实测 fk.ybkjs.top 商品21「质保」: code 0 此商品类型不存在):
      // 跳过该规格,商品其余规格照常采集,不再整轮失败
      if (error?.payload?.code === 0 && /此商品类型不存在/.test(String(error.payload?.msg ?? ''))) continue;
      throw error;
    }
    const raw = stock?.stock, state = stock?.stock_state;
    // 部分站点 state=0 时 stock 返回 ""/null(实测 web3chirou.com id49/52/186): 按 0 库存处理
    const missing = !(typeof raw === 'number' || (typeof raw === 'string' && raw.trim()));
    const count = missing ? (state === 0 ? 0 : NaN) : Number(raw);
    // Hidden-inventory counts are decorative (aizzx.me reports 9999767 under a 1–5 band); the public band stays authoritative.
    const hidden = item.inventory_hidden === 1, counted = Number.isFinite(count) && !hidden ? count : NaN;
    if (!Number.isInteger(state) || state < 0 || state > 4
      || (!Number.isSafeInteger(count) && !(Number.isNaN(count) && hidden && typeof raw === 'string' && raw.trim()))) fail('invalid stock');
    const lower = [0, 1, 6, 21, 101][state], upper = [0, 5, 20, 100, Infinity][state];
    const minimum = Math.max(1, item.minimum);
    if ((Number.isFinite(counted) && (counted < lower || counted > upper))
      || (Number.isNaN(counted) && minimum > lower && minimum <= upper)) fail('incomplete stock at minimum purchase quantity');
    const image = typeof item.cover === 'string' && item.cover ? new URL(item.cover, shop.url) : null;
    const product = {
      externalId,
      name: item.name + (spec ? ` · ${spec}` : ''), spec,
      ...(ratingText ? { ratingText } : {}),
      ...rawProductContent(item.name, item.description),
      sourceCategory: typeof listing.category?.name === 'string' ? listing.category.name : '',
      sourceData: buildSourceEvidence({ description: item.description,
        minimum: item.minimum, maximum: item.maximum, only_user: item.only_user, delivery_way: item.delivery_way }),
      price: pricing?.rate ? usdToCny(price(quote?.price), pricing.rate) : price(quote?.price),
      ...(pricing?.currency === 'USD' ? { sourceCurrency: 'USD' } : {}),
      url: new URL(`/item/${item.id}`, shop.url).href,
      imageUrl: image && ['http:', 'https:'].includes(image.protocol) ? image.href : null,
      inStock: (Number.isFinite(counted) ? counted : lower) >= minimum,
      stockQuantity: Number.isSafeInteger(counted) ? counted : null,
      soldCount: publicSoldCount(item.order_sold),
    };
    result.push(product);
    freshProducts?.set(product, (item.only_user === 0 || item.only_user === 1 && guestEstimate) && item.purchase_count === 0
      && Number.isSafeInteger(item.maximum) && item.maximum >= 0 && (!item.maximum || item.maximum >= minimum));
  }
  if (settlementProduct && result.length === 0) unavailable();
  return result;
}

export async function probe(shop, fetchImpl = globalThis.fetch) {
  const first = await page(shop, 1, fetchImpl, {});
  const live = first.data.find(item => item.status === 1);
  return live ? normalize(shop, live, fetchImpl, {}, true, undefined, undefined,
    await readCurrency(shop, fetchImpl, {}, live.id)) : [];
}

export async function crawl(_page, shop, fetchImpl = globalThis.fetch, options = {}) {
  const result = [], freshProducts = new Map();
  const listings = await discoverListings(shop, fetchImpl, options);
  const first = listings.find(item => item.status === 1);
  if (!first) {
    options.signal?.throwIfAborted();
    options.onListComplete?.();
    return result;
  }
  const pricing = await readPricing(shop, fetchImpl, options, first.id);
  for (const item of listings) {
    if (item.status === 0) continue;
    try { result.push(...await normalize(shop, item, fetchImpl, options, false, undefined, freshProducts, pricing)); }
    catch (error) { if (error?.name !== 'ProductUnavailableError') throw error; }
  }
  options.signal?.throwIfAborted();
  options.onListComplete?.();
  return settle(shop, result, fetchImpl, options, freshProducts, pricing);
}

export const purchaseQuantity = product => product.sourceData?.only_user === 1 && !estimatedGuestShop(product.url) ? undefined
  : minimumPurchaseQuantity({ minimum: product.sourceData?.minimum === 0 ? 1 : product.sourceData?.minimum }, 'minimum');
export const estimatePurchaseQuantity = product => minimumPurchaseQuantity(
  { minimum: product.sourceData?.minimum === 0 ? 1 : product.sourceData?.minimum }, 'minimum');

function decimal(value) {
  const text = ['string', 'number'].includes(typeof value) ? String(value).trim() : '';
  if (!/^\d{1,12}(?:\.\d{1,12})?$/.test(text)) return undefined;
  const [whole, fraction = ''] = text.split('.');
  return { value: BigInt(whole + fraction), scale: 10n ** BigInt(fraction.length) };
}
const cents = value => { const amount = decimal(value); return amount && amount.value * 100n / amount.scale; };

function cnyPaymentChannel(channel) {
  if (!productId(Number(channel?.id)) || typeof channel.name !== 'string' || channel.handle === '#system'
    || (channel.currency !== undefined && channel.currency !== 'CNY')
    || ['status', 'custom_status'].some(field => channel[field] !== undefined && ![1, '1'].includes(channel[field]))) return false;
  return /^(?:支付宝|微信(?:支付)?|Alipay|WeChat(?: Pay)?)(?:\s|[-:(【\d]|$)/i.test(channel.name.normalize('NFKC').trim());
}

export function paymentFee(channel, origin) {
  if (!cnyPaymentChannel(channel)) return undefined;
  const name = channel.name.normalize('NFKC').trim();
  if (Object.hasOwn(channel, 'cost') || Object.hasOwn(channel, 'cost_type')) {
    const amount = decimal(channel.cost);
    return amount && [0, 1, '0', '1'].includes(channel.cost_type) ? { ...amount, fixed: Number(channel.cost_type) === 0 } : undefined;
  }
  if (origin === 'https://www.aixiamo.com' && Number(channel.id) === 5 && channel.handle === 'Zpay'
    && channel.code === 'alipay' && name === '支付宝' && channel.fee_free === true
    && !Object.hasOwn(channel, 'fee_bps') && !Object.hasOwn(channel, 'max_cents')) {
    return { value: 0n, scale: 1n, fixed: false };
  }
  const bracketed = name.match(/^(?:支付宝|微信(?:支付)?|Alipay|WeChat(?: Pay)?)(?:\((\d+(?:\.\d+)?)%\)|【(\d+(?:\.\d+)?)%】)$/i);
  const bracketedFee = decimal(bracketed?.[1] ?? bracketed?.[2]);
  if (bracketedFee) return { value: bracketedFee.value, scale: bracketedFee.scale * 100n, fixed: false };
  // Only an explicit fee declaration is evidence; a bare payment name does not mean zero fees.
  const label = name.replace(/\s*\(备用通道\)$/, '').match(/^(?:支付宝|微信(?:支付)?|Alipay|WeChat(?: Pay)?)(?:\s*[-:]?\s*(?:\(([^()]+)\)|([^()]+)))$/i);
  const fee = (label?.[1] ?? label?.[2] ?? '').trim();
  if (/^(?:无手续费|免手续费)$/.test(fee)) return { value: 0n, scale: 1n, fixed: false };
  if (!fee.includes('手续费')) return undefined;
  const percent = fee.match(/^(?:手续费\s*)?(\d+(?:\.\d+)?)\s*%\s*(?:手续费)?$/)?.[1];
  const amount = decimal(percent);
  return amount ? { value: amount.value, scale: amount.scale * 100n, fixed: false } : undefined;
}

export async function settle(shop, products, fetchImpl = globalThis.fetch, options = {}, freshProducts = new Map(), pricing) {
  pricing ??= await readPricing(shop, fetchImpl, options, String(products[0]?.externalId).split(':')[0]);
  if (pricing.currency === 'USD') {
    let deferred = false;
    for (const product of products) {
      options.signal?.throwIfAborted();
      if (!product.inStock) continue;
      try {
        if (deferred) throw new SettlementDeferredError();
        options.beforeSettlement?.();
        if (!freshProducts.has(product)) {
          const [fresh] = await normalize(shop, { id: Number(String(product.externalId).split(':')[0]) },
            fetchImpl, options, false, product, undefined, pricing);
          if (!fresh?.inStock || cents(fresh.price) !== cents(product.price)
            || !isDeepStrictEqual(settlementEvidence({ ...fresh, sourceCategory: '' }),
              settlementEvidence({ ...product, sourceCategory: '' }))) fail('currency or converted price changed; recrawl required');
        }
        product.sourceCurrency = 'USD';
        const quote = estimateSettlement(shop, product, estimatePurchaseQuantity(product));
        if (quote) {
          product.settlement = { ...quote, paymentMethod: 'USD 汇率折算（预估：含6%手续费）' };
          options.onSettlementResult?.({ externalId: String(product.externalId), status: 'estimated',
            reason: 'estimated', retryable: false, estimated: true });
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!(error instanceof SettlementDeferredError) && !(error instanceof SettlementUnavailableError)) throw error;
        deferred = error instanceof SettlementDeferredError;
        options.onSettlementResult?.({ externalId: String(product.externalId),
          status: deferred ? 'skipped' : 'failed', reason: deferred ? 'deferred' : error.reason, retryable: false });
      }
    }
    return products;
  }
  const origin = new URL(shop.url).origin;
  let announcement;
  const announcedFee = async () => {
    const html = pricing.html;
    options.signal?.throwIfAborted();
    const declarations = node => {
      if (['script', 'style', 'template'].includes(node.tagName)) return [];
      const text = node.tagName === 'strong' && node.childNodes?.length === 1 && node.childNodes[0].value;
      return [...(typeof text === 'string' && text.startsWith('▶▶支付声明：') ? [text] : []),
        ...(node.childNodes ?? []).flatMap(declarations)];
    };
    const notices = declarations(parse(html));
    const rate = notices.length === 1 && decimal(notices[0].match(/^▶▶支付声明：支付宝支付有(\d+(?:\.\d+)?)%的手续费$/)?.[1]);
    return rate && rate.value <= rate.scale * 100n ? { value: rate.value, scale: rate.scale * 100n, fixed: false } : undefined;
  };
  const request = async (path, form) => {
    options.signal?.throwIfAborted();
    const response = await fetchImpl(new URL(path, shop.url).href, {
      headers: { accept: 'application/json', ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      ...(options.signal ? { signal: options.signal } : {}),
      ...(form ? { method: 'POST', body: form.toString() } : {}),
    });
    const payload = await settlementJson(response);
    options.signal?.throwIfAborted();
    if ((form || path.startsWith('/user/api/index/pay?itemId=')) && isUnavailable(payload)) unavailable();
    return payload;
  };
  const readChannels = async path => {
    const payload = await request(path);
    if (payload?.code !== 200 || !Array.isArray(payload.data)) throw new SettlementUnavailableError('invalid_payment_config');
    if (!payload.data.length) throw new SettlementUnavailableError('no_payment_channel');
    const supported = payload.data.filter(cnyPaymentChannel);
    if (!supported.length) throw new SettlementUnavailableError('payment_channel_unsupported');
    // This storefront declares its Alipay fee in the public home-page announcement.
    const usesAnnouncement = channel => origin === 'https://shop.sunnydolls.dpdns.org' && Number(channel.id) === 2
      && channel.handle === 'Epay' && channel.name === '支付宝' && !Object.hasOwn(channel, 'cost') && !Object.hasOwn(channel, 'cost_type');
    const declared = supported.some(usesAnnouncement) ? await (announcement ??= announcedFee()) : undefined;
    const channels = supported.flatMap(channel => {
      const fee = paymentFee(channel, origin) ?? (usesAnnouncement(channel) ? declared : undefined);
      return fee ? [{ ...channel, fee }] : [];
    });
    if (!channels.length) throw new SettlementUnavailableError('payment_fee_unknown');
    return channels;
  };
  return collectSettlements(products, {
    quantity: product => freshProducts.get(product) === false ? undefined : purchaseQuantity(product),
    channel: async () => {
      // Aixiamo exposes its Alipay channel only on the item-specific checkout.
      if (origin === 'https://www.aixiamo.com') return { show_name: '支付宝' };
      const channels = await readChannels('/user/api/index/pay');
      return { show_name: channels[0].name };
    },
    quote: async (product, _channel, quantity) => {
      const [item, variant] = String(product.externalId).split(':');
      let selected;
      try { selected = variant ? JSON.parse(decodeURIComponent(variant)) : { race: '', sku: {} }; } catch { return undefined; }
      if (!/^[1-9]\d*$/.test(item) || !object(selected) || typeof selected.race !== 'string' || !object(selected.sku)
        || Object.entries(selected.sku).some(([group, value]) => !group.trim() || typeof value !== 'string' || !value.trim())) return undefined;
      if (!freshProducts.has(product)) {
        const [fresh] = await normalize(shop, { id: Number(item) }, fetchImpl, options, false, product);
        if (fresh && !fresh.inStock) unavailable();
        if (!fresh?.inStock || !isDeepStrictEqual(settlementEvidence({ ...fresh, sourceCategory: '' }),
          settlementEvidence({ ...product, sourceCategory: '' }))
          || cents(fresh.price) !== cents(product.price)) return undefined;
      }
      const form = new URLSearchParams({ item_id: item, num: '1' });
      if (selected.race) form.set('race', selected.race);
      for (const [group, value] of Object.entries(selected.sku)) form.set(`sku[${group}]`, value);
      form.set('num', String(quantity));
      const quote = quantity === 1 ? { code: 200, data: { price: product.price } } : await request('/user/api/index/valuation', form);
      const amount = quote?.code === 200 ? cents(quote.data?.price) : undefined;
      if (amount === undefined) return undefined;
      // Checkout can expose dedicated item channels that do not appear in the global list.
      const allowed = await readChannels(`/user/api/index/pay?itemId=${item}`);
      let best;
      for (const channel of allowed) {
        const min = channel.min_amount == null ? 0n : cents(channel.min_amount), max = channel.max_amount == null ? undefined : cents(channel.max_amount);
        if (min === undefined || amount < min || (channel.max_amount != null && (max === undefined || (max > 0n && amount > max)))) continue;
        // ACG Order::trade uses BCMath scale 2: truncate the fee to cents before adding it.
        const fee = amount === 0n ? 0n : channel.fee.value * (channel.fee.fixed ? 100n : amount) / channel.fee.scale;
        const total = amount + fee;
        if (!best || total < best.total) best = { total, channel };
      }
      if (!best) throw new SettlementUnavailableError('payment_amount_restricted');
      return { code: 1, data: { total_amount: `${best.total / 100n}.${String(best.total % 100n).padStart(2, '0')}`, quantity },
        paymentMethod: best.channel.name + (estimatedGuestShop(shop.url) ? '（游客价预估）' : ''),
        ...(estimatedGuestShop(shop.url) ? { kind: 'estimated' } : {}) };
    },
  }, options);
}

export function readSettlementFees(payload, endpoint) {
  const fees = payload?.code === 200 && Array.isArray(payload.data) ? payload.data.flatMap(channel => {
    // Generic fee capture accepts channel fields and labels without origin-specific contracts.
    const fee = paymentFee(channel, '');
    const min = channel?.min_amount == null ? 0n : settlementCents(channel.min_amount);
    const max = channel?.max_amount == null ? 0n : settlementCents(channel.max_amount);
    return fee && min !== undefined && max !== undefined && fee.value <= fee.scale * (fee.fixed ? 10000n : 1n)
      ? [{ min, max, cost: base => fee.fixed ? fee.value * 100n / fee.scale : base * fee.value / fee.scale,
        label: `网页渠道 ${channel.name} ${fee.fixed ? `${Number(fee.value) / Number(fee.scale)}元` : `${Number(fee.value) * 100 / Number(fee.scale)}%`}` }] : [];
  }) : [];
  return { key: endpoint.searchParams.get('itemId') ?? '', fees };
}

export const settlementFeeKey = product => String(product.externalId).split(':')[0];

export default { id, name: '异次元发卡（acg-faka）', hosts: [
  'douyiner.cn', 'fk.ybkjs.top', 'shopcardai.click', 'faka.bbanai.site', 'aichongz.cc',
  'nikoers.com', 'hiemail.store', 'fk.gptcz.cc', 'ai666.id', 'wiki123.top',
  'store.codesky.qzz.io', 'shop.sunnydolls.dpdns.org', 'gmailsol.com', 'shop.bmoplus.com',
  'shopgpt.plus', 'dimosky.com', 'yufenggpt.com', 'tehuio.com', 'shihuiai.cn',
  'accharbor.com', 'apiciyuan.top', 'aiaimallss.cn', 'www.aixiamo.com',
], responseFormat: 'mixed', crawl, probe, settle, purchaseQuantity, estimatePurchaseQuantity,
  settlementFeePath: '/user/api/index/pay', readSettlementFees, settlementFeeKey };
