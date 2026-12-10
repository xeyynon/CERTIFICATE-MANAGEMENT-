// Lane 2: credentials, keys, JWKS (DEC-005, DEC-007). A certificate's credential is a W3C VC 2.0 document
// signed as a compact JWS per VC-JOSE-COSE: protected header { alg: 'EdDSA', typ: 'vc+jwt', kid }, payload =
// the credential itself. Keys: see keys.ts. Verification selects the key by kid from public_keys (ACTIVE or
// RETIRED), so it works with the read-only verify pool.
// Phase 3 (S1, DEC-017): new credentials are OB 3.0-shaped with a did:web issuer (did.ts), and also get a
// Data Integrity copy (data-integrity.ts). The vc+jwt stays the primary format.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { CompactSign, compactVerify, decodeProtectedHeader, importJWK, type CryptoKey } from 'jose';
import express, { type Router } from 'express';
import { z } from 'zod';
import { EVENT_KINDS, HttpError, ORGANISATION_KINDS, type AppModule, type CredentialInput, type ModuleContext, type Signer } from '../../contracts.js';
import type { Pool } from '../../db/pool.js';
import { QUEUES } from '../../jobs.js';
import { log } from '../../log.js';
import { PUBLIC_ID } from '../../tokens.js';
import { OB_CONTEXT, VC_V2_CONTEXT } from './contexts.js';
import { signDataIntegrity, type DataIntegritySigner } from './data-integrity.js';
import { formatEventDates } from './dates.js';
import { TENANT_ID, didDocument, issuerDid, loadPublicKeys, parseOrgDid } from './did.js';
import { CredentialError } from './errors.js';
import { KID, keyFile, keysDirFromEnv, loadPrivateKey, publicJwkOf } from './keys.js';
import { handleResign } from './resign.js';

export { CredentialError } from './errors.js';
export { OB_CONTEXT, VC_V2_CONTEXT } from './contexts.js';
export { issuerDid } from './did.js';
export const CREDENTIAL_TYP = 'vc+jwt';
const KEY_CACHE_MS = 5 * 60_000;
const MAX_JWT_LENGTH = 64_000;

// Text in the signed credential: not blank, length counted in characters like Postgres does.
const text = (max: number) => z.string().regex(/\S/).refine((s) => [...s].length <= max);
const httpUrl = z.url({ protocol: /^https?$/ });

