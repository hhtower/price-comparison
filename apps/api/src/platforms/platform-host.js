export const PLATFORM_16688_HOSTS = ['www.16688.store', 'www.16688.com.cn'];

/** Storefront identity and request budgets stay stable when an official alias moves. */
export function canonicalPlatformHost(host) {
  const normalized = host.toLowerCase().replace(/\.$/, '');
  return PLATFORM_16688_HOSTS.includes(normalized) ? PLATFORM_16688_HOSTS[0] : normalized;
}
