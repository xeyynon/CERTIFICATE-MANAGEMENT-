// The static verify check, in node (the same WebCrypto Ed25519, DecompressionStream and fetch types as browsers).
// Files are served by a fake fetch keyed by URL; credentials are signed here with a fresh Ed25519 key.
import { beforeAll, describe, expect, it } from 'vitest';
import { checkCertificate, decodeList, isSet, type CheckEnv } from './check';

const STATIC = 'https://static.example.test/';
const APP = 'https://certs.example.test';
const TENANT = '7d4f8a52-3b1e-4c2a-9f6d-1e2b3c4d5e6f';
const LIST_ID = '0b5e7c1a-9d2f-4e8b-a6c3-5f1d2e3b4a59';
const OTHER_LIST_ID = '1c6f8d2b-0e3a-4f9c-b7d4-6a2e3f4c5b60';
const LIST_URL = `${APP}/status/${LIST_ID}`;
const ISSUER = { name: 'Example Institute of Technology', kind: 'institute', website: 'https://iit.example.test' };
const EVENT = 'Data Analytics Hackathon 2026';
const ROLE = 'Winner';
const HOLDER = 'प्रिया शर्मा';
const LONG_NAME = 'Aaravindakshan Venkataramanan Subramaniam Ramachandran Krishnamoorthy Balasubramanian Chandrasekaran Ayyar Iyengar'.padEnd(120, 'x');
const KID = 'Q'.repeat(43);
/** Bitstring Status List v1.0 §2.2 Example 3: an all-zero 16 KB list. */
const SPEC_EXAMPLE_3 = 'uH4sIAAAAAAAAA-3BMQEAAADCoPVPbQwfoAAAAAAAAAAAAAAAAAAAAIC3AYbSVKsAQAAA';

const ids = { a: 'AAAAAAAAAAAAAAAAAAAAAA', b: 'BBBBBBBBBBBBBBBBBBBBBB', c: 'CCCCCCCCCCCCCCCCCCCCCC' };

let keys: CryptoKeyPair;
let otherKeys: CryptoKeyPair;
let jwks: { keys: Record<string, unknown>[] };

function b64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const enc = (v: unknown) => b64(new TextEncoder().encode(JSON.stringify(v)));

async function sign(payload: unknown, opts: { header?: Record<string, unknown>; key?: CryptoKey } = {}): Promise<string> {
  const h = enc(opts.header ?? { alg: 'EdDSA', typ: 'vc+jwt', kid: KID });
  const p = enc(payload);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, opts.key ?? keys.privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64(sig)}`;
}

async function encodeList(bits: Uint8Array<ArrayBuffer>): Promise<string> {
  const gz = new Uint8Array(await new Response(new Blob([bits]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  return `u${b64(gz)}`;
}

type Facts = { holderName?: string; role?: string; eventName?: string; issuedOn?: string; website?: string | null };

/** The credential exactly as the server's buildCredential shapes it. */
function credential(publicId: string, index: number, f: Facts = {}, listUrl = LIST_URL): Record<string, unknown> {
  const website = f.website === undefined ? ISSUER.website : f.website;
  const name = `${f.role ?? ROLE} · ${f.eventName ?? EVENT}`;
  return {
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    id: `${APP}/v/${publicId}`,
    type: ['VerifiableCredential'],
    issuer: { id: `${APP}/issuers/${TENANT}`, name: ISSUER.name, ...(website ? { url: website } : {}) },
    validFrom: `${f.issuedOn ?? '2026-12-09'}T00:00:00Z`,
    name,
    credentialSubject: { name: f.holderName ?? HOLDER, achievement: { name, description: 'Hackathon, 6–11 October 2026' } },
    credentialStatus: { id: `${listUrl}#${index}`, type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: String(index), statusListCredential: listUrl },
  };
}

/** The published v/<id>.json, as the publish worker writes it. */
function record(publicId: string, jwt: string, index: number, over: Record<string, unknown> = {}, f: Facts = {}): Record<string, unknown> {
  return {
    publicId,
    status: 'VALID',
    issuer: { ...ISSUER, website: f.website === undefined ? ISSUER.website : f.website },
    eventName: f.eventName ?? EVENT,
    role: f.role ?? ROLE,
    holderName: f.holderName ?? HOLDER,
    issuedOn: f.issuedOn ?? '2026-12-09',
    statusList: { url: LIST_URL, index },
    credential_jwt: jwt,
    ...over,
  };
}

