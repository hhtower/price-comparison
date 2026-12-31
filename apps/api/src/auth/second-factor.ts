import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateFactors() {
  const secret = Array.from(randomBytes(32), byte => alphabet[byte & 31]).join('');
  const codes = Array.from({ length: 8 }, () => randomBytes(16).toString('hex'));
  return { secret, codes, hashes: codes.map(digest) };
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function factorsConfigured(): boolean {
  const hashes = process.env.ADMIN_RECOVERY_HASHES?.split(',') ?? [];
  return /^[A-Z2-7]{32}$/.test(process.env.ADMIN_TOTP_SECRET ?? '') && new Set(hashes).size === 8
    && hashes.length === 8 && hashes.every(hash => /^[a-f0-9]{64}$/.test(hash));
}

export function totp(secret: string, step: number): string {
  if (!/^[A-Z2-7]{32}$/.test(secret)) throw new Error('Invalid TOTP configuration');
  const bits = Array.from(secret, char => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map(byte => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest();
  const value = mac.readUInt32BE(mac[19] & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

export function verifyFactor(code: string, now = Date.now()) {
  const secret = process.env.ADMIN_TOTP_SECRET;
  if (!secret || !/^[A-Z2-7]{32}$/.test(secret)) return null;
  if (/^\d{6}$/.test(code)) {
    const current = Math.floor(now / 30_000);
    for (const step of [current, current - 1, current + 1]) {
      if (timingSafeEqual(Buffer.from(code), Buffer.from(totp(secret, step)))) return { step };
    }
  } else if (/^[a-f0-9]{32}$/i.test(code)) {
    const recovery = digest(code.toLowerCase());
    if (process.env.ADMIN_RECOVERY_HASHES?.split(',').includes(recovery)) return { recovery };
  }
  return null;
}
