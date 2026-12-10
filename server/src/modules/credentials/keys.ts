// Signing keys (lane 2). Private keys: Ed25519 JWK files `<kid>.jwk` in SIGNING_KEYS_DIR (gitignored, mode 600).
// Public halves: rows in public_keys, written only by the owner-run keys CLI and kept forever (RETIRED keys
// still verify old credentials). kid = RFC 7638 JWK thumbprint (SHA-256, base64url).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, type CryptoKey, type JWK } from 'jose';
import type { Pool } from '../../db/pool.js';

/** A SHA-256 JWK thumbprint: 43 base64url characters. */
export const KID = /^[A-Za-z0-9_-]{43}$/;

// server/src/modules/credentials (or server/dist/modules/credentials) -> repo root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/**
 * SIGNING_KEYS_DIR, a relative value read from the repo root: `npm run dev` runs from server/, where
 * `server/.keys` would land outside the gitignored folder.
 */
export function keysDirFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env.SIGNING_KEYS_DIR?.trim();
  return dir ? path.resolve(REPO_ROOT, dir) : undefined;
}

export const keyFile = (dir: string, kid: string): string => path.join(dir, `${kid}.jwk`);

export type PublicJwk = { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string; alg: 'EdDSA'; use: 'sig' };

/** The public half, built from named fields only, so a private `d` can never be copied out. */
export function publicJwkOf(jwk: { x?: unknown }, kid: string): PublicJwk {
  if (typeof jwk.x !== 'string') throw new Error('public key has no x');
  return { kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid, alg: 'EdDSA', use: 'sig' };
}

/** Reads and checks one private key file. Errors never carry the file's content. */
export async function loadPrivateKey(dir: string, kid: string): Promise<CryptoKey> {
  let jwk: JWK;
  try {
    jwk = JSON.parse(readFileSync(keyFile(dir, kid), 'utf8')) as JWK;
  } catch {
    throw new Error('signing key file is unreadable or not JSON'); // no cause: a JSON error quotes the file
  }
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.d !== 'string' || typeof jwk.x !== 'string')
    throw new Error('signing key file is not an Ed25519 private JWK');
  if ((await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: jwk.x })) !== kid)
    throw new Error('signing key file does not match its kid');
  return (await importJWK(jwk, 'EdDSA')) as CryptoKey;
}

/**
 * Creates a key file and registers its public half as the ACTIVE key; any previous ACTIVE key becomes
 * RETIRED in the same transaction (rotation), so exactly one key signs. Needs the owner role.
 */
export async function generateKey(ownerPool: Pool, dir: string): Promise<{ kid: string; retired: string[] }> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const pub = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(pub);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = keyFile(dir, kid);
  writeFileSync(file, JSON.stringify({ ...(await exportJWK(privateKey)), kid, alg: 'EdDSA', use: 'sig' }), { flag: 'wx', mode: 0o600 });
  const client = await ownerPool.connect();
  try {
    await client.query('BEGIN');
    // Serialises concurrent generate runs, which could otherwise leave two ACTIVE keys.
    await client.query('LOCK TABLE public_keys IN SHARE ROW EXCLUSIVE MODE');
    const retired = await client.query<{ kid: string }>(
      "UPDATE public_keys SET status = 'RETIRED', retired_at = now() WHERE status = 'ACTIVE' RETURNING kid",
    );
    await client.query('INSERT INTO public_keys (kid, public_jwk) VALUES ($1, $2)', [kid, publicJwkOf(pub, kid)]);
    await client.query('COMMIT');
    return { kid, retired: retired.rows.map((r) => r.kid) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    rmSync(file, { force: true }); // never registered, so never used
    throw err;
  } finally {
    client.release();
  }
}

export type KeyRow = { kid: string; status: 'ACTIVE' | 'RETIRED'; createdAt: Date; retiredAt: Date | null; privateFileHere: boolean };

export async function listKeys(pool: Pool, dir: string | undefined): Promise<KeyRow[]> {
  const { rows } = await pool.query<{ kid: string; status: 'ACTIVE' | 'RETIRED'; created_at: Date; retired_at: Date | null }>(
    'SELECT kid, status, created_at, retired_at FROM public_keys ORDER BY created_at, kid',
  );
  return rows.map((r) => ({
    kid: r.kid,
    status: r.status,
    createdAt: r.created_at,
    retiredAt: r.retired_at,
    privateFileHere: dir ? existsSync(keyFile(dir, r.kid)) : false,
  }));
}

/**
 * Generates a key only when no ACTIVE key has its private file in `dir` (idempotent; for the compose
 * migrate step). An ACTIVE key whose file is elsewhere (or lost) is retired by the new one, as in generate.
 */
// shortcut: two ensure runs at the same moment can both generate (the second retires the first; one ACTIVE
// key remains). Compose runs it once per start; move the check inside generateKey's lock if that changes.
export async function ensureKey(ownerPool: Pool, dir: string): Promise<{ kid: string; generated: boolean }> {
  const present = (await listKeys(ownerPool, dir)).find((k) => k.status === 'ACTIVE' && k.privateFileHere);
  if (present) return { kid: present.kid, generated: false };
  return { kid: (await generateKey(ownerPool, dir)).kid, generated: true };
}

/** Marks an ACTIVE key RETIRED. The row stays forever so old credentials keep verifying. */
export async function retireKey(ownerPool: Pool, kid: string): Promise<boolean> {
  if (!KID.test(kid)) return false;
  const r = await ownerPool.query("UPDATE public_keys SET status = 'RETIRED', retired_at = now() WHERE kid = $1 AND status = 'ACTIVE'", [kid]);
  return r.rowCount === 1;
}
