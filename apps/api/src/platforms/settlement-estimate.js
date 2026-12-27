import { markEstimatedSettlement, verifiedSettlement } from './settlement.js';

const amount = value => `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;

export function estimateSettlement(_shop, product, quantity, fees) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 2147483647) return undefined;
  const base = verifiedSettlement(product.price, '售价基准', quantity);
  if (!base) return undefined;
  const total = BigInt(base.totalAmount.replace('.', '')) * BigInt(quantity);
  const available = (fees ?? []).filter(fee => total >= fee.min && (fee.max === 0n || total <= fee.max))
    .map(fee => ({ total: total + fee.cost(total), label: fee.label })).sort((a, b) => a.total < b.total ? -1 : a.total > b.total ? 1 : 0);
  if (available.length) return markEstimatedSettlement(verifiedSettlement(amount(available[0].total), `支付价（预估：${available[0].label}）`, quantity));
  const payable = total + (total * 6n + 50n) / 100n;
  return markEstimatedSettlement(verifiedSettlement(amount(payable), '支付价（预估：售价加6%手续费）', quantity));
}
