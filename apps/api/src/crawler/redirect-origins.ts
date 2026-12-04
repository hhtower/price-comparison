import { sql, type Kysely } from 'kysely';
import { canonicalPlatformHost } from '../platforms/platform-host.js';
import type { DatabaseSchema } from '../database/types.js';
import type { RedirectOriginStore } from './redirect-fetch.js';

/** One preferred origin per platform survives worker/process restarts and reverse migrations. */
export class DatabaseRedirectOrigins implements RedirectOriginStore {
  constructor(private readonly database: Kysely<DatabaseSchema>) {}

  async get(origin: string): Promise<string | null> {
    const row = await this.database.selectFrom('crawler_redirect_origins').select('target_origin')
      .where('platform_host', '=', canonicalPlatformHost(new URL(origin).hostname)).executeTakeFirst();
    return row?.target_origin ?? null;
  }

  async set(origin: string, target: string): Promise<void> {
    await this.database.insertInto('crawler_redirect_origins').values({
      platform_host: canonicalPlatformHost(new URL(origin).hostname), target_origin: target,
    }).onConflict(conflict => conflict.column('platform_host').doUpdateSet({
      target_origin: target, updated_at: sql`now()`,
    })).execute();
  }

  async delete(origin: string, target: string): Promise<void> {
    await this.database.deleteFrom('crawler_redirect_origins')
      .where('platform_host', '=', canonicalPlatformHost(new URL(origin).hostname))
      .where('target_origin', '=', target).execute();
  }
}