// Validates only: never trims or normalises, because the signed text must equal what issuance writes to
// public_credentials byte for byte (verify compares them).
const Input = z.object({
  tenantId: z.uuid(),
  issuer: z.object({
    name: text(200),
    kind: z.enum(ORGANISATION_KINDS),
    website: z.url({ protocol: /^https$/ }).regex(/^https:\/\//).max(200).nullable(),
  }),
  publicId: z.string().regex(PUBLIC_ID),
  holderName: text(120),
  event: z.object({ name: text(200), kind: z.enum(EVENT_KINDS), startsOn: z.iso.date().nullable(), endsOn: z.iso.date().nullable() }),
  role: text(80),
  issuedOn: z.iso.date(),
  statusListUrl: httpUrl,
  statusIndex: z.number().int().min(0),
});

/** What signCredential accepts: a VC 2.0 document (e.g. the BitstringStatusListCredential). */
const VcDocument = z.looseObject({
  '@context': z.array(z.unknown()).refine((c) => c[0] === VC_V2_CONTEXT),
  type: z.array(z.string()).refine((t) => t.includes('VerifiableCredential')),
});

/**
 * The issuer id of certificates signed before Phase 3, still used by the status list credential (lane 3).
 * Certificates now name `issuerDid()`; old JWS certificates keep this id and still verify (verify never
 * compares the issuer id, only its name and website).
 */
// shortcut: an https URL on our domain that does not resolve; the status list moves to issuerDid() when lane 3 takes the change request in MD/sessions/phase3/s1-standards.md.
export const issuerId = (publicBaseUrl: string, tenantId: string): string => `${publicBaseUrl}/issuers/${tenantId}`;

/** What the holder achieved: "Winner · Hackathon 2026". Verify compares this exact text with the row's role and event. */
export const achievementName = (role: string, eventName: string): string => `${role} · ${eventName}`;

/** "Hackathon, 6–11 October 2026", "Webinar", "6 October 2026"; null when there is nothing true to say. */
export function achievementDescription(event: Pick<CredentialInput['event'], 'kind' | 'startsOn' | 'endsOn'>): string | null {
  const kind = event.kind === 'other' ? null : event.kind.charAt(0).toUpperCase() + event.kind.slice(1);
  const text = [kind, formatEventDates(event.startsOn, event.endsOn)].filter(Boolean).join(', ');
  return text || null;
}

/** UUID version 5 (RFC 9562, SHA-1): the same namespace and name always give the same id. */
export function uuidV5(namespace: string, name: string): string {
  const h = createHash('sha1').update(Buffer.from(namespace.replaceAll('-', ''), 'hex')).update(name, 'utf8').digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** The signed facts of one certificate, the only input of the OB 3.0 shape. */
type Facts = {
  id: string;
  tenantId: string;
  issuerDid: string;
  issuer: { name: string; url?: string };
  validFrom: string;
  /** achievementName(role, event name) */
  name: string;
  description: string | null;
  holderName: string;
  credentialStatus: Record<string, unknown>;
};

/**
 * The OB 3.0 credential (OpenBadgeCredential, VC 2.0). Every value comes from the signed facts:
 * - achievement id: a UUID v5 of the organisation and the achievement name, so everyone with the same role
 *   at the same event shares it;
 * - description: the event kind and dates, or the achievement name when there are none (OB requires one);
 * - criteria: what the organisation did, in plain words;
 * - subject identifier: the holder's name, unhashed (OB needs an id or an identifier; the name is already
 *   in the credential, so nothing new is disclosed).
 * Optional facts (website) are left out, never blank.
 */
function openBadge(f: Facts): Record<string, unknown> {
  return {
    '@context': [VC_V2_CONTEXT, OB_CONTEXT],
    id: f.id,
    type: ['VerifiableCredential', 'OpenBadgeCredential'],
    issuer: { id: f.issuerDid, type: ['Profile'], name: f.issuer.name, ...(f.issuer.url ? { url: f.issuer.url } : {}) },
    validFrom: f.validFrom,
    name: f.name,
    credentialSubject: {
      type: ['AchievementSubject'],
      name: f.holderName,
      identifier: [{ type: 'IdentityObject', identityHash: f.holderName, identityType: 'name', hashed: false }],
      achievement: {
        id: `urn:uuid:${uuidV5(f.tenantId, f.name)}`,
        type: ['Achievement'],
        name: f.name,
        description: f.description ?? f.name,
        criteria: { narrative: `${f.issuer.name} issued this to each person it recorded as ${f.name}.` },
      },
    },
    credentialStatus: f.credentialStatus,
  };
}

/**
 * The credential for one certificate: OB 3.0 shape, VC 2.0, issuer = the organisation's did:web.
 * `validFrom` is the certificate's calendar date in India (issuance's issuedOnFor uses Asia/Kolkata), so
 * the moment is never in the future when it is signed.
 */
export function buildCredential(input: CredentialInput, publicBaseUrl: string): Record<string, unknown> {
  return openBadge({
    id: `${publicBaseUrl}/v/${input.publicId}`,
    tenantId: input.tenantId,
    issuerDid: issuerDid(publicBaseUrl, input.tenantId),
    issuer: { name: input.issuer.name, ...(input.issuer.website ? { url: input.issuer.website } : {}) },
    validFrom: `${input.issuedOn}T00:00:00+05:30`,
    name: achievementName(input.role, input.event.name),
    description: achievementDescription(input.event),
    holderName: input.holderName,
    credentialStatus: {
      id: `${input.statusListUrl}#${input.statusIndex}`,
      type: 'BitstringStatusListEntry',
      statusPurpose: 'revocation',
      statusListIndex: String(input.statusIndex),
      statusListCredential: input.statusListUrl,
    },
  });
}

/** Exactly what the pre-Phase 3 buildCredential signed (plain VC 2.0); anything else is refused. */
const LegacyCredential = z.strictObject({
  '@context': z.tuple([z.literal(VC_V2_CONTEXT)]),
  id: z.string(),
  type: z.tuple([z.literal('VerifiableCredential')]),
  issuer: z.strictObject({ id: z.string(), name: z.string(), url: z.string().optional() }),
  validFrom: z.string(),
  name: z.string(),
  credentialSubject: z.strictObject({ name: z.string(), achievement: z.strictObject({ name: z.string(), description: z.string().optional() }) }),
  credentialStatus: z.record(z.string(), z.unknown()),
}).refine((c) => c.name === c.credentialSubject.achievement.name);

/**
 * The OB 3.0 credential of an old certificate's signed facts: same id, names, website, date and status
 * entry; the issuer becomes the organisation's DID (a Data Integrity proof must be by its issuer's key).
 */
export function openBadgeFromLegacy(payload: Record<string, unknown>, tenantId: string, publicBaseUrl: string): Record<string, unknown> {
  const p = LegacyCredential.safeParse(payload);
  if (!p.success) throw new CredentialError('NOT_A_KNOWN_SHAPE');
  const c = p.data;
  return openBadge({
    id: c.id,
    tenantId,
    issuerDid: issuerDid(publicBaseUrl, tenantId),
    issuer: { name: c.issuer.name, ...(c.issuer.url ? { url: c.issuer.url } : {}) },
    validFrom: c.validFrom,
    name: c.name,
    description: c.credentialSubject.achievement.description ?? null,
    holderName: c.credentialSubject.name,
    credentialStatus: c.credentialStatus,
  });
}

const isOpenBadge = (c: Record<string, unknown>) => Array.isArray(c['@context']) && c['@context'].includes(OB_CONTEXT);

export type SignerOptions = {
  /** Folder with private key files; unset = this process can only verify (ROLE=verify). */
  keysDir?: string;
  publicBaseUrl?: string;
  now?: () => number;
};

const NO_KEY_HINT = 'run: npx tsx server/src/modules/credentials/keys-cli.ts generate';

function failSigning(reason: string, hint?: string): never {
  log('error', 'credentials: cannot sign', { reason, ...(hint ? { hint } : {}) });
  throw new Error(`credentials: ${reason}`);
}

export function createSigner(
  pool: Pool,
  opts: SignerOptions = { keysDir: keysDirFromEnv(), publicBaseUrl: process.env.PUBLIC_BASE_URL },
): Signer & DataIntegritySigner {
  const now = opts.now ?? Date.now;
  const { keysDir } = opts;
  let baseUrl: string | undefined;

  // A signing process (SIGNING_KEYS_DIR set) fails at startup when it has no key or no base URL.
  if (keysDir) {
    if (!existsSync(keysDir) || !readdirSync(keysDir).some((f) => f.endsWith('.jwk')))
      failSigning('NO_SIGNING_KEY_FILE', `no private key file in SIGNING_KEYS_DIR; ${NO_KEY_HINT}`);
    const parsed = httpUrl.safeParse(opts.publicBaseUrl);
    if (!parsed.success) failSigning('PUBLIC_BASE_URL_INVALID', 'set PUBLIC_BASE_URL to the http(s) address people open');
    baseUrl = parsed.data.replace(/\/+$/, '');
  }

  const privateKeys = new Map<string, CryptoKey>(); // by kid; a file never changes for its kid
  const publicKeys = new Map<string, { key: CryptoKey; until: number }>();

  /** The single ACTIVE key whose private file is here. Checked against the DB on every signature, so a retired key never signs. */
  async function signingKey(): Promise<{ kid: string; key: CryptoKey }> {
    if (!keysDir) failSigning('SIGNING_KEYS_DIR_UNSET');
    const { rows } = await pool.query<{ kid: string }>("SELECT kid FROM public_keys WHERE status = 'ACTIVE'");
    const usable = rows.filter((r) => existsSync(keyFile(keysDir, r.kid)));
    if (usable.length === 0) failSigning('NO_ACTIVE_KEY', `no ACTIVE key has a private key file here; ${NO_KEY_HINT}`);
    if (usable.length > 1) failSigning('MULTIPLE_ACTIVE_KEYS', 'retire all but one with keys-cli retire <kid>');
    const kid = usable[0]!.kid;
    let key = privateKeys.get(kid);
    if (!key) {
      key = await loadPrivateKey(keysDir, kid).catch(() =>
        failSigning('KEY_FILE_INVALID', `the private key file for ACTIVE kid ${kid} is unreadable, corrupt or does not match its kid`),
      );
      privateKeys.set(kid, key);
    }
    return { kid, key };
  }

  async function sign(credential: Record<string, unknown>): Promise<{ jwt: string; kid: string }> {
    const { kid, key } = await signingKey();
    const jwt = await new CompactSign(new TextEncoder().encode(JSON.stringify(credential)))
      .setProtectedHeader({ alg: 'EdDSA', typ: CREDENTIAL_TYP, kid })
      .sign(key);
    return { jwt, kid };
  }

  async function verifyKey(kid: string): Promise<CryptoKey> {
    const hit = publicKeys.get(kid);
    if (hit && hit.until > now()) return hit.key;
    const { rows } = await pool.query<{ public_jwk: Record<string, unknown> }>(
      "SELECT public_jwk FROM public_keys WHERE kid = $1 AND status IN ('ACTIVE', 'RETIRED')",
      [kid],
    );
    if (!rows[0]) throw new CredentialError('UNKNOWN_KID'); // not cached, so a new key verifies at once
    const key = (await importJWK(publicJwkOf(rows[0].public_jwk, kid), 'EdDSA')) as CryptoKey;
    // shortcut: per-process key cache for 5 minutes; a key row removed from public_keys still verifies here until it expires. Add explicit invalidation if keys are ever withdrawn for compromise.
    publicKeys.set(kid, { key, until: now() + KEY_CACHE_MS });
    return key;
  }

  return {
    async issueCredential(input) {
      const parsed = Input.safeParse(input);
      if (!parsed.success) throw new CredentialError('INVALID_INPUT');
      if (!baseUrl) failSigning('SIGNING_KEYS_DIR_UNSET');
      const credential = buildCredential(parsed.data, baseUrl);
      return { ...(await sign(credential)), credential };
    },

    async addDataIntegrity(tenantId, credential) {
      if (!z.uuid().safeParse(tenantId).success || !credential || typeof credential !== 'object') throw new CredentialError('INVALID_INPUT');
      if (!baseUrl) failSigning('SIGNING_KEYS_DIR_UNSET');
      const doc = isOpenBadge(credential) ? credential : openBadgeFromLegacy(credential, tenantId, baseUrl);
      const issuer = doc.issuer as { id?: unknown } | undefined;
      const did = parseOrgDid(issuer?.id);
      if (!did || did.kid !== null || did.tenantId !== tenantId) throw new CredentialError('INVALID_INPUT');
      const { kid, key } = await signingKey();
      return signDataIntegrity(doc, did.did, kid, key);
    },

    async signCredential(tenantId, credential) {
      if (!z.uuid().safeParse(tenantId).success || !VcDocument.safeParse(credential).success) throw new CredentialError('INVALID_INPUT');
      return sign(credential);
    },

    async verifyCredential(jwt) {
      if (typeof jwt !== 'string' || jwt.length > MAX_JWT_LENGTH) throw new CredentialError('MALFORMED');
      let header: ReturnType<typeof decodeProtectedHeader>;
      try {
        header = decodeProtectedHeader(jwt);
      } catch {
        throw new CredentialError('MALFORMED');
      }
      if (header.typ !== CREDENTIAL_TYP) throw new CredentialError('WRONG_TYP');
      if (header.alg !== 'EdDSA') throw new CredentialError('WRONG_ALG');
      if (typeof header.kid !== 'string' || !KID.test(header.kid)) throw new CredentialError('UNKNOWN_KID');
      const key = await verifyKey(header.kid);
      const verified = await compactVerify(jwt, key, { algorithms: ['EdDSA'] }).catch(() => {
        throw new CredentialError('BAD_SIGNATURE');
      });
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(verified.payload));
      } catch {
        throw new CredentialError('BAD_PAYLOAD');
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new CredentialError('BAD_PAYLOAD');
      return { payload: payload as Record<string, unknown>, kid: header.kid };
    },
  };
}

/** `publicBaseUrl`: PUBLIC_BASE_URL without a trailing slash, or null (then did.json answers 503). */
export function createCredentialsRouter(ctx: ModuleContext, publicBaseUrl: string | null): Router {
  const router = express.Router();
  // Every key that ever signed (ACTIVE + RETIRED), public halves only.
  router.get('/.well-known/jwks.json', async (_req, res) => {
    const { rows } = await ctx.pool.query<{ kid: string; public_jwk: Record<string, unknown> }>(
      "SELECT kid, public_jwk FROM public_keys WHERE status IN ('ACTIVE', 'RETIRED') ORDER BY created_at, kid",
    );
    res.set('Cache-Control', 'public, max-age=300').json({ keys: rows.map((r) => publicJwkOf(r.public_jwk, r.kid)) });
  });
  // did:web resolution of an organisation that has issued: the same keys as the JWKS, as Multikey.
  router.get('/orgs/:tenantId/did.json', async (req, res) => {
    const { tenantId } = req.params;
    if (!TENANT_ID.test(tenantId)) throw new HttpError(404, 'NOT_FOUND');
    if (!publicBaseUrl) throw new HttpError(503, 'NOT_CONFIGURED');
    const issued = await ctx.pool.query('SELECT 1 FROM public_credentials WHERE tenant_id = $1 LIMIT 1', [tenantId]);
    if (!issued.rowCount) throw new HttpError(404, 'NOT_FOUND');
    const doc = await didDocument(issuerDid(publicBaseUrl, tenantId), await loadPublicKeys(ctx.pool));
    // Public key material only, no cookies: any wallet or verifier page may read it.
    res.set('Cache-Control', 'public, max-age=300').set('Access-Control-Allow-Origin', '*').json(doc);
  });
  return router;
}

export const credentialsModule: AppModule = {
  name: 'credentials',
  publicInVerifyRole: true,
  publicRouter: (ctx) => {
    const base = httpUrl.safeParse(process.env.PUBLIC_BASE_URL);
    if (!base.success) log('warn', 'credentials: PUBLIC_BASE_URL unset or invalid, did.json answers 503');
    return createCredentialsRouter(ctx, base.success ? base.data.replace(/\/+$/, '') : null);
  },
  workers: [{ queue: QUEUES.resignCredentials, handle: handleResign }],
};
