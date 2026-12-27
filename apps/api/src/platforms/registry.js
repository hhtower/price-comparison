import catalog from './catalog-json-v1.js';
import { estimateSettlement } from './settlement-estimate.js';

export const platforms = [{
  ...catalog,
  canVerifySettlement: false,
  async crawl(page, shop, fetchImpl, options = {}) {
    const products = await catalog.crawl(page, shop, fetchImpl, options);
    const excluded = await options.excludedListingIds?.(products);
    options.signal?.throwIfAborted();
    const listings = excluded?.size ? products.filter(item => !excluded.has(String(item.externalId))) : products;
    for (const item of listings) {
      if (!item.inStock) continue;
      item.settlement ??= estimateSettlement(shop, item, catalog.purchaseQuantity(item));
      if (item.settlement) options.onSettlementResult?.({ externalId: String(item.externalId), status: 'estimated',
        reason: 'verification_unsupported', retryable: false, estimated: true });
    }
    return listings;
  },
}];

export function probePlatforms(_url, _protocol, probe) {
  return probe(platforms[0]);
}