async function statusList(bits: Uint8Array<ArrayBuffer>, over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return {
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    id: LIST_URL,
    type: ['VerifiableCredential', 'BitstringStatusListCredential'],
    issuer: `${APP}/issuers/${TENANT}`,
    validFrom: '2026-12-10T08:30:00.000Z',
    credentialSubject: { id: `${LIST_URL}#list`, type: 'BitstringStatusList', statusPurpose: 'revocation', encodedList: await encodeList(bits) },
    ...over,
  };
}

type Served = { status?: number; body: string; type?: string };
type Site = { files: Map<string, Served>; requests: Array<{ url: string; init?: RequestInit }>; env: CheckEnv };

function site(files: Record<string, Served | string>, extra: Partial<CheckEnv> = {}): Site {
  const map = new Map(Object.entries(files).map(([k, v]) => [new URL(k, STATIC).toString(), typeof v === 'string' ? { body: v } : v]));
  const requests: Site['requests'] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    const hit = map.get(url);
    if (!hit) return new Response('not found', { status: 404 });
    return new Response(hit.body, { status: hit.status ?? 200, headers: { 'content-type': hit.type ?? 'application/octet-stream' } });
  }) as typeof fetch;
  return { files: map, requests, env: { base: STATIC, fetch: fetchFn, ...extra } };
}

const zeroBits = () => new Uint8Array(16384);

/** One certificate at `index` with a published list; `mutate` edits any file before serving. */
async function published(opts: { publicId?: string; index?: number; bits?: Uint8Array<ArrayBuffer>; facts?: Facts; recordOver?: Record<string, unknown>; listOver?: Record<string, unknown> } = {}) {
  const publicId = opts.publicId ?? ids.a;
  const index = opts.index ?? 5;
  const jwt = await sign(credential(publicId, index, opts.facts));
  return {
    publicId,
    jwt,
    files: {
      [`v/${publicId}.json`]: { body: JSON.stringify(record(publicId, jwt, index, opts.recordOver, opts.facts)), type: 'application/json' },
      '.well-known/jwks.json': { body: JSON.stringify(jwks), type: 'application/json' },
      [`status/${LIST_ID}.jwt`]: await sign(await statusList(opts.bits ?? zeroBits(), opts.listOver)),
    } as Record<string, Served | string>,
  };
}

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  otherKeys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey('jwk', keys.publicKey);
  jwks = { keys: [{ kty: 'OKP', crv: 'Ed25519', x: pub.x, kid: KID, alg: 'EdDSA', use: 'sig' }] };
});

describe('bitstring (Bitstring Status List v1.0 §2.2, §7.1)', () => {
  it('decodes the spec Example 3 encodedList to 16 KB of zero bits', async () => {
    const bits = await decodeList(SPEC_EXAMPLE_3);
    expect(bits.length).toBe(16384);
    expect(bits.every((b) => b === 0)).toBe(true);
  });

  it('index 0 is the most significant bit of byte 0 (index 1 and index 6 read apart)', () => {
    const bits = new Uint8Array(2);
    bits[0] = 0x40; // only index 1
    expect(isSet(bits, 1)).toBe(true);
    expect(isSet(bits, 6)).toBe(false);
    expect(isSet(bits, 0)).toBe(false);
    bits[1] = 0x01; // the last index
    expect(isSet(bits, 15)).toBe(true);
    expect(() => isSet(bits, 16)).toThrow(RangeError);
  });

  it('refuses a list without the multibase "u" prefix, and one that inflates past 16 MB', async () => {
    await expect(decodeList(SPEC_EXAMPLE_3.slice(1))).rejects.toThrow(/multibase/);
    const bomb = await encodeList(new Uint8Array(17 * 1024 * 1024));
    // Mapped to text: a failure must not print 17 MB of bytes.
    expect(await decodeList(bomb).then((b) => `inflated to ${b.length} bytes`, (e: Error) => e.message)).toBe('status list too large');
  });
});

