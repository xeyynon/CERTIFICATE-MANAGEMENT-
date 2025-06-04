// Lane 2: credentials, keys and JWKS against real Postgres (public_keys). Keys are generated per run in
// temporary folders; no key is ever committed.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompactSign, calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK } from 'jose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { CredentialInput, Services, Signer } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { CredentialError, createSigner, credentialsModule, uuidV5 } from '../src/modules/credentials/index.js';
import { formatEventDates, formatIssuedOn } from '../src/modules/credentials/dates.js';
import { generateKey, keyFile, keysDirFromEnv, listKeys, publicJwkOf, retireKey } from '../src/modules/credentials/keys.js';
import { urls } from './db-urls.js';

const BASE = 'https://certs.example.test';
const TENANT = '0b9f3c1e-0000-4000-8000-000000000001';
const LONG_NAME = 'A'.repeat(60) + ' ' + 'B'.repeat(59); // 120 characters

const input = (over: Partial<CredentialInput> = {}): CredentialInput => ({
  tenantId: TENANT,
  issuer: { name: 'Synthetic Skills Institute', kind: 'institute', website: 'https://skills.example.test' },
  publicId: 'AbCdEfGhIjKlMnOpQrStUv',
  holderName: 'प्रिया शर्मा',
  event: { name: 'Synthetic Hackathon 2026', kind: 'hackathon', startsOn: '2026-10-06', endsOn: '2026-10-11' },
  role: 'Winner',
  issuedOn: '2026-12-09',
  statusListUrl: `${BASE}/status/5f0c6a52-0000-4000-8000-000000000002`,
  statusIndex: 4242,
  ...over,
});

const b64json = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');

let ownerPool: Pool;
let appPool: Pool;
let verifyPool: Pool;
let keysDir: string;
let signer: Signer;
let firstKid: string;

beforeAll(async () => {
  ownerPool = createPool(urls.owner, 'cm-test-l2-owner');
  appPool = createPool(urls.app, 'cm-test-l2-app');
  verifyPool = createPool(urls.verify, 'cm-test-l2-verify');
  keysDir = mkdtempSync(path.join(tmpdir(), 'cm-keys-'));
  firstKid = (await generateKey(ownerPool, keysDir)).kid;
  signer = createSigner(appPool, { keysDir, publicBaseUrl: `${BASE}/` });
});

afterAll(async () => {
  await ownerPool?.end();
  await appPool?.end();
  await verifyPool?.end();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dates as certificates print them (en-IN wording)', () => {
  it('event dates: one month, across months, across years, one date, none', () => {
    expect(formatEventDates('2026-10-06', '2026-10-11')).toBe('6–11 October 2026');
    expect(formatEventDates('2026-09-30', '2026-10-02')).toBe('30 September – 2 October 2026');
    expect(formatEventDates('2026-12-28', '2027-01-02')).toBe('28 December 2026 – 2 January 2027');
    expect(formatEventDates('2026-10-06', '2026-10-06')).toBe('6 October 2026');
    expect(formatEventDates('2026-10-06', null)).toBe('6 October 2026');
    expect(formatEventDates(null, '2026-10-11')).toBe('11 October 2026');
    expect(formatEventDates(null, null)).toBeNull();
    expect(formatEventDates('2026-13-01', 'soon')).toBeNull();
  });

  it('issued_on is "9 December 2026"; an impossible date gives null', () => {
    expect(formatIssuedOn('2026-12-09')).toBe('9 December 2026');
    expect(formatIssuedOn('2027-01-31')).toBe('31 January 2027');
    expect(formatIssuedOn('2026-13-01')).toBeNull();
    expect(formatIssuedOn('09/12/2026')).toBeNull();
  });
});

