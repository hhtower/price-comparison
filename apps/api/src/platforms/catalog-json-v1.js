import { z } from 'zod';
import { boundedResponse } from '../crawler/response-body.js';
import { buildSourceEvidence, captureRatingText, rawProductContent } from './source-evidence.js';
import { usdPerCnyRate, usdToCny } from './exchange-rate.js';
import { estimateSettlement } from './settlement-estimate.js';
import { markEstimatedSettlement, verifiedSettlement } from './settlement.js';

export const id = 'catalog-json-v1';
export const catalogPath = '/.well-known/shijia-catalog.json';
const fail = () => { throw new Error('catalog feed: invalid or incomplete snapshot'); };
const text = max => z.string().min(1).max(max).refine(value => value.trim() === value);
const httpsUrl = z.string().url().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port;
  } catch { return false; }
});
const money = z.string().regex(/^(?:0|[1-9]\d{0,7})\.\d{2}$/);
const itemSchema = z.object({
  id: text(200), name: z.string().min(1).max(1000).refine(value => Boolean(value.trim())), description: z.string().max(100000),
  spec: z.string().max(2000).default(''), category: z.string().max(1000).default(''),
  brand: z.string().max(200).optional(),
  updatedAt: z.iso.datetime().nullable().optional(),
  price: money.describe('单件原币标价，币种由目录 currency 指定'),
  paymentChannels: z.array(z.object({
    id: text(100), name: text(100),
    fee: money.describe('每件附加手续费金额，与目录币种一致；0.00表示免手续费'),
  }).strict()).min(1).max(20).optional().describe('当前可用的支付渠道；省略表示手续费未知'),
  url: httpsUrl, imageUrl: httpsUrl.nullish(),
  stock: z.number().int().min(0).max(2147483647).nullable().describe('该SKU可售库存件数，未知为null'),
  sales: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().describe('该SKU累计售出件数，未知为null，不重复填入父商品销量'),
  minPurchase: z.number().int().min(1).max(2147483647).default(1),
});
export const catalogFeedSchema = z.object({
  schema: z.literal('shijia.catalog.v1'), currency: z.enum(['CNY', 'USD']),
  snapshot: text(128), generatedAt: z.iso.datetime(),
  page: z.number().int().min(1).max(100), pageSize: z.number().int().min(1).max(100),
  total: z.number().int().min(0).max(10000), totalPages: z.number().int().min(1).max(100),
  items: z.array(itemSchema).max(100),
});

export async function readFeedJson(url, fetchImpl, signal, apiKey) {
  const deadline = AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]);
  deadline.throwIfAborted();
  const response = await fetchImpl(url.href, { signal: deadline, redirect: 'error',
    headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) } });
  deadline.throwIfAborted();
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel();
    throw new Error(`catalog feed: HTTP ${response.status} or non-JSON response`);
  }
  const bounded = await boundedResponse(response, deadline);
  let payload;
  try { payload = await bounded.json(); } catch { fail(); }
  deadline.throwIfAborted();
  return payload;
}

export async function collectFeed(shop, fetchImpl, options, readPage, preview = false) {
  const products = [], seen = new Set();
  let first, rate;
  for (let page = 1; page <= (first?.totalPages ?? 1); page++) {
    options.signal?.throwIfAborted();
    const { payload, evidence = [], availability = [] } = await readPage(shop, page, fetchImpl, options.signal);
    const parsed = catalogFeedSchema.safeParse(payload);
    if (!parsed.success) fail();
    const data = parsed.data;
    if (data.page !== page || data.totalPages !== Math.max(1, Math.ceil(data.total / data.pageSize))
      || data.items.length !== Math.min(data.pageSize, Math.max(0, data.total - (page - 1) * data.pageSize))) fail();
    if (first && ['snapshot', 'generatedAt', 'total', 'totalPages', 'pageSize', 'currency'].some(key => data[key] !== first[key])) fail();
    first ??= data;
    if (data.currency === 'USD' && data.items.length && !rate) rate = await usdPerCnyRate(fetchImpl, options.signal, options.cnyPerUsd);
    for (const [index, item] of data.items.entries()) {
      if (seen.has(item.id)) fail();
      if (item.paymentChannels && new Set(item.paymentChannels.map(channel => channel.id)).size !== item.paymentChannels.length) fail();
      seen.add(item.id);
      const product = {
        externalId: item.id, name: item.name.trim(), ...rawProductContent(item.name, item.description),
        spec: item.spec, sourceCategory: item.category, price: rate ? usdToCny(item.price, rate) : item.price, url: item.url,
        ...(rate ? { sourceCurrency: 'USD' } : {}),
        imageUrl: item.imageUrl ?? null,
        inStock: item.stock === null ? availability[index] === true : availability[index] !== false && item.stock >= item.minPurchase,
        stockQuantity: item.stock, soldCount: item.sales,
        ratingText: captureRatingText(item.id, item.name, item.description),
        sourceData: { ...buildSourceEvidence({ description: item.description, brand: item.brand, ...evidence[index] }), minPurchase: item.minPurchase,
          currency: data.currency, price: item.price, ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
          ...(item.paymentChannels ? { paymentChannels: item.paymentChannels } : {}) },
      };
      if (product.inStock && item.paymentChannels) {
        // 各渠道按原币计算起订量总价，选取最低可用渠道后统一换汇。
        const quote = estimateSettlement(shop, { price: item.price }, item.minPurchase, item.paymentChannels.map(channel => ({
          min: 0n, max: 0n, cost: () => BigInt(channel.fee.replace('.', '')) * BigInt(item.minPurchase),
          label: `${channel.name}，商家手续费 ${channel.fee} ${data.currency}/件`,
        })));
        if (!quote) fail();
        product.settlement = rate ? markEstimatedSettlement(verifiedSettlement(usdToCny(quote.totalAmount, rate),
          `${quote.paymentMethod}，美元折算`, item.minPurchase)) : quote;
        if (!product.settlement) fail();
      }
      products.push(product);
    }
    if (preview) return products.slice(0, 3);
  }
  options.signal?.throwIfAborted();
  options.onListComplete?.();
  return products;
}

async function readPage(shop, page, fetchImpl, signal) {
  const url = new URL(catalogPath, shop.url);
  url.searchParams.set('page', String(page));
  url.searchParams.set('pageSize', '100');
  return { payload: await readFeedJson(url, fetchImpl, signal, shop.apiKey) };
}

export const purchaseQuantity = product => product.sourceData?.minPurchase;
export const crawl = (_page, shop, fetchImpl = globalThis.fetch, options = {}) => collectFeed(shop, fetchImpl, options, readPage);
export const probe = (shop, fetchImpl = globalThis.fetch) => collectFeed(shop, fetchImpl, {}, readPage, true);
export default { id, usesExchangeRate: true, name: '拾价标准 JSON v1', hosts: [], crawl, probe, purchaseQuantity };