describe('checkCertificate: answers', () => {
  it('a good record, key and clear bit is VALID with the signed facts and the date the list was signed', async () => {
    const p = await published();
    const r = await checkCertificate(p.publicId, site(p.files).env);
    expect(r).toEqual({
      kind: 'VALID',
      facts: { holderName: HOLDER, role: ROLE, eventName: EVENT, issuerName: ISSUER.name, issuerWebsite: ISSUER.website, issuedOn: '2026-12-09' },
      replacedByPublicId: null,
      listAsOf: '2026-12-10T08:30:00.000Z',
      reason: 'signature, facts and status list check out',
    });
  });

  it('Tamil and 120-character names verify byte for byte (the payload is read as UTF-8)', async () => {
    for (const holderName of ['கார்த்திகேயன் சுப்பிரமணியம்', LONG_NAME]) {
      const p = await published({ facts: { holderName, website: null } });
      const r = await checkCertificate(p.publicId, site(p.files).env);
      expect(r.kind).toBe('VALID');
      expect(r.facts).toMatchObject({ holderName, issuerWebsite: null });
    }
  });

  it('the issued date is the first 10 characters of validFrom, never a UTC conversion (+05:30 credentials)', async () => {
    // 2026-12-10 00:30 in India is 2026-12-09 in UTC: converting would show the wrong day or fail the match.
    const jwt = await sign({ ...credential(ids.a, 5, { issuedOn: '2026-12-10' }), validFrom: '2026-12-10T00:30:00+05:30' });
    const p = await published({ facts: { issuedOn: '2026-12-10' } });
    const files = { ...p.files, [`v/${ids.a}.json`]: JSON.stringify(record(ids.a, jwt, 5, {}, { issuedOn: '2026-12-10' })) };
    expect(await checkCertificate(ids.a, site(files).env)).toMatchObject({ kind: 'VALID', facts: { issuedOn: '2026-12-10' } });
  });

  it('the bit at the certificate index makes it REVOKED, read most significant bit first', async () => {
    const bits = zeroBits();
    bits[0] = 0x40; // index 1 only
    bits[16383] = 0x01; // the last index, 131071
    for (const [index, kind] of [[1, 'REVOKED'], [6, 'VALID'], [0, 'VALID'], [131071, 'REVOKED']] as const) {
      const p = await published({ index, bits });
      const r = await checkCertificate(p.publicId, site(p.files).env);
      expect([index, r.kind]).toEqual([index, kind]);
      if (kind === 'REVOKED') expect(r.facts?.holderName).toBe(HOLDER);
    }
  });

  it('a record that says REVOKED is REVOKED even before the published list has the bit', async () => {
    const p = await published({ recordOver: { status: 'REVOKED' } });
    const r = await checkCertificate(p.publicId, site(p.files).env);
    expect(r.kind).toBe('REVOKED');
    expect(r.facts?.holderName).toBe(HOLDER);
  });

  it('a record that says REVOKED stays REVOKED, with no facts, when its signature fails or the keys are missing', async () => {
    const p = await published({ recordOver: { status: 'REVOKED' } });
    const files = { ...p.files, '.well-known/jwks.json': JSON.stringify({ keys: [] }) };
    expect(await checkCertificate(p.publicId, site(files).env)).toMatchObject({ kind: 'REVOKED', facts: null });
    const { ['.well-known/jwks.json']: _gone, ...noKeys } = p.files;
    expect(await checkCertificate(p.publicId, site(noKeys).env)).toMatchObject({ kind: 'REVOKED', facts: null });
  });

  it('REPLACED names the newer certificate only when it is a well-formed id', async () => {
    const p = await published({ recordOver: { status: 'REPLACED', replacedByPublicId: ids.b } });
    expect(await checkCertificate(p.publicId, site(p.files).env)).toMatchObject({ kind: 'REPLACED', replacedByPublicId: ids.b });
    const q = await published({ recordOver: { status: 'REPLACED', replacedByPublicId: 'javascript:alert(1)' } });
    expect(await checkCertificate(q.publicId, site(q.files).env)).toMatchObject({ kind: 'REPLACED', replacedByPublicId: null });
  });
});

