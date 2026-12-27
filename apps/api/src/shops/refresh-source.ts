import { sql } from 'kysely';
import { platformForUrl, platforms } from '../platforms/index.js';
import type { Shop } from './shops.repository.js';

const protocols = platforms.map(adapter => adapter.id);
const hosts = platforms.flatMap(adapter => adapter.hosts);

export const refreshSource = sql<boolean>`(url ~* '^https://([^/:@?#[:space:]]+|\\[[0-9a-f:.]+\\])(:443)?([/?#]|$)'
  and (protocol = any(${protocols}::text[])
    or (protocol is null and lower(split_part(url, '/', 3)) = any(${hosts}::text[]))))`;

export function refreshAdapter(shop: Pick<Shop, 'url' | 'protocol'>) {
  try { return platformForUrl(shop.url, shop.protocol); }
  catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return undefined;
    throw error;
  }
}
