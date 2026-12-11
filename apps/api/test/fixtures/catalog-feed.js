export const feedItem = (overrides = {}) => ({
  id: 'product-1:monthly', name: 'Example monthly plan', description: 'One month, delivered by the merchant.',
  spec: 'Duration: 30 days', category: 'Subscriptions', price: '12.50',
  url: 'https://shop.example/products/1?sku=monthly', stock: 3, sales: 86, minPurchase: 1,
  ...overrides,
});

export const feedPage = (overrides = {}) => ({
  schema: 'shijia.catalog.v1', currency: 'CNY', snapshot: 'snapshot-1', generatedAt: '2026-12-11T00:00:00Z',
  page: 1, pageSize: 100, total: 1, totalPages: 1, items: [feedItem()], ...overrides,
});

export const mengzeItem = (overrides = {}) => ({
  uid: 'liandong:abc', shopId: 'liandong', itemId: 'abc', shopName: 'Example merchant',
  shopUrl: 'https://shop.example/', title: 'Example monthly plan', descriptionLines: ['One month.', 'Merchant description.'],
  price: 12.5, priceDisplay: '12.5', category: 'Subscriptions', buyerUrl: 'https://shop.example/item/abc',
  coverUrl: null, stockStatus: 'in_stock', stockCount: 3, onSale: true, minPurchase: 1, ...overrides,
});

export const mengzePage = (overrides = {}) => ({
  ok: true, schema_version: '2.1', data_version: '2026-12-11T00:00:00Z',
  stockMode: 'all', compactMode: false, compactFoldedCount: 0, totalBeforeCompact: 1,
  page: 1, pageSize: 100, total: 1, totalPages: 1, items: [mengzeItem()], ...overrides,
});
