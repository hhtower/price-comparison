import { hasMinimum } from './platform-host.js';

export function verifiedSettlement(totalAmount, paymentMethod, quantity = 1) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 2147483647) return undefined;
  if ((typeof totalAmount !== 'string' && typeof totalAmount !== 'number') || !String(totalAmount).trim()) return undefined;
  if (typeof paymentMethod !== 'string' || !paymentMethod.trim()) return undefined;
  const amount = String(totalAmount).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) return undefined;
  const [rawInteger, fraction = ''] = amount.split('.');
  const integer = rawInteger.replace(/^0+(?=\d)/, '');
  if (integer.length > 12) return undefined;
  const total = `${integer}.${fraction.padEnd(2, '0')}`;
  // Divide integer cents, retaining sub-cent unit prices without binary floating-point rounding.
  const units = BigInt(quantity);
  const scaled = (BigInt(integer + fraction.padEnd(2, '0')) * 10n ** 10n * 2n + units) / (2n * units);
  const decimals = (scaled % (10n ** 12n)).toString().padStart(12, '0').replace(/0+$/, '').padEnd(2, '0');
  return { price: `${scaled / (10n ** 12n)}.${decimals}`, totalAmount: total, quantity,
    verifiedAt: new Date().toISOString(), paymentMethod: paymentMethod.trim(), kind: 'verified' };
}

export function isEstimatedSettlement(quote) {
  return quote?.kind === 'estimated';
}

export function markEstimatedSettlement(quote) {
  return quote ? { ...quote, kind: 'estimated' } : quote;
}

export function purchaseEvidence(adapter, product) {
  const evidence = { ...product.sourceData };
  delete evidence.merchantMinimum;
  const minimum = hasMinimum(adapter.id) && adapter.purchaseQuantity?.(product);
  if (Number.isInteger(minimum) && minimum > 1 && minimum <= 2147483647) evidence.merchantMinimum = minimum;
  return evidence;
}

export class SettlementUnavailableError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

export class SettlementDeferredError extends Error {
  constructor() {
    super('settlement execution budget exhausted');
    this.name = 'SettlementDeferredError';
  }
}
