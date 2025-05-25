// API keys: cmk_<8-char prefix>_<32-byte base64url secret>. Only the SHA-256 of the whole key is stored; the key
// itself is returned once, at create. Base64url contains '_' and '-', so a key is parsed by one fixed-length
// pattern, never by splitting on '_'.
import { createHash, randomBytes, randomInt } from 'node:crypto';

const PREFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const API_KEY = /^cmk_([a-z0-9]{8})_([A-Za-z0-9_-]{43})$/;

export function newApiKey(): { key: string; prefix: string; hash: string } {
  let prefix = '';
  for (let i = 0; i < 8; i++) prefix += PREFIX_ALPHABET[randomInt(PREFIX_ALPHABET.length)];
  const key = `cmk_${prefix}_${randomBytes(32).toString('base64url')}`;
  return { key, prefix, hash: hashApiKey(key) };
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Webhook signing secret: whsec_ + 32 random bytes, base64url. The receiver uses the whole string as the HMAC key. */
export function newWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}