describe('checkCertificate: tampering is INVALID and shows no facts', () => {
  it('one changed character in the signed payload', async () => {
    const p = await published();
    const [h, body, s] = p.jwt.split('.') as [string, string, string];
    const edited = new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))).replace('certs.example.test', 'certs.example.tesx');
    const jwt = `${h}.${enc(JSON.parse(edited))}.${s}`;
    const files = { ...p.files, [`v/${p.publicId}.json`]: JSON.stringify(record(p.publicId, jwt, 5)) };
    expect(await checkCertificate(p.publicId, site(files).env)).toMatchObject({ kind: 'INVALID', facts: null, reason: 'credential: bad signature' });
  });

  it('a credential signed by a key that is not in jwks.json, under a known or an unknown kid', async () => {
    const jwt = await sign(credential(ids.a, 5), { key: otherKeys.privateKey });
    const p = await published();
    const files = { ...p.files, [`v/${ids.a}.json`]: JSON.stringify(record(ids.a, jwt, 5)) };
    expect(await checkCertificate(ids.a, site(files).env)).toMatchObject({ kind: 'INVALID', reason: 'credential: bad signature' });
    const unknown = await sign(credential(ids.a, 5), { header: { alg: 'EdDSA', typ: 'vc+jwt', kid: 'Z'.repeat(43) } });
    const files2 = { ...p.files, [`v/${ids.a}.json`]: JSON.stringify(record(ids.a, unknown, 5)) };
    expect(await checkCertificate(ids.a, site(files2).env)).toMatchObject({ kind: 'INVALID', reason: 'unknown kid' });
  });

  it('a header that is not { alg: EdDSA, typ: vc+jwt } or carries crit', async () => {
    const p = await published();
    for (const [header, reason] of [
      [{ alg: 'EdDSA', typ: 'JWT', kid: KID }, 'credential: wrong typ'],
      [{ alg: 'none', typ: 'vc+jwt', kid: KID }, 'credential: wrong alg'],
      [{ alg: 'EdDSA', typ: 'vc+jwt', kid: KID, crit: ['b64'] }, 'credential: unknown critical header'],
    ] as const) {
      const jwt = await sign(credential(ids.a, 5), { header });
      const files = { ...p.files, [`v/${ids.a}.json`]: JSON.stringify(record(ids.a, jwt, 5)) };
      expect(await checkCertificate(ids.a, site(files).env)).toMatchObject({ kind: 'INVALID', reason });
    }
  });

  it('facts in the file that differ from the signed credential (holder, role, event, website, date)', async () => {
    const p = await published();
    for (const [over, reason] of [
      [{ holderName: 'Someone Else' }, 'credential subject does not match'],
      [{ role: 'Participant' }, 'credential achievement does not match'],
      [{ eventName: 'Other Event' }, 'credential achievement does not match'],
      [{ issuer: { ...ISSUER, website: 'https://phish.example.test' } }, 'credential issuer does not match'],
      [{ issuer: { ...ISSUER, name: 'Other Org' } }, 'credential issuer does not match'],
      [{ issuedOn: '2026-12-10' }, 'credential date does not match'],
    ] as const) {
      const files = { ...p.files, [`v/${ids.a}.json`]: JSON.stringify(record(ids.a, p.jwt, 5, over)) };
      expect(await checkCertificate(ids.a, site(files).env)).toMatchObject({ kind: 'INVALID', facts: null, reason });
    }
  });

  it("another certificate's genuine record served under this id", async () => {
    const other = await published({ publicId: ids.b });
    const files = { ...other.files, [`v/${ids.c}.json`]: JSON.stringify(record(ids.c, other.jwt, 5)) };
    expect(await checkCertificate(ids.c, site(files).env)).toMatchObject({ kind: 'INVALID', reason: 'credential id does not match' });
    const copied = { ...other.files, [`v/${ids.c}.json`]: other.files[`v/${ids.b}.json`]! };
    expect(await checkCertificate(ids.c, site(copied).env)).toMatchObject({ kind: 'INVALID', reason: 'record is not this certificate' });
  });

  it('the status list and index come from the signed credential: editing the file does not clear a revoke', async () => {
    const bits = zeroBits();
    bits[0] = 0x04; // index 5
    const p = await published({ index: 5, bits, recordOver: { statusList: { url: LIST_URL, index: 6 } } });
    expect((await checkCertificate(p.publicId, site(p.files).env)).kind).toBe('REVOKED');
  });

  it('a status list with a bad signature, another list id or another purpose', async () => {
    const p = await published();
    const forged = await sign(await statusList(zeroBits()), { key: otherKeys.privateKey });
    expect(await checkCertificate(ids.a, site({ ...p.files, [`status/${LIST_ID}.jwt`]: forged }).env)).toMatchObject({ kind: 'INVALID', reason: 'status list: bad signature' });
    const otherId = await sign(await statusList(zeroBits(), { id: `${APP}/status/${OTHER_LIST_ID}` }));
    expect(await checkCertificate(ids.a, site({ ...p.files, [`status/${LIST_ID}.jwt`]: otherId }).env)).toMatchObject({ kind: 'INVALID', reason: 'status list is not the one the credential names' });
    const suspension = await statusList(zeroBits());
    (suspension.credentialSubject as Record<string, unknown>).statusPurpose = 'suspension';
    expect(await checkCertificate(ids.a, site({ ...p.files, [`status/${LIST_ID}.jwt`]: await sign(suspension) }).env)).toMatchObject({ kind: 'INVALID', reason: 'status list has no revocation bits' });
  });

  it('the list is bound by its signed id, not its issuer form (did:web credential, https list issuer)', async () => {
    const jwt = await sign({ ...credential(ids.a, 5), issuer: { id: `did:web:certs.example.test:orgs:${TENANT}`, name: ISSUER.name, url: ISSUER.website } });
    const p = await published();
    const files = { ...p.files, [`v/${ids.a}.json`]: JSON.stringify(record(ids.a, jwt, 5)) };
    expect((await checkCertificate(ids.a, site(files).env)).kind).toBe('VALID');
  });

  it('a status list shorter than the certificate index', async () => {
    const p = await published({ index: 200, bits: new Uint8Array(16) });
    expect(await checkCertificate(p.publicId, site(p.files).env)).toMatchObject({ kind: 'INVALID', reason: 'status list bits are unreadable or too short' });
  });
});

