export type SourceEvidenceValue = null | boolean | number | string | SourceEvidenceValue[] | { [key: string]: SourceEvidenceValue };
export interface CrawlProduct {
  externalId: string | number;
  name: string;
  sourceName?: string;
  description?: string;
  spec?: string;
  sourceCategory?: string;
  sourceData?: Record<string, SourceEvidenceValue>;
  ratingText?: { unitId: string; name: string; description: string; hash: string };
  price: string | number;
  /** Original currency when the adapter has converted the price to CNY. */
  sourceCurrency?: 'USD';
  url: string;
  imageUrl?: string | null;
  inStock: boolean;
  stockQuantity?: number | null;
  /** Merchant-displayed cumulative product sales, shared by all its specifications. */
  soldCount?: number | null;
  settlement?: { price: string; totalAmount: string; quantity: number; verifiedAt: string; paymentMethod: string;
    kind: 'verified' | 'estimated' };
}
export interface PlatformAdapter {
  id: string; name: string; hosts: string[];
  platformIdsByHost?: ReadonlyMap<string, string>;
  responseFormat?: 'html' | 'mixed';
  crawl(page: unknown, shop: { url: string; apiKey?: string }, fetchImpl?: typeof fetch, options?: CrawlOptions): Promise<CrawlProduct[]>;
  probe(shop: { url: string; apiKey?: string }, fetchImpl?: typeof fetch): Promise<CrawlProduct[]>;
  canVerifySettlement?: boolean;
  settle?(shop: { url: string }, products: CrawlProduct[], fetchImpl?: typeof fetch, options?: CrawlOptions): Promise<CrawlProduct[]>;
  purchaseQuantity?(product: CrawlProduct): number | undefined;
  estimatePurchaseQuantity?(product: CrawlProduct): number | undefined;
  settlementFeePath?: string;
  readSettlementFees?(payload: unknown, endpoint: URL): { key: string; fees: SettlementFee[] };
  settlementFeeKey?(product: CrawlProduct): string;
  preferPublicSettlementFees?: boolean;
  settlementPaymentChannelIds?(product: CrawlProduct): number[] | undefined;
}
export interface SettlementFee {
  channelId?: number;
  min: bigint;
  max: bigint;
  cost(base: bigint): bigint;
  label: string;
}
export interface SettlementResult {
  externalId: string;
  status: 'verified' | 'estimated' | 'failed' | 'skipped';
  reason?: string;
  retryable: boolean;
  /** An estimate is displayed; failed/skipped status and retry policy still describe the native attempt. */
  estimated?: boolean;
}
export interface ShopObservation {
  deposit: { amountMinor: number; currency: 'CNY'; purpose: null } | null;
  volume: number | null;
  counterDefinition: string;
  observedAt: string;
}
export interface CrawlOptions {
  /** Opt-in metadata for liandong/16688; missing/invalid fields are null, failed observations are omitted. */
  onShopObservation?: (observation: ShopObservation) => void | Promise<void>;
  maxSettlementProducts?: number;
  signal?: AbortSignal;
  settlementProductIds?: ReadonlySet<string>;
  excludedListingIds?: (listings: readonly CrawlProduct[]) => Promise<ReadonlySet<string>>;
  needsSettlement?: (product: CrawlProduct, quantity: number) => boolean;
  /** Admit one complete product verification; may defer the remaining batch before work begins. */
  beforeSettlement?: () => void;
  forEachSettlement?: (products: CrawlProduct[], verify: (product: CrawlProduct) => Promise<void>) => Promise<void>;
  onSettlementResult?: (result: SettlementResult) => void;
  onListComplete?: () => void;
  /** Opt in to updating observed products without retiring absent products or offers. */
  onPartialList?: (error?: Error) => void;
  /** acg-faka: 列表完成度上报(去重条数/重复数/分类与平铺声称值),写入 crawl_metrics。 */
  onListStats?: (stats: { unique: number; duplicates: number; categories: number | null; categoryClaims: number | null; flatTotal: number | null; partial?: true; missingSkuProducts?: number }) => void;
  /** Injected official-reference USD-per-CNY rate; falls back to fetching the FX feed. */
  cnyPerUsd?: string;
}
export function platformForUrl(value: string, protocol?: string | null): PlatformAdapter;
export const platforms: PlatformAdapter[];
export const FX_URL: string;
export function latestCnyPerUsd(db: { selectFrom: Function }): Promise<string | undefined>;
