import { sql } from 'kysely';
import { platforms } from '../platforms/index.js';

const protocols = platforms.map(adapter => adapter.id);
const hosts = platforms.flatMap(adapter => adapter.hosts);

export const refreshSource = sql<boolean>`(protocol = any(${protocols}::text[])
  or (protocol is null and lower(split_part(url, '/', 3)) = any(${hosts}::text[])))`;