describe('checkCertificate: not found and failures to check', () => {
  it('an unknown id is NOT_FOUND, also when the host answers a missing file with index.html', async () => {
    const p = await published();
    expect((await checkCertificate(ids.c, site(p.files).env)).kind).toBe('NOT_FOUND');
    const spa = { ...p.files, [`v/${ids.c}.json`]: { body: '<!doctype html><html></html>', type: 'text/html' } };
    expect(await checkCertificate(ids.c, site(spa).env)).toMatchObject({ kind: 'NOT_FOUND', reason: 'no record (HTML fallback)' });
  });

  it('a malformed id is NOT_FOUND without any request', async () => {
    const s = site({});
    expect((await checkCertificate('../../etc/passwd', s.env)).kind).toBe('NOT_FOUND');
    expect(s.requests).toHaveLength(0);
  });

  it('a missing status list or jwks.json is UNAVAILABLE, never VALID', async () => {
    const p = await published();
    const { [`status/${LIST_ID}.jwt`]: _l, ...noList } = p.files;
    expect(await checkCertificate(ids.a, site(noList).env)).toMatchObject({ kind: 'UNAVAILABLE', facts: null });
    const { ['.well-known/jwks.json']: _k, ...noKeys } = p.files;
    expect(await checkCertificate(ids.a, site(noKeys).env)).toMatchObject({ kind: 'UNAVAILABLE', facts: null });
    const broken = { ...p.files, [`v/${ids.a}.json`]: { status: 503, body: '' } };
    expect((await checkCertificate(ids.a, site(broken).env)).kind).toBe('UNAVAILABLE');
  });

  it('a network failure is NETWORK', async () => {
    const env: CheckEnv = { base: STATIC, fetch: (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch };
    expect(await checkCertificate(ids.a, env)).toMatchObject({ kind: 'NETWORK', facts: null });
  });

  it('a browser without Ed25519 is UNSUPPORTED, not INVALID', async () => {
    const p = await published();
    const noEd25519 = Object.create(crypto.subtle, {
      importKey: { value: async () => { throw new DOMException('Unrecognized algorithm name', 'NotSupportedError'); } },
    }) as SubtleCrypto;
    expect(await checkCertificate(ids.a, site(p.files, { subtle: noEd25519 }).env)).toMatchObject({ kind: 'UNSUPPORTED', facts: null });
  });

  it('every request goes to this origin, with cookies omitted and revalidation asked for', async () => {
    const p = await published();
    const s = site(p.files);
    await checkCertificate(ids.a, s.env);
    expect(s.requests.map((r) => r.url)).toEqual([`${STATIC}v/${ids.a}.json`, `${STATIC}.well-known/jwks.json`, `${STATIC}status/${LIST_ID}.jwt`]);
    for (const r of s.requests) expect(r.init).toMatchObject({ credentials: 'omit', cache: 'no-cache' });
  });
});
