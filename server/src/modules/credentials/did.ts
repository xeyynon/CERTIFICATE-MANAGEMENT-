// did:web per organisation (Phase 3, S1). The issuer of a Data Integrity credential is
// `did:web:<host>[:<base path segments>]:orgs:<tenantId>`, built from PUBLIC_BASE_URL. A port is part of
// the host and is percent-encoded (`127.0.0.1%3A4100`), as the did:web spec says. The DID resolves to
// `https://<host>[/<base path>]/orgs/<tenantId>/did.json` (always https: an http base URL gives a DID that
// only our own loader resolves). Its document lists the platform's ACTIVE and RETIRED Ed25519 keys as
// Multikey verification methods with id `<did>#<kid>`: the same kid as the JWS header and the JWKS.
import { fromJwk } from '@digitalbazaar/ed25519-multikey';
import type { Pool } from '../../db/pool.js';
import { DID_CONTEXT, MULTIKEY_CONTEXT, type DidResolver } from './contexts.js';
import { KID } from './keys.js';

export const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// did:web:<host>(:<segment>)*:orgs:<uuid>, optionally #<kid>. Segments are percent-encoded, never ':' or '#'.
const ORG_DID_URL = /^(did:web:[A-Za-z0-9.%_~-]+(?::[A-Za-z0-9.%_~-]+)*:orgs:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))(?:#([A-Za-z0-9_-]{43}))?$/;

/** `did:web:<host>[:<path segments>]` for a base URL, e.g. http://127.0.0.1:4100 -> did:web:127.0.0.1%3A4100. */
export function didWebOf(baseUrl: string): string {
  const u = new URL(baseUrl);
  const segments = u.pathname.split('/').filter(Boolean).map((s) => encodeURIComponent(decodeURIComponent(s)));
  return ['did:web', encodeURIComponent(u.host), ...segments].join(':');
}

/** The issuer DID of one organisation. */
export const issuerDid = (publicBaseUrl: string, tenantId: string): string => `${didWebOf(publicBaseUrl)}:orgs:${tenantId}`;

/** Splits an organisation DID or DID URL; null when it is not one. */
export function parseOrgDid(url: unknown): { did: string; tenantId: string; kid: string | null } | null {
  const m = typeof url === 'string' ? ORG_DID_URL.exec(url) : null;
  return m ? { did: m[1]!, tenantId: m[2]!, kid: m[3] ?? null } : null;
}

export type PublicKeyRow = { kid: string; public_jwk: { x?: unknown } };

/** Every key that ever signed (ACTIVE + RETIRED), oldest first, as the JWKS lists them. */
export async function loadPublicKeys(pool: Pool): Promise<PublicKeyRow[]> {
  const { rows } = await pool.query<PublicKeyRow>(
    "SELECT kid, public_jwk FROM public_keys WHERE status IN ('ACTIVE', 'RETIRED') ORDER BY created_at, kid",
  );
  return rows.filter((r) => KID.test(r.kid) && typeof r.public_jwk.x === 'string');
}

export type DidDocument = {
  '@context': string[];
  id: string;
  verificationMethod: { id: string; type: 'Multikey'; controller: string; publicKeyMultibase: string }[];
  assertionMethod: string[];
};

/** The DID document for `did` (pure: S2 can write the same file statically). */
export async function didDocument(did: string, keys: PublicKeyRow[]): Promise<DidDocument> {
  const verificationMethod = await Promise.all(
    keys.map(async (k) => ({
      id: `${did}#${k.kid}`,
      type: 'Multikey' as const,
      controller: did,
      publicKeyMultibase: (await fromJwk({ jwk: { kty: 'OKP', crv: 'Ed25519', x: String(k.public_jwk.x) } })).publicKeyMultibase,
    })),
  );
  return { '@context': [DID_CONTEXT, MULTIKEY_CONTEXT], id: did, verificationMethod, assertionMethod: verificationMethod.map((m) => m.id) };
}

/**
 * Resolves organisation DIDs from our own key registry, never over the network. Any host is accepted:
 * trust comes from public_keys (as for the JWS kid), so a credential stays verifiable here after
 * PUBLIC_BASE_URL changes. Verify binds the DID's tenant to the certificate's row.
 */
export function localDidResolver(keys: PublicKeyRow[]): DidResolver {
  return async (url) => {
    const parsed = parseOrgDid(url);
    if (!parsed) return undefined;
    const doc = await didDocument(parsed.did, keys);
    if (parsed.kid === null) return doc;
    const method = doc.verificationMethod.find((m) => m.id === url);
    return method ? { '@context': doc['@context'], ...method } : undefined;
  };
}
