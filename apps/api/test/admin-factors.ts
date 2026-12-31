import { generateFactors, totp } from '../src/auth/second-factor.js';

export function setupAdminFactors() {
  const factors = generateFactors();
  process.env.ADMIN_TOTP_SECRET = factors.secret;
  process.env.ADMIN_RECOVERY_HASHES = factors.hashes.join(',');
  return { ...factors, current: () => totp(factors.secret, Math.floor(Date.now() / 30_000)) };
}