describe('keys', () => {
  it('generate writes a private key file named by its RFC 7638 thumbprint and registers only the public half', async () => {
    const file = JSON.parse(readFileSync(keyFile(keysDir, firstKid), 'utf8')) as Record<string, string>;
    expect(file.d).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: file.x! })).toBe(firstKid);
    const row = await ownerPool.query('SELECT public_jwk, status FROM public_keys WHERE kid = $1', [firstKid]);
    expect(row.rows[0]).toEqual({ status: 'ACTIVE', public_jwk: { kty: 'OKP', crv: 'Ed25519', x: file.x, kid: firstKid, alg: 'EdDSA', use: 'sig' } });
  });

  it('the app role and the verify role cannot register keys (only the owner-run CLI can)', async () => {
    const jwk = { kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) };
    await expect(appPool.query('INSERT INTO public_keys (kid, public_jwk) VALUES ($1, $2)', ['k'.repeat(43), jwk])).rejects.toMatchObject({ code: '42501' });
    await expect(verifyPool.query('INSERT INTO public_keys (kid, public_jwk) VALUES ($1, $2)', ['k'.repeat(43), jwk])).rejects.toMatchObject({ code: '42501' });
  });

  it('publicJwkOf copies named fields only, so a private JWK never leaks d', () => {
    const priv = { kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43), d: 'd'.repeat(43), extra: 'y' };
    expect(publicJwkOf(priv, 'k'.repeat(43))).toEqual({ kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43), kid: 'k'.repeat(43), alg: 'EdDSA', use: 'sig' });
  });

  it('retire of an unknown or malformed kid changes nothing and says so', async () => {
    expect(await retireKey(ownerPool, 'z'.repeat(43))).toBe(false);
    expect(await retireKey(ownerPool, "'; DROP TABLE public_keys; --")).toBe(false);
  });
});

