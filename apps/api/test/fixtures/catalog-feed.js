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
