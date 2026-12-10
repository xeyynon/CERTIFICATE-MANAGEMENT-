// The static verify check (Phase 3, lane S2). Runs in the browser against static files only:
//   v/<publicId>.json        the published record (facts, credential_jwt, status list entry)
//   .well-known/jwks.json    the issuer's public keys
//   status/<id>.jwt          the signed Bitstring Status List
// No server code, no imports, no third-party requests. WebCrypto Ed25519 checks the JWS (no library:
// nothing to bundle or trust, and every current browser has it). Tested in node (same WebCrypto) in check.test.ts.

/** Same rule as the server's PUBLIC_ID: 22 base64url characters (128 random bits). */
export const PUBLIC_ID = /^[A-Za-z0-9_-]{22}$/;

export type Kind = 'VALID' | 'REVOKED' | 'REPLACED' | 'INVALID' | 'NOT_FOUND' | 'NETWORK' | 'UNAVAILABLE' | 'UNSUPPORTED';

/** Shown only when every one of them equals the signed credential. The organisation kind is not signed, so it is not shown. */
export type Facts = { holderName: string; role: string; eventName: string; issuerName: string; issuerWebsite: string | null; issuedOn: string };

export type Outcome = {
  kind: Kind;
  facts: Facts | null;
  /** REPLACED only: the newer certificate, when the issuer named it. */
  replacedByPublicId: string | null;
  /** When the revocation list that was read was signed (its validFrom); null when no list was read. */
  listAsOf: string | null;
  /** Why, for tests and the console; never personal data. */
  reason: string;
};

export type CheckEnv = {
  /** Origin root of the static copy, with a trailing slash (e.g. `https://verify.example.org/`). */
  base: string;
  fetch?: typeof fetch;
  subtle?: SubtleCrypto;
};

const MAX_RECORD_BYTES = 512 * 1024;
const MAX_JWKS_BYTES = 256 * 1024;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
/** Same cap as the server's decodeList: a hostile list can't expand without bound. */
const MAX_LIST_BITS_BYTES = 16 * 1024 * 1024;
const STATUS_LIST_URL = /\/status\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** RFC 8032 §7.1 test 1 public key: imported once to tell "this browser has no Ed25519" apart from a bad key. */
const PROBE_X = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';

