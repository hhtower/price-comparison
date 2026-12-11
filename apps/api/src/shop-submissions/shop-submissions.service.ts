import { Inject, Injectable } from '@nestjs/common';
import { DomainConflictError, DomainNotFoundError } from '../common/errors.js';
import { ShopsRepository } from '../shops/shops.repository.js';
import { normalizeHttpUrl, requiredText } from '../shops/shop-input.js';
import { ProtocolDetectionService, type ProtocolDetection } from '../platforms/protocol-detection.service.js';
import { ShopSubmissionsRepository, type ShopSubmission } from './shop-submissions.repository.js';
import { decryptCrawlKey } from '../shops/crawl-key.js';

@Injectable()
export class ShopSubmissionsService {
  constructor(
    @Inject(ShopSubmissionsRepository) private readonly submissions: ShopSubmissionsRepository,
    @Inject(ShopsRepository) private readonly shops: ShopsRepository,
    @Inject(ProtocolDetectionService) private readonly protocols: ProtocolDetectionService,
  ) {}

  create(input: { platform?: string; url: string; name: string; crawlKey?: string }): Promise<ShopSubmission> {
    const name = requiredText(input.name, 'name');
    const url = normalizeHttpUrl(input.url);
    const platform = input.platform?.trim() ?? '';
    return this.submissions.create({ name, url, platform, ...(input.crawlKey ? { crawlKey: input.crawlKey } : {}) }, this.shops);
  }

  listPending(page: number, pageSize: number): Promise<{ items: ShopSubmission[]; total: number }> {
    return this.submissions.listPending(page, pageSize);
  }

  listProtocols() { return this.protocols.list(); }

  async detect(id: bigint, protocol?: string): Promise<ProtocolDetection> {
    const submission = await this.submissions.findById(id);
    if (!submission) throw new DomainNotFoundError('SHOP_SUBMISSION_NOT_FOUND', '商铺提交不存在');
    if (submission.status !== 'pending') throw new DomainConflictError('SHOP_SUBMISSION_ALREADY_REVIEWED', '该商铺提交已审核');
    return this.protocols.detect(submission.url, protocol, undefined, decryptCrawlKey(submission.crawl_key_ciphertext, submission.url));
  }

  async review(id: bigint, action: 'approve' | 'reject', reviewer: string | null, protocol?: string): Promise<ShopSubmission> {
    const submission = await this.submissions.findById(id);
    if (!submission) throw new DomainNotFoundError('SHOP_SUBMISSION_NOT_FOUND', '商铺提交不存在');
    if (submission.status !== 'pending') throw new DomainConflictError('SHOP_SUBMISSION_ALREADY_REVIEWED', '该商铺提交已审核');
    if (action === 'reject') return this.submissions.review(id, 'rejected', reviewer, null);
    const crawlKey = decryptCrawlKey(submission.crawl_key_ciphertext, submission.url);
    const verified = await this.protocols.requireMatch(submission.url, protocol, ...(crawlKey ? [crawlKey] : []));
    const approved = await this.submissions.approve(id, reviewer, (locked, transaction) => {
      if (locked.url !== submission.url) throw new DomainConflictError('SHOP_SUBMISSION_CHANGED', '商铺地址已改变，请重新探测');
      if (locked.crawl_key_ciphertext !== submission.crawl_key_ciphertext) throw new DomainConflictError('SHOP_SUBMISSION_CHANGED', '采集密钥已改变，请重新探测');
      return this.shops.upsert({ platform: locked.platform, url: locked.url, name: locked.name, protocol: verified, enabled: true,
        ...(crawlKey ? { crawlKey } : {}) }, transaction);
    });
    try { await this.shops.enqueueRefresh([approved.shop_id!]); } catch { /* queueing is best effort; approval remains durable */ }
    return approved;
  }
}
