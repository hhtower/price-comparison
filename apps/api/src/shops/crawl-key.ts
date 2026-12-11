import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { DomainValidationError } from '../common/errors.js';

export function validateCrawlKey(value: string): void {
  if (typeof value !== 'string' || value.length > 514 || !/^[A-Za-z0-9._~+/-]+={0,2}$/.test(value)) {
    throw new DomainValidationError('INVALID_CRAWL_KEY', '请提供商家签发的 Bearer 密钥，最多 514 位且不包含空格或换行');
  }
}

function encryptionKey(): Buffer {
  const value = process.env.CRAWLER_KEY_ENCRYPTION_KEY ?? '';
  if (!/^[a-fA-F0-9]{64}$/.test(value)) throw new ServiceUnavailableException('请先配置 CRAWLER_KEY_ENCRYPTION_KEY');
  return Buffer.from(value, 'hex');
}

export function encryptCrawlKey(value: string, url: string): string | null {
  if (value === '') return null;
  validateCrawlKey(value);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  // 密文绑定商铺来源，改域名时必须重新提交密钥。
  cipher.setAAD(Buffer.from(`catalog-json-v1:${new URL(url).origin}`));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return ['1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join('.');
}

export function decryptCrawlKey(value: string | null | undefined, url: string): string | undefined {
  if (!value) return undefined;
  const key = encryptionKey();
  try {
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== '1' || !parts.slice(1).every(part => /^[A-Za-z0-9_-]+$/.test(part))) throw new Error();
    const iv = Buffer.from(parts[1]!, 'base64url'), tag = Buffer.from(parts[2]!, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`catalog-json-v1:${new URL(url).origin}`));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(Buffer.from(parts[3]!, 'base64url')), decipher.final()]).toString('utf8');
    validateCrawlKey(plaintext);
    return plaintext;
  } catch { throw new ServiceUnavailableException('无法解密商铺采集密钥，请重新提交密钥'); }
}
