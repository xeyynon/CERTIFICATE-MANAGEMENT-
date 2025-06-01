// Random public ids and holder-link tokens (lead-owned; used by issuance, delivery and verify).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** 128-bit random id, 22 base64url characters: the only public key to a certificate (research/04). */
export function newPublicId(): string {
  return randomBytes(16).toString('base64url');
}

export const PUBLIC_ID = /^[A-Za-z0-9_-]{22}$/;

/** 256-bit random token for the holder link. Only its hash is stored. */
export function newHolderToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashHolderToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time check of a presented token against the stored hash and expiry. */
export function holderTokenMatches(presented: string | undefined, storedHash: string | null, expiresAt: Date | null, now = new Date()): boolean {
  if (!presented || !storedHash || !expiresAt || expiresAt.getTime() <= now.getTime()) return false;
  if (!/^[A-Za-z0-9_-]{43}$/.test(presented)) return false;
  const a = Buffer.from(hashHolderToken(presented), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
