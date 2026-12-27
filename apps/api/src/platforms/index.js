import { platforms } from '#source-registry';

export function platformForUrl(value, protocol) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid shop URL'); }
  if (url.protocol !== 'https:') throw new TypeError('Shop URL must use HTTPS');
  if (url.username || url.password || url.port) throw new TypeError('Invalid shop URL credentials or port');
  if (protocol) {
    const selected = platforms.find(item => item.id === protocol);
    if (!selected) throw new RangeError(`Unsupported shop protocol: ${protocol}`);
    return selected;
  }
  const platform = platforms.find(item => item.hosts.includes(url.hostname));
  if (!platform) throw new RangeError(`Unsupported shop host: ${url.hostname}`);
  return platform;
}

export { platforms };
export { probePlatforms } from '#source-registry';
export { FX_URL, latestCnyPerUsd } from './exchange-rate.js';
