import { isIP } from 'node:net';
import { canonicalPlatformHost, storefrontUrl } from '../platforms/platform-host.js';

/** Keep tenant identities; only discard tracking parameters, never arbitrary query keys. */
export function normalizeShopUrl(value: string): string | null {
  if (value.length > 2048) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port || isIP(host)
      || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal)$/.test(host)) return null;
    url.hostname = canonicalPlatformHost(host);
    url.protocol = 'https:';
    url.hash = '';
    const storefront = storefrontUrl(url);
    if (storefront !== undefined) return storefront;
    for (const key of [...url.searchParams.keys()]) if (/^(?:utm_.+|ref|from|spm|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
    url.searchParams.sort();
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.href;
  } catch { return null; }
}