describe('issue and verify', () => {
  it('issueCredential builds the OB 3.0 credential (VC 2.0, did:web issuer) and signs it as vc+jwt with the active kid', async () => {
    const { jwt, kid, credential } = await signer.issueCredential(input());
    expect(kid).toBe(firstKid);
    const [h, p] = jwt.split('.') as [string, string, string];
    expect(b64json(h)).toEqual({ alg: 'EdDSA', typ: 'vc+jwt', kid: firstKid });
    const name = 'Winner · Synthetic Hackathon 2026';
    const expected = {
      '@context': ['https://www.w3.org/ns/credentials/v2', 'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json'],
      id: `${BASE}/v/AbCdEfGhIjKlMnOpQrStUv`,
      type: ['VerifiableCredential', 'OpenBadgeCredential'],
      issuer: { id: `did:web:certs.example.test:orgs:${TENANT}`, type: ['Profile'], name: 'Synthetic Skills Institute', url: 'https://skills.example.test' },
      validFrom: '2026-12-09T00:00:00+05:30',
      name,
      credentialSubject: {
        type: ['AchievementSubject'],
        name: 'प्रिया शर्मा',
        identifier: [{ type: 'IdentityObject', identityHash: 'प्रिया शर्मा', identityType: 'name', hashed: false }],
        achievement: {
          id: `urn:uuid:${uuidV5(TENANT, name)}`,
          type: ['Achievement'],
          name,
          description: 'Hackathon, 6–11 October 2026',
          criteria: { narrative: `Synthetic Skills Institute issued this to each person it recorded as ${name}.` },
        },
      },
      credentialStatus: {
        id: `${BASE}/status/5f0c6a52-0000-4000-8000-000000000002#4242`,
        type: 'BitstringStatusListEntry',
        statusPurpose: 'revocation',
        statusListIndex: '4242',
        statusListCredential: `${BASE}/status/5f0c6a52-0000-4000-8000-000000000002`,
      },
    };
    expect(credential).toEqual(expected);
    expect(b64json(p)).toEqual(expected); // the payload is the credential itself
  });

  it('the credential names the role and event; optional facts (website, kind other, dates) are left out, never blank', async () => {
    const bare = await signer.issueCredential(
      input({ issuer: { name: 'बिना वेबसाइट समुदाय', kind: 'community', website: null }, role: 'Participant', event: { name: 'Open Meetup', kind: 'other', startsOn: null, endsOn: null } }),
    );
    expect(bare.credential.issuer).toEqual({ id: `did:web:certs.example.test:orgs:${TENANT}`, type: ['Profile'], name: 'बिना वेबसाइट समुदाय' });
    expect(bare.credential.name).toBe('Participant · Open Meetup');
    // OB 3.0 requires a description: with no kind or dates to say, it is the achievement name, never invented text.
    expect((bare.credential.credentialSubject as { achievement: { description: unknown } }).achievement.description).toBe('Participant · Open Meetup');
    const cases: Array<[CredentialInput['event'], string]> = [
      [{ name: 'W', kind: 'webinar', startsOn: null, endsOn: null }, 'Webinar'],
      [{ name: 'W', kind: 'webinar', startsOn: '2026-10-06', endsOn: null }, 'Webinar, 6 October 2026'],
      [{ name: 'W', kind: 'other', startsOn: '2026-09-30', endsOn: '2026-10-02' }, '30 September – 2 October 2026'],
      [{ name: 'W', kind: 'course', startsOn: '2026-12-28', endsOn: '2027-01-02' }, 'Course, 28 December 2026 – 2 January 2027'],
    ];
    for (const [event, description] of cases) {
      const { credential } = await signer.issueCredential(input({ event, role: 'Speaker' }));
      expect((credential.credentialSubject as { achievement: unknown }).achievement).toMatchObject({ name: 'Speaker · W', description });
    }
  });

  it('round trip: an issued credential verifies and returns the signed payload and kid', async () => {
    for (const holderName of ['கார்த்திகேயன் சுப்பிரமணியம்', LONG_NAME]) {
      const { jwt, credential } = await signer.issueCredential(input({ holderName }));
      expect(await signer.verifyCredential(jwt)).toEqual({ payload: credential, kid: firstKid });
    }
  });

  it('works with the read-only verify-role pool', async () => {
    const { jwt, credential } = await signer.issueCredential(input());
    const verifyOnly = createSigner(verifyPool, {}); // no SIGNING_KEYS_DIR: a ROLE=verify process
    expect(await verifyOnly.verifyCredential(jwt)).toEqual({ payload: credential, kid: firstKid });
    await expect(verifyOnly.issueCredential(input())).rejects.toThrow(/SIGNING_KEYS_DIR_UNSET/);
  });

  it('a tampered payload, header or signature throws', async () => {
    const { jwt } = await signer.issueCredential(input());
    const [h, p, s] = jwt.split('.') as [string, string, string];
    const forgedPayload = enc({ ...b64json(p), credentialSubject: { name: 'Someone Else', achievement: { name: 'x' } } });
    const forgedHeader = enc({ ...b64json(h), cty: 'vc' });
    const flipped = (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    for (const bad of [`${h}.${forgedPayload}.${s}`, `${forgedHeader}.${p}.${s}`, `${h}.${p}.${flipped}`, `${h}.${p}.`])
      await expect(signer.verifyCredential(bad)).rejects.toMatchObject({ name: 'CredentialError', code: 'BAD_SIGNATURE' });
  });

  it('a genuinely signed token with the wrong typ or alg, or alg none, throws', async () => {
    const priv = JSON.parse(readFileSync(keyFile(keysDir, firstKid), 'utf8')) as Record<string, string>;
    const key = await importJWK(priv, 'EdDSA');
    const body = new TextEncoder().encode(JSON.stringify({ '@context': ['https://www.w3.org/ns/credentials/v2'] }));
    const asJwt = await new CompactSign(body).setProtectedHeader({ alg: 'EdDSA', typ: 'JWT', kid: firstKid }).sign(key);
    const noTyp = await new CompactSign(body).setProtectedHeader({ alg: 'EdDSA', kid: firstKid }).sign(key);
    await expect(signer.verifyCredential(asJwt)).rejects.toMatchObject({ code: 'WRONG_TYP' });
    await expect(signer.verifyCredential(noTyp)).rejects.toMatchObject({ code: 'WRONG_TYP' });
    const none = `${enc({ alg: 'none', typ: 'vc+jwt', kid: firstKid })}.${Buffer.from(body).toString('base64url')}.`;
    await expect(signer.verifyCredential(none)).rejects.toMatchObject({ code: 'WRONG_ALG' });
    await expect(signer.verifyCredential('not-a-jws')).rejects.toMatchObject({ code: 'MALFORMED' });
  });

  it('an unknown kid throws, and so does another key claiming our kid', async () => {
    const other = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const body = new TextEncoder().encode('{}');
    const unknownKid = await new CompactSign(body).setProtectedHeader({ alg: 'EdDSA', typ: 'vc+jwt', kid: 'u'.repeat(43) }).sign(other.privateKey);
    await expect(signer.verifyCredential(unknownKid)).rejects.toMatchObject({ code: 'UNKNOWN_KID' });
    const noKid = await new CompactSign(body).setProtectedHeader({ alg: 'EdDSA', typ: 'vc+jwt' }).sign(other.privateKey);
    await expect(signer.verifyCredential(noKid)).rejects.toMatchObject({ code: 'UNKNOWN_KID' });
    const impostor = await new CompactSign(body).setProtectedHeader({ alg: 'EdDSA', typ: 'vc+jwt', kid: firstKid }).sign(other.privateKey);
    await expect(signer.verifyCredential(impostor)).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
  });

  it('issueCredential refuses bad input before signing (and accepts Indic and 120-character names)', async () => {
    for (const bad of [
      { publicId: 'CERT-2026-000001' },
      { issuedOn: '09/12/2026' },
      { statusIndex: -1 },
      { statusIndex: 1.5 },
      { statusListUrl: 'javascript:alert(1)' },
      { holderName: '   ' },
      { holderName: LONG_NAME + 'C' },
      { tenantId: 'not-a-uuid' },
      { role: '' },
      { role: 'r'.repeat(81) },
      { issuer: { name: 'I', kind: 'institute', website: 'http://skills.example.test' } },
      { issuer: { name: 'I', kind: 'institute', website: 'javascript:alert(1)' } },
      { issuer: { name: 'I', kind: 'school', website: null } },
      { issuer: { name: ' ', kind: 'institute', website: null } },
      { event: { name: 'E', kind: 'party', startsOn: null, endsOn: null } },
      { event: { name: 'E', kind: 'webinar', startsOn: '6 Oct 2026', endsOn: null } },
      { event: { name: '', kind: 'webinar', startsOn: null, endsOn: null } },
    ] as unknown as Partial<CredentialInput>[])
      await expect(signer.issueCredential(input(bad))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('signCredential signs a given VC (e.g. a status list) the same way and refuses non-VCs', async () => {
    const statusList = {
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      id: `${BASE}/status/5f0c6a52-0000-4000-8000-000000000002`,
      type: ['VerifiableCredential', 'BitstringStatusListCredential'],
      issuer: `${BASE}/issuers/${TENANT}`,
      credentialSubject: { type: 'BitstringStatusList', statusPurpose: 'revocation', encodedList: 'uH4sIAAAAAAAAA' },
    };
    const { jwt, kid } = await signer.signCredential(TENANT, statusList);
    expect(b64json(jwt.split('.')[0]!)).toEqual({ alg: 'EdDSA', typ: 'vc+jwt', kid });
    expect(await signer.verifyCredential(jwt)).toEqual({ payload: statusList, kid: firstKid });
    await expect(signer.signCredential(TENANT, { hello: 'world' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(signer.signCredential('nope', statusList)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('public keys are cached briefly: a cached kid verifies without the database, and is re-read after 5 minutes', async () => {
    const { jwt } = await signer.issueCredential(input());
    let t = 1_000_000;
    const pool = createPool(urls.verify, 'cm-test-l2-cache', 1);
    const cached = createSigner(pool, { now: () => t });
    await cached.verifyCredential(jwt);
    await pool.end(); // any further query now fails
    await expect(cached.verifyCredential(jwt)).resolves.toMatchObject({ kid: firstKid });
    t += 5 * 60_000 + 1;
    await expect(cached.verifyCredential(jwt)).rejects.toThrow();
    await expect(cached.verifyCredential(jwt)).rejects.not.toBeInstanceOf(CredentialError); // an outage is not "invalid"
  });
});

describe('startup', () => {
  it('a signing process with no key file fails at startup with a clear message', () => {
    const out = vi.spyOn(console, 'error').mockImplementation(() => {});
    const empty = mkdtempSync(path.join(tmpdir(), 'cm-keys-empty-'));
    expect(() => createSigner(appPool, { keysDir: empty, publicBaseUrl: BASE })).toThrow(/NO_SIGNING_KEY_FILE/);
    expect(() => createSigner(appPool, { keysDir: path.join(empty, 'missing'), publicBaseUrl: BASE })).toThrow(/NO_SIGNING_KEY_FILE/);
    expect(String(out.mock.calls[0]?.[0])).toMatch(/keys-cli\.ts generate/);
  });

  it('a signing process without a valid PUBLIC_BASE_URL fails at startup', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => createSigner(appPool, { keysDir })).toThrow(/PUBLIC_BASE_URL_INVALID/);
    expect(() => createSigner(appPool, { keysDir, publicBaseUrl: 'ftp://x.test' })).toThrow(/PUBLIC_BASE_URL_INVALID/);
  });
});

describe('defaults from the environment (the form modules/index.ts uses)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

  it('a relative SIGNING_KEYS_DIR is read from the repo root, not the working directory', () => {
    expect(keysDirFromEnv({ SIGNING_KEYS_DIR: 'server/.keys' })).toBe(path.join(repoRoot, 'server', '.keys'));
    expect(keysDirFromEnv({ SIGNING_KEYS_DIR: keysDir })).toBe(keysDir);
    expect(keysDirFromEnv({})).toBeUndefined();
    expect(keysDirFromEnv({ SIGNING_KEYS_DIR: '  ' })).toBeUndefined();
  });

  it('createSigner(pool) signs with SIGNING_KEYS_DIR and PUBLIC_BASE_URL from the environment', async () => {
    vi.stubEnv('SIGNING_KEYS_DIR', keysDir);
    vi.stubEnv('PUBLIC_BASE_URL', 'https://env.example.test');
    try {
      const { credential } = await createSigner(appPool).issueCredential(input());
      expect(credential.id).toBe('https://env.example.test/v/AbCdEfGhIjKlMnOpQrStUv');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('rotation', () => {
  let oldJwt: string;
  let secondKid: string;

  beforeAll(async () => {
    oldJwt = (await signer.issueCredential(input())).jwt;
    const r = await generateKey(ownerPool, keysDir);
    secondKid = r.kid;
    expect(r.retired).toEqual([firstKid]);
  });

  it('after rotation old and new credentials both verify, and new ones use the new kid', async () => {
    const fresh = await signer.issueCredential(input());
    expect(fresh.kid).toBe(secondKid);
    expect((await signer.verifyCredential(oldJwt)).kid).toBe(firstKid);
    expect((await signer.verifyCredential(fresh.jwt)).kid).toBe(secondKid);
    const verifyOnly = createSigner(verifyPool, {});
    expect((await verifyOnly.verifyCredential(oldJwt)).kid).toBe(firstKid);
  });

  it('a retired key still verifies but is never used to sign, even when its private file is still here', async () => {
    // Only this suite's keys: other suites add keys to the same test database in a full run (lead, 2026-12-10).
    const keys = (await listKeys(ownerPool, keysDir)).filter((k) => k.kid === firstKid || k.kid === secondKid);
    expect(keys.map((k) => [k.kid, k.status, k.privateFileHere])).toEqual([
      [firstKid, 'RETIRED', true],
      [secondKid, 'ACTIVE', true],
    ]);
    expect(await retireKey(ownerPool, secondKid)).toBe(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signer.issueCredential(input())).rejects.toThrow(/NO_ACTIVE_KEY/);
    await expect(signer.signCredential(TENANT, { '@context': ['https://www.w3.org/ns/credentials/v2'], type: ['VerifiableCredential'] })).rejects.toThrow(/NO_ACTIVE_KEY/);
    expect((await signer.verifyCredential(oldJwt)).kid).toBe(firstKid);
    expect(await retireKey(ownerPool, secondKid)).toBe(false); // already retired
  });

  it('two ACTIVE keys with private files here make signing fail closed', async () => {
    await ownerPool.query("UPDATE public_keys SET status = 'ACTIVE', retired_at = NULL WHERE kid = ANY($1)", [[firstKid, secondKid]]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signer.issueCredential(input())).rejects.toThrow(/MULTIPLE_ACTIVE_KEYS/);
    await ownerPool.query("UPDATE public_keys SET status = 'RETIRED', retired_at = now() WHERE kid = $1", [firstKid]);
    expect((await signer.issueCredential(input())).kid).toBe(secondKid);
  });

  it('an ACTIVE key whose private file is on another machine is skipped', async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'cm-keys-other-'));
    const third = await generateKey(ownerPool, elsewhere);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signer.issueCredential(input())).rejects.toThrow(/NO_ACTIVE_KEY/); // second is RETIRED now; third's file is not here
    const other = createSigner(appPool, { keysDir: elsewhere, publicBaseUrl: BASE });
    expect((await other.issueCredential(input())).kid).toBe(third.kid);
  });
});

describe('key file checks', () => {
  it('a key file whose content belongs to another key is refused (KEY_FILE_INVALID), never used to sign', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cm-keys-swap-'));
    const { kid } = await generateKey(ownerPool, dir);
    const other = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    writeFileSync(keyFile(dir, kid), JSON.stringify({ ...(await exportJWK(other.privateKey)), kid }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(createSigner(appPool, { keysDir: dir, publicBaseUrl: BASE }).issueCredential(input())).rejects.toThrow(/KEY_FILE_INVALID/);
  });
});

describe('JWKS', () => {
  const services = (s: Signer) => ({ signer: s }) as unknown as Services;

  it('GET /.well-known/jwks.json lists ACTIVE and RETIRED public keys, never d, with max-age=300', async () => {
    const res = await request(createApp({ role: 'web', pool: appPool, modules: [credentialsModule], services: services(signer) })).get('/.well-known/jwks.json');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    const db = await ownerPool.query<{ kid: string; status: string }>('SELECT kid, status FROM public_keys ORDER BY created_at, kid');
    expect(res.body.keys.map((k: { kid: string }) => k.kid)).toEqual(db.rows.map((r) => r.kid));
    expect(new Set(db.rows.map((r) => r.status))).toEqual(new Set(['ACTIVE', 'RETIRED']));
    for (const k of res.body.keys) expect(Object.keys(k).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x']);
    expect(res.text).not.toMatch(/"d"/);
  });

  it('is served in ROLE=verify with the read-only pool', async () => {
    expect(credentialsModule.publicInVerifyRole).toBe(true);
    const verifyOnly = createSigner(verifyPool, {});
    const res = await request(createApp({ role: 'verify', pool: verifyPool, modules: [credentialsModule], services: services(verifyOnly) })).get('/.well-known/jwks.json');
    expect(res.status).toBe(200);
    const db = await ownerPool.query('SELECT kid FROM public_keys');
    expect(res.body.keys).toHaveLength(db.rowCount!);
    expect(db.rowCount).toBeGreaterThan(1);
  });

  it('a JWKS key verifies a credential with jose alone (what an outside verifier does)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cm-keys-jwks-'));
    await generateKey(ownerPool, dir);
    const { jwt, kid } = await createSigner(appPool, { keysDir: dir, publicBaseUrl: BASE }).issueCredential(input());
    const res = await request(createApp({ role: 'web', pool: appPool, modules: [credentialsModule], services: services(signer) })).get('/.well-known/jwks.json');
    const jwk = res.body.keys.find((k: { kid: string }) => k.kid === kid);
    const { compactVerify } = await import('jose');
    await expect(compactVerify(jwt, await importJWK(jwk, 'EdDSA'))).resolves.toBeTruthy();
  });
});

describe('private keys never reach logs', () => {
  it('no private d value appears in any log line, including a corrupt key file', async () => {
    const lines: string[] = [];
    const grab = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
    vi.spyOn(console, 'log').mockImplementation(grab);
    vi.spyOn(console, 'error').mockImplementation(grab);
    const dir = mkdtempSync(path.join(tmpdir(), 'cm-keys-log-'));
    const { kid } = await generateKey(ownerPool, dir);
    const s = createSigner(appPool, { keysDir: dir, publicBaseUrl: BASE });
    await s.issueCredential(input());
    const d = (JSON.parse(readFileSync(keyFile(dir, kid), 'utf8')) as { d: string }).d;
    // A corrupt file must fail without quoting itself.
    const corruptDir = mkdtempSync(path.join(tmpdir(), 'cm-keys-corrupt-'));
    const { kid: badKid } = await generateKey(ownerPool, corruptDir);
    const raw = readFileSync(keyFile(corruptDir, badKid), 'utf8');
    const badD = (JSON.parse(raw) as { d: string }).d;
    writeFileSync(keyFile(corruptDir, badKid), raw.slice(0, -2));
    const err = await createSigner(appPool, { keysDir: corruptDir, publicBaseUrl: BASE }).issueCredential(input()).catch((e: unknown) => e);
    expect(String((err as Error).message)).toBe('credentials: KEY_FILE_INVALID');
    expect((err as Error).cause).toBeUndefined();
    await listKeys(ownerPool, dir);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(d);
      expect(line).not.toContain(badD);
    }
  });
});

describe('keys CLI', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const cli = path.join(root, 'server', 'src', 'modules', 'credentials', 'keys-cli.ts');
  const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const run = (args: string[], dir: string) =>
    spawnSync(process.execPath, [tsx, cli, ...args], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_OWNER_URL: urls.owner, SIGNING_KEYS_DIR: dir },
      timeout: 60_000,
    });

  it('generate, list and retire work end to end and print no key material', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cm-keys-cli-'));
    const gen = run(['generate'], dir);
    expect(gen.status).toBe(0);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const kid = files[0]!.replace(/\.jwk$/, '');
    const d = (JSON.parse(readFileSync(keyFile(dir, kid), 'utf8')) as { d: string }).d;
    const list = run(['list'], dir);
    expect(list.status).toBe(0);
    expect(list.stdout).toContain(kid);
    const retire = run(['retire', kid], dir);
    expect(retire.status).toBe(0);
    expect((await ownerPool.query('SELECT status FROM public_keys WHERE kid = $1', [kid])).rows[0]).toEqual({ status: 'RETIRED' });
    expect(run(['retire', kid], dir).status).toBe(1);
    expect(run(['bogus'], dir).status).toBe(2);
    for (const r of [gen, list, retire]) expect(r.stdout + r.stderr).not.toContain(d);
  });

  it('ensure generates a key only when no ACTIVE key has its private file here, and is idempotent', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cm-keys-ensure-'));
    const first = run(['ensure'], dir);
    expect(first.status).toBe(0);
    expect(readdirSync(dir)).toHaveLength(1);
    const kid = readdirSync(dir)[0]!.replace(/\.jwk$/, '');
    expect((await ownerPool.query('SELECT status FROM public_keys WHERE kid = $1', [kid])).rows[0]).toEqual({ status: 'ACTIVE' });
    const second = run(['ensure'], dir);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('nothing to do');
    expect(readdirSync(dir)).toEqual([`${kid}.jwk`]);
    expect((await ownerPool.query("SELECT kid FROM public_keys WHERE status = 'ACTIVE'")).rows).toEqual([{ kid }]);
    // Another machine (no private file for the ACTIVE key) gets its own key; the old one is retired, not lost.
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'cm-keys-ensure-other-'));
    expect(run(['ensure'], elsewhere).status).toBe(0);
    expect(readdirSync(elsewhere)).toHaveLength(1);
    expect((await ownerPool.query('SELECT status FROM public_keys WHERE kid = $1', [kid])).rows[0]).toEqual({ status: 'RETIRED' });
    expect(run(['ensure'], '').status).toBe(2); // SIGNING_KEYS_DIR unset
  });

  it('resign queues one standards.resign job per organisation and prints no key material', async () => {
    await ownerPool.query("INSERT INTO tenants (name, kind) VALUES ('प्रिया शर्मा Study Circle', 'community')");
    const tenants = (await ownerPool.query<{ n: number }>('SELECT count(*)::int AS n FROM tenants')).rows[0]!.n;
    const before = (await ownerPool.query<{ n: number }>("SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'standards.resign'")).rows[0]!.n;
    const r = run(['resign'], '');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`"organisations":${tenants}`);
    const after = (await ownerPool.query<{ n: number }>("SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'standards.resign'")).rows[0]!.n;
    expect(tenants).toBeGreaterThan(0);
    expect(after - before).toBe(tenants);
    expect(r.stdout + r.stderr).not.toMatch(/"d"\s*:|postgres:\/\//);
  });
});