/** A stop with a final answer. */
class Stop extends Error {
  constructor(
    readonly kind: Kind,
    readonly reason: string,
  ) {
    super(reason);
  }
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

export function base64urlBytes(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** encodedList = multibase base64url ("u") of the GZIP-compressed bitstring (Bitstring Status List v1.0 §2.2). */
export async function decodeList(encoded: string): Promise<Uint8Array> {
  if (!/^u[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('encodedList must be multibase base64url ("u" prefix)');
  const stream = new Blob([base64urlBytes(encoded.slice(1))]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_LIST_BITS_BYTES) {
      await reader.cancel();
      throw new Error('status list too large');
    }
    chunks.push(value);
  }
  const bits = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bits.set(c, at);
    at += c.length;
  }
  return bits;
}

/** Index 0 is the left-most bit: the most significant bit of the first byte (spec §7.1). */
export function isSet(bits: Uint8Array, index: number): boolean {
  if (!Number.isInteger(index) || index < 0 || index >= bits.length * 8) throw new RangeError('status index out of range');
  return (bits[index >> 3]! & (0x80 >> (index & 7))) !== 0;
}

/** The facts the page shows must be the signed ones (the browser twin of the server's credentialMatchesRow). */
export function signedFacts(payload: Record<string, unknown>, publicId: string, file: Record<string, unknown>): Facts | string {
  const id = payload.id;
  if (typeof id !== 'string' || !id.endsWith(`/v/${publicId}`)) return 'credential id does not match';
  const raw = payload.credentialSubject;
  const subject = obj(Array.isArray(raw) ? raw[0] : raw);
  const holderName = file.holderName;
  if (!subject || typeof holderName !== 'string' || subject.name !== holderName) return 'credential subject does not match';
  const { role, eventName } = file;
  const achievement = obj(subject.achievement);
  if (!achievement || typeof role !== 'string' || typeof eventName !== 'string' || achievement.name !== `${role} · ${eventName}`)
    return 'credential achievement does not match';
  const issuer = obj(payload.issuer);
  const fileIssuer = obj(file.issuer);
  const issuerName = fileIssuer?.name;
  const issuerWebsite = fileIssuer?.website ?? null;
  if (!issuer || typeof issuerName !== 'string' || issuer.name !== issuerName || (issuer.url ?? null) !== issuerWebsite || (issuerWebsite !== null && typeof issuerWebsite !== 'string'))
    return 'credential issuer does not match';
  const issuedOn = file.issuedOn;
  if (typeof issuedOn !== 'string' || typeof payload.validFrom !== 'string' || !payload.validFrom.startsWith(`${issuedOn}T`)) return 'credential date does not match';
  return { holderName, role, eventName, issuerName, issuerWebsite, issuedOn };
}

/** Checks one certificate from the static copy. Never throws: every path ends in one Outcome. */
export async function checkCertificate(publicId: string, env: CheckEnv): Promise<Outcome> {
  const doFetch = env.fetch ?? globalThis.fetch.bind(globalThis);
  const subtle = env.subtle ?? globalThis.crypto?.subtle;
  const out = (kind: Kind, reason: string, more: Partial<Outcome> = {}): Outcome => ({ kind, facts: null, replacedByPublicId: null, listAsOf: null, reason, ...more });

  /** GET a file from this origin; no cookies; revalidated so a revoke shows as soon as the host has it. */
  async function get(path: string, max: number): Promise<{ status: number; type: string; text: string }> {
    let res: Response;
    try {
      res = await doFetch(new URL(path, env.base).toString(), { credentials: 'omit', cache: 'no-cache' });
    } catch {
      throw new Stop('NETWORK', `cannot reach ${path}`);
    }
    if (!res.ok) return { status: res.status, type: '', text: '' };
    const buf = await res.arrayBuffer().catch(() => {
      throw new Stop('NETWORK', `cannot read ${path}`);
    });
    if (buf.byteLength > max) throw new Stop('INVALID', `${path} is too large`);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      throw new Stop('INVALID', `${path} is not UTF-8`);
    }
    return { status: res.status, type: res.headers.get('content-type') ?? '', text };
  }

  let jwks: Record<string, unknown>[] | null = null;
  async function keyFor(kid: string): Promise<CryptoKey> {
    if (!subtle) throw new Stop('UNSUPPORTED', 'no WebCrypto');
    if (!jwks) {
      const r = await get('.well-known/jwks.json', MAX_JWKS_BYTES);
      if (r.status !== 200) throw new Stop('UNAVAILABLE', `jwks.json answered ${r.status}`);
      let keys: unknown;
      try {
        keys = obj(JSON.parse(r.text))?.keys;
      } catch {
        keys = null;
      }
      if (!Array.isArray(keys)) throw new Stop('UNAVAILABLE', 'jwks.json is not a key set');
      jwks = keys.map(obj).filter((k): k is Record<string, unknown> => k !== null);
      try {
        await subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: PROBE_X }, { name: 'Ed25519' }, false, ['verify']);
      } catch {
        throw new Stop('UNSUPPORTED', 'this browser has no Ed25519');
      }
    }
    const jwk = jwks.find((k) => k.kid === kid && k.kty === 'OKP' && k.crv === 'Ed25519' && typeof k.x === 'string');
    if (!jwk) throw new Stop('INVALID', 'unknown kid');
    try {
      // Only the public fields: never trust key_ops or ext from a file.
      return await subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: jwk.x as string }, { name: 'Ed25519' }, false, ['verify']);
    } catch {
      throw new Stop('INVALID', 'published key is not a valid Ed25519 key');
    }
  }

  /** A compact JWS as the server signs it: { alg: 'EdDSA', typ: 'vc+jwt', kid }; returns the payload object. */
  async function verifyJws(jwt: unknown, what: string): Promise<Record<string, unknown>> {
    if (typeof jwt !== 'string') throw new Stop('INVALID', `${what}: no JWS`);
    const parts = jwt.trim().split('.');
    if (parts.length !== 3) throw new Stop('INVALID', `${what}: not a compact JWS`);
    const [h, p, s] = parts as [string, string, string];
    let header: Record<string, unknown> | null;
    let payload: Record<string, unknown> | null;
    let sig: Uint8Array<ArrayBuffer>;
    try {
      const utf8 = new TextDecoder('utf-8', { fatal: true });
      header = obj(JSON.parse(utf8.decode(base64urlBytes(h))));
      payload = obj(JSON.parse(utf8.decode(base64urlBytes(p))));
      sig = base64urlBytes(s);
    } catch {
      throw new Stop('INVALID', `${what}: malformed`);
    }
    if (!header || !payload) throw new Stop('INVALID', `${what}: malformed`);
    if (header.typ !== 'vc+jwt') throw new Stop('INVALID', `${what}: wrong typ`);
    if (header.alg !== 'EdDSA') throw new Stop('INVALID', `${what}: wrong alg`);
    if (typeof header.kid !== 'string') throw new Stop('INVALID', `${what}: no kid`);
    if (header.crit !== undefined) throw new Stop('INVALID', `${what}: unknown critical header`);
    const key = await keyFor(header.kid);
    const ok = await subtle!.verify({ name: 'Ed25519' }, key, sig, new TextEncoder().encode(`${h}.${p}`)).catch(() => false);
    if (!ok) throw new Stop('INVALID', `${what}: bad signature`);
    return payload;
  }

  if (!PUBLIC_ID.test(publicId)) return out('NOT_FOUND', 'malformed id');
  let fileStatus: 'VALID' | 'REVOKED' | 'REPLACED' = 'VALID';
  let replacedByPublicId: string | null = null;
  try {
    const r = await get(`v/${publicId}.json`, MAX_RECORD_BYTES);
    if (r.status === 404 || r.status === 410) return out('NOT_FOUND', 'no record');
    if (r.status !== 200) return out('UNAVAILABLE', `record answered ${r.status}`);
    // A static host that falls back to index.html for a missing file answers 200 with HTML.
    if (/text\/html/i.test(r.type) || /^\s*</.test(r.text)) return out('NOT_FOUND', 'no record (HTML fallback)');
    let file: Record<string, unknown> | null;
    try {
      file = obj(JSON.parse(r.text));
    } catch {
      file = null;
    }
    if (!file || file.publicId !== publicId) return out('INVALID', 'record is not this certificate');
    if (file.status !== 'VALID' && file.status !== 'REVOKED' && file.status !== 'REPLACED') return out('INVALID', 'record has no known status');
    fileStatus = file.status;
    if (fileStatus === 'REPLACED' && typeof file.replacedByPublicId === 'string' && PUBLIC_ID.test(file.replacedByPublicId)) replacedByPublicId = file.replacedByPublicId;

    // Revoked or replaced is reported as such whatever the signature says (never shown as valid); facts only when signed.
    let payload: Record<string, unknown>;
    let facts: Facts;
    try {
      payload = await verifyJws(file.credential_jwt, 'credential');
      const f = signedFacts(payload, publicId, file);
      if (typeof f === 'string') throw new Stop('INVALID', f);
      facts = f;
    } catch (err) {
      if (err instanceof Stop && err.kind === 'INVALID' && fileStatus !== 'VALID') return out(fileStatus, `record says ${fileStatus}; ${err.reason}`, { replacedByPublicId });
      throw err;
    }
    if (fileStatus !== 'VALID') return out(fileStatus, `record says ${fileStatus}`, { facts, replacedByPublicId });

    // The status list and index come from the signed credential only (an edited file can't point elsewhere).
    const rawStatus = payload.credentialStatus;
    const entry = (Array.isArray(rawStatus) ? rawStatus : [rawStatus]).map(obj).find((e) => e?.type === 'BitstringStatusListEntry' && e.statusPurpose === 'revocation');
    const listUrl = entry?.statusListCredential;
    const indexText = entry?.statusListIndex;
    const listId = typeof listUrl === 'string' ? STATUS_LIST_URL.exec(listUrl)?.[1] : undefined;
    if (!entry || !listId || typeof indexText !== 'string' || !/^\d{1,9}$/.test(indexText)) return out('INVALID', 'credential has no usable revocation entry');

    const l = await get(`status/${listId}.jwt`, MAX_LIST_BYTES);
    if (l.status !== 200 || /text\/html/i.test(l.type) || /^\s*</.test(l.text)) return out('UNAVAILABLE', `status list answered ${l.status}`);
    const list = await verifyJws(l.text, 'status list');
    const types = list.type;
    const subject = obj(list.credentialSubject);
    // The signed credential names its list by URL, and the list signs its own id: that binds them. The issuer is
    // not compared: certificates now name a did:web issuer (S1) while lists keep the https issuer id.
    // shortcut: no issuer comparison and no validUntil check (our lists carry none); add both when lists are signed with the did:web issuer and get a validity window.
    if (list.id !== listUrl) return out('INVALID', 'status list is not the one the credential names');
    if (!Array.isArray(types) || !types.includes('BitstringStatusListCredential')) return out('INVALID', 'not a status list credential');
    if (!subject || subject.statusPurpose !== 'revocation' || typeof subject.encodedList !== 'string') return out('INVALID', 'status list has no revocation bits');
    let revoked: boolean;
    try {
      revoked = isSet(await decodeList(subject.encodedList), Number(indexText));
    } catch {
      return out('INVALID', 'status list bits are unreadable or too short');
    }
    const listAsOf = typeof list.validFrom === 'string' ? list.validFrom : null;
    return revoked ? out('REVOKED', 'bit set', { facts, listAsOf }) : out('VALID', 'signature, facts and status list check out', { facts, listAsOf });
  } catch (err) {
    if (err instanceof Stop) {
      // Keys missing or unreadable says nothing about the certificate, but a revoked record is still revoked.
      if (fileStatus !== 'VALID' && err.kind !== 'INVALID') return out(fileStatus, `record says ${fileStatus}; ${err.reason}`, { replacedByPublicId });
      return out(err.kind, err.reason);
    }
    return out('UNAVAILABLE', 'unexpected error');
  }
}
