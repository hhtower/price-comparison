import { Inject, Injectable } from '@nestjs/common';
import { DomainConflictError, DomainNotFoundError, DomainValidationError } from '../common/errors.js';
import { ProtocolDetectionService } from '../platforms/protocol-detection.service.js';
import { normalizeHttpUrl, requiredText } from './shop-input.js';
import { decryptCrawlKey } from './crawl-key.js';
import {
  ShopsRepository,
  type QueuedFetchRun,
  type Shop,
  type ShopUpdate,
  type ShopUpsert,
} from './shops.repository.js';

@Injectable()
export class ShopsService {
  constructor(@Inject(ShopsRepository) private readonly shops: ShopsRepository,
    @Inject(ProtocolDetectionService) private readonly protocols: ProtocolDetectionService) {}

  async upsert(input: ShopUpsert): Promise<Shop> {
    const platform = requiredText(input.platform, 'platform');
    const name = requiredText(input.name, 'name');
    const source = normalizeHttpUrl(input.url);
    const url = await this.protocols.resolveShopUrl(source);
    const protocol = input.protocol === undefined && !input.crawlKey ? undefined
      : await this.protocols.requireMatch(url, input.protocol || undefined, ...(input.crawlKey ? [input.crawlKey] : []));
    return this.shops.upsert({
      ...input,
      ...(protocol === undefined ? {} : { protocol }),
      platform, name, url,
    }, undefined, { createOnly: url !== source });
  }

  async get(id: bigint): Promise<Shop> {
    const shop = await this.shops.findById(id);
    if (!shop) throw new DomainNotFoundError('SHOP_NOT_FOUND', '商铺不存在');
    return shop;
  }

  async update(id: bigint, input: ShopUpdate): Promise<Shop> {
    if (Object.keys(input).length === 0) {
      throw new DomainValidationError('EMPTY_UPDATE', '至少提供一个待修改字段');
    }
    const normalized: ShopUpdate = {
      ...(input.platform !== undefined ? { platform: requiredText(input.platform, 'platform') } : {}),
      ...(input.name !== undefined ? { name: requiredText(input.name, 'name') } : {}),
      ...(input.url !== undefined ? { url: await this.protocols.resolveShopUrl(normalizeHttpUrl(input.url)) } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.crawlKey !== undefined ? { crawlKey: input.crawlKey } : {}),
    };
    let expectedSource: (Pick<Shop, 'url' | 'protocol'> & { crawl_key_ciphertext?: string | null }) | undefined;
    if (input.protocol !== undefined || input.url !== undefined || input.crawlKey !== undefined) {
      const current = await this.get(id);
      expectedSource = { url: current.url, protocol: current.protocol };
      if (current.crawl_key_ciphertext !== undefined) expectedSource.crawl_key_ciphertext = current.crawl_key_ciphertext;
      if (current.crawl_key_ciphertext && input.crawlKey === undefined
        && (normalized.url && new URL(normalized.url).origin !== new URL(current.url).origin
          || input.protocol !== undefined && input.protocol !== current.protocol)) {
        throw new DomainValidationError('CRAWL_KEY_SOURCE_CHANGED', '更换采集来源时请重新提交或清除采集密钥');
      }
      if (input.protocol !== undefined || (input.url !== undefined && current.protocol && normalized.url !== current.url) || input.crawlKey) {
        const apiKey = input.crawlKey === undefined ? decryptCrawlKey(current.crawl_key_ciphertext, current.url) : input.crawlKey || undefined;
        (normalized as { protocol?: string }).protocol = await this.protocols.requireMatch(normalized.url ?? current.url,
          input.protocol === undefined ? current.protocol ?? undefined : input.protocol || undefined, ...(apiKey ? [apiKey] : []));
      }
    }
    const shop = await this.shops.update(id, normalized, expectedSource);
    if (!shop) throw new DomainNotFoundError('SHOP_NOT_FOUND', '商铺不存在');
    return shop;
  }

  async remove(id: bigint): Promise<void> {
    if (!(await this.shops.softDelete(id))) {
      throw new DomainNotFoundError('SHOP_NOT_FOUND', '商铺不存在');
    }
  }

  async restore(id: bigint): Promise<Shop> {
    const deleted = await this.shops.findById(id, true);
    if (!deleted) throw new DomainNotFoundError('SHOP_NOT_FOUND', '商铺不存在或未删除');
    if (await this.protocols.resolveShopUrl(deleted.url) !== deleted.url) {
      throw new DomainConflictError('SHOP_SOURCE_CHANGED', '商铺地址已变更，请核对原店铺后重新提交');
    }
    const shop = await this.shops.restore(id, deleted.url);
    if (!shop) throw new DomainNotFoundError('SHOP_NOT_FOUND', '商铺不存在或未删除');
    return shop;
  }

  enqueueRefresh(shopIds: readonly bigint[]): Promise<readonly QueuedFetchRun[]> {
    if (shopIds.length === 0) {
      throw new DomainValidationError('EMPTY_SHOP_IDS', '至少选择一个商铺');
    }
    if (new Set(shopIds).size !== shopIds.length) {
      throw new DomainValidationError('DUPLICATE_SHOP_IDS', '商铺 ID 不能重复');
    }
    return this.shops.enqueueRefresh(shopIds);
  }
}
