import { collectFeed, purchaseQuantity, readFeedJson } from './catalog-json-v1.js';

export const id = 'mengze-items';
const fail = () => { throw new Error('mengze items: invalid or incomplete snapshot'); };

async function readPage(shop, page, fetchImpl, signal) {
  const url = new URL('/api/items', shop.url);
  url.search = new URLSearchParams({ page: String(page), pageSize: '100', stockMode: 'all', compact: '0' }).toString();
  const data = await readFeedJson(url, fetchImpl, signal);
  if (data?.ok !== true || data.schema_version !== '2.1' || data.stockMode !== 'all'
    || data.compactMode !== false || data.compactFoldedCount !== 0 || data.totalBeforeCompact !== data.total
    || !Array.isArray(data.items)) fail();
  const items = data.items.map(item => {
    if (!item || typeof item.uid !== 'string' || item.uid !== `${item.shopId}:${item.itemId}`
      || typeof item.shopName !== 'string' || typeof item.shopUrl !== 'string'
      || typeof item.price !== 'number' || !Number.isFinite(item.price) || item.price < 0
      || typeof item.priceDisplay !== 'string' || !/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(item.priceDisplay)
      || Number(item.priceDisplay) !== item.price
      || typeof item.onSale !== 'boolean' || !['in_stock', 'out_of_stock', 'unknown'].includes(item.stockStatus)
      || !Array.isArray(item.descriptionLines) || item.descriptionLines.some(line => typeof line !== 'string')) fail();
    const [whole, fraction = ''] = item.priceDisplay.split('.');
    return {
      id: item.uid, name: item.title, description: item.descriptionLines.join('\n'),
      category: item.category, price: `${whole}.${fraction.padEnd(2, '0')}`, url: item.buyerUrl, imageUrl: item.coverUrl || null,
      stock: item.stockCount ?? null, sales: null,
      minPurchase: item.minPurchase,
    };
  });
  return {
    payload: { schema: 'shijia.catalog.v1', currency: 'CNY', snapshot: data.data_version, generatedAt: data.data_version,
      page: data.page, pageSize: data.pageSize, total: data.total, totalPages: data.totalPages, items },
    evidence: data.items.map(item => ({ sourceShopName: item.shopName, sourceShopUrl: item.shopUrl, sourceItemId: item.itemId })),
    availability: data.items.map(item => item.onSale && item.stockStatus === 'in_stock'),
  };
}

export const crawl = (_page, shop, fetchImpl = globalThis.fetch, options = {}) => collectFeed(shop, fetchImpl, options, readPage);
export const probe = (shop, fetchImpl = globalThis.fetch) => collectFeed(shop, fetchImpl, {}, readPage, true);
export default { id, name: '梦泽公开商品 JSON', hosts: ['compare.mengzeshop.com'], crawl, probe, purchaseQuantity };
