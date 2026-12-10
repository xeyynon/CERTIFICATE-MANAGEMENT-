// Phase 3 lane S1: wallet standards on real Postgres (cm_test_s1). Static JSON-LD loader, did:web per
// organisation, the OB 3.0 shape, the Data Integrity copy (eddsa-rdfc-2022), the verify answer's
// dataIntegrity, the holder's credential.json, standards.resign and issuance storing the copy.
// Keys are generated per run in a temporary folder. fetch is replaced in every test by one that throws,
// and each test checks it was never called: signing and verifying never touch the network.
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DataIntegrityProof } from '@digitalbazaar/data-integrity';
import { cryptosuite } from '@digitalbazaar/eddsa-rdfc-2022-cryptosuite';
import * as vc from '@digitalbazaar/vc';
import { generateKeyPair, type CryptoKey } from 'jose';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { AppModule, CredentialInput, ModuleContext, Services, Signer } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { CONTEXTS_DIR, CONTEXT_URLS, DocumentNotAllowed, OB_CONTEXT_FILE, staticDocumentLoader } from '../src/modules/credentials/contexts.js';
import { canSignDataIntegrity, signDataIntegrity, verifyDataIntegrity } from '../src/modules/credentials/data-integrity.js';
import { didWebOf, issuerDid, loadPublicKeys, localDidResolver, parseOrgDid, type DidDocument } from '../src/modules/credentials/did.js';
import { CredentialError, createCredentialsRouter, createSigner, credentialsModule, uuidV5 } from '../src/modules/credentials/index.js';
import { generateKey } from '../src/modules/credentials/keys.js';
import { RESIGN_CHUNK, enqueueResign, handleResign } from '../src/modules/credentials/resign.js';
import { handleIssueBatch } from '../src/modules/issuance/worker.js';
import { dataIntegrityMatchesRow } from '../src/modules/verify/answer.js';
import { createVerifyRouter, verifyModule, type VerifyOptions } from '../src/modules/verify/index.js';
import { hashHolderToken, newHolderToken, newPublicId } from '../src/tokens.js';
import { urls } from './db-urls.js';

const BASE = 'http://127.0.0.1:4100'; // a port, so the DID shows the %3A encoding
const DID_HOST = 'did:web:127.0.0.1%3A4100';
const LONG_NAME = 'Aaravindakshan Venkataramanan Subramaniam Ramachandran Krishnamoorthy Balasubramanian Chandrasekaran Ayyar'.padEnd(120, 'n');
const ISSUER = { name: 'Synthetic Skills Institute', kind: 'institute', website: 'https://skills.example.test' } as const;
const EVENT = { name: 'Synthetic Hackathon 2026', kind: 'hackathon', startsOn: '2026-10-06', endsOn: '2026-10-11' } as const;
const ROLE = 'Winner';

// ---------- No network: every test runs with a fetch that throws ----------

const fetchSpy = vi.fn(async () => {
  throw new Error('network is not allowed in this test');
});
beforeEach(() => {
  fetchSpy.mockClear();
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(fetchSpy).not.toHaveBeenCalled();
});

// ---------- Fixtures ----------

let owner: pg.Client;
let ownerPool: Pool;
let appPool: Pool;
let verifyPool: Pool;
let keysDir: string;
let signer: ReturnType<typeof createSigner>;
let row = 2;

type Org = { id: string; eventId: string; batchId: string; statusListId: string };

async function seedOrg(name: string = ISSUER.name): Promise<Org> {
  const id = (await owner.query<{ id: string }>('INSERT INTO tenants (name, kind, website) VALUES ($1, $2, $3) RETURNING id', [name, ISSUER.kind, ISSUER.website])).rows[0]!.id;
  const eventId = (
    await owner.query<{ id: string }>('INSERT INTO events (tenant_id, name, kind, starts_on, ends_on) VALUES ($1,$2,$3,$4,$5) RETURNING id', [id, EVENT.name, EVENT.kind, EVENT.startsOn, EVENT.endsOn])
  ).rows[0]!.id;
  const templateId = (await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'Classic') RETURNING id", [id])).rows[0]!.id;
  const tv = (
    await owner.query<{ id: string }>(
      `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
       VALUES ($1,$2,1,'bg/test.jpg','00',842,595,'{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
      [id, templateId],
    )
  ).rows[0]!.id;
  const batchId = (
    await owner.query<{ id: string }>(
      "INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, row_count, created_by) VALUES ($1,$2,$3,$4,'Dec run',0,'user-1') RETURNING id",
      [id, eventId, tv, ROLE],
    )
  ).rows[0]!.id;
  const statusListId = (await owner.query<{ id: string }>("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16384), 'hex')) RETURNING id", [id])).rows[0]!.id;
  return { id, eventId, batchId, statusListId };
}

const inputFor = (org: Org, publicId: string, holderName: string, statusIndex: number): CredentialInput => ({
  tenantId: org.id,
  issuer: { ...ISSUER },
  publicId,
  holderName,
  event: { ...EVENT },
  role: ROLE,
  issuedOn: '2026-12-09',
  statusListUrl: `${BASE}/status/${org.statusListId}`,
  statusIndex,
});

/** Frozen copy of the pre-Phase 3 buildCredential: how certificates were signed before this lane. */
function legacyCredential(input: CredentialInput): Record<string, unknown> {
  const name = `${input.role} · ${input.event.name}`;
  return {
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    id: `${BASE}/v/${input.publicId}`,
    type: ['VerifiableCredential'],
    issuer: { id: `${BASE}/issuers/${input.tenantId}`, name: input.issuer.name, url: input.issuer.website },
    validFrom: `${input.issuedOn}T00:00:00Z`,
    name,
    credentialSubject: { name: input.holderName, achievement: { name, description: 'Hackathon, 6–11 October 2026' } },
    credentialStatus: {
      id: `${input.statusListUrl}#${input.statusIndex}`,
      type: 'BitstringStatusListEntry',
      statusPurpose: 'revocation',
      statusListIndex: String(input.statusIndex),
      statusListCredential: input.statusListUrl,
    },
  };
}

type Seeded = { publicId: string; certificateId: string; token: string; jwt: string; credential: Record<string, unknown>; di: Record<string, unknown> | null };

/** One certificate. `legacy`: signed the old way (plain VC 2.0, https issuer), no DI copy. Otherwise OB 3.0 + DI copy. */
async function seed(org: Org, opts: { legacy?: boolean; holderName?: string; jwt?: string } = {}): Promise<Seeded> {
  const publicId = newPublicId();
  const token = newHolderToken();
  const holderName = opts.holderName ?? 'प्रिया शर्मा';
  const n = row++;
  const input = inputFor(org, publicId, holderName, n);
  let jwt: string;
  let credential: Record<string, unknown>;
  let di: Record<string, unknown> | null = null;
  if (opts.legacy) {
    credential = legacyCredential(input);
    jwt = (await signer.signCredential(org.id, credential)).jwt; // same JWS as lane 2's sign(): EdDSA, vc+jwt, kid
  } else {
    ({ jwt, credential } = await signer.issueCredential(input));
    di = await signer.addDataIntegrity(org.id, credential);
  }
  jwt = opts.jwt ?? jwt;
  const rec = await owner.query<{ id: string }>(
    'INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, email, identity_key) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [org.id, org.batchId, n, holderName, `p${n}@example.test`, `e:p${n}@example.test`],
  );
  const cert = await owner.query<{ id: string }>(
    `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status_list_id, status_index,
       credential_jwt, kid, holder_token_hash, holder_token_expires_at, credential_di)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'test-kid',$11,$12,$13) RETURNING id`,
    [org.id, org.batchId, rec.rows[0]!.id, org.eventId, ROLE, `e:p${n}@example.test`, publicId, org.statusListId, n, jwt, hashHolderToken(token), new Date(Date.now() + 86_400_000), di],
  );
  const certificateId = cert.rows[0]!.id;
  await owner.query(
    `INSERT INTO public_credentials (public_id, status, credential_jwt, tenant_id, certificate_id, issuer_name, issuer_kind, issuer_website,
       event_name, role, holder_name, issued_on, credential_di)
     VALUES ($1,'VALID',$2,$3,$4,$5,$6,$7,$8,$9,$10,'2026-12-09',$11)`,
    [publicId, jwt, org.id, certificateId, ISSUER.name, ISSUER.kind, ISSUER.website, EVENT.name, ROLE, holderName, di],
  );
  return { publicId, certificateId, token, jwt, credential, di };
}

const diRows = async (certificateId: string) =>
  (
    await owner.query<{ c: Record<string, unknown> | null; p: Record<string, unknown> | null; jwt: string; pjwt: string }>(
      'SELECT c.credential_di AS c, p.credential_di AS p, c.credential_jwt AS jwt, p.credential_jwt AS pjwt FROM certificates c JOIN public_credentials p ON p.certificate_id = c.id WHERE c.id = $1',
      [certificateId],
    )
  ).rows[0]!;

const notUsed = async (): Promise<never> => {
  throw new Error('not used');
};

/** Public ids S2's static publisher was asked to refresh (recorded, not published). */
const staticScheduled: string[] = [];

/** Services with `s` as the signer; status allocation writes in the caller's transaction, like lane 3's. */
const servicesWith = (s: Signer): Services => ({
  signer: s,
  status: {
    async allocate(tx, tenantId) {
      const r = await tx.client.query<{ id: string; idx: number }>(
        'UPDATE status_lists SET next_index = next_index + 1 WHERE tenant_id = $1 RETURNING id, next_index - 1 AS idx',
        [tenantId],
      );
      const list = r.rows[0]!;
      return { statusListId: list.id, statusIndex: 50_000 + list.idx, statusListUrl: `${BASE}/status/${list.id}` };
    },
    setRevoked: notUsed,
    schedulePublish: notUsed,
  },
  templates: { getVersion: notUsed, readBackground: notUsed },
  renderer: { renderPdf: notUsed },
  delivery: { enqueueCertificateEmail: async () => {} },
  webhooks: { emit: async () => {} },
  staticPublish: {
    scheduleCertificate: async (_tx, _tenantId, publicId) => {
      staticScheduled.push(publicId);
    },
    scheduleStatusList: async () => {},
  },
});

/** The same signer without the Data Integrity method (what other lanes' fakes look like). */
const jwsOnly = (s: Signer): Signer => ({ issueCredential: s.issueCredential, signCredential: s.signCredential, verifyCredential: s.verifyCredential });

const OPTS: VerifyOptions = { publicBaseUrl: BASE, turnstileSecret: null, rateLimit: { capacity: 1000, refillPerSec: 1000, maxKeys: 100 } };

function appWith(role: 'web' | 'verify', pool: Pool, base: string | null = BASE) {
  const verify: AppModule = { ...verifyModule, publicRouter: (ctx: ModuleContext) => createVerifyRouter(ctx, OPTS) };
  const credentials: AppModule = { name: 'credentials', publicInVerifyRole: true, publicRouter: (ctx: ModuleContext) => createCredentialsRouter(ctx, base) };
  return createApp({ role, pool, modules: [credentials, verify], services: servicesWith(role === 'verify' ? createSigner(pool, {}) : signer) });
}

function fakeBoss() {
  const sent: Array<{ queue: string; data: unknown; options: unknown }> = [];
  const boss = {
    async send(queue: string, data: unknown, options?: unknown) {
      sent.push({ queue, data, options });
      return 'job-id';
    },
  };
  return { boss: boss as unknown as PgBoss, sent };
}
const workerCtx = (boss: PgBoss, s: Signer = signer): ModuleContext => ({ role: 'worker', pool: appPool, boss, services: servicesWith(s) });

/** Loader built only from a served did.json, for the exit test (what an offline outside verifier would hold). */
function loaderFromDidDocument(doc: DidDocument) {
  return staticDocumentLoader(async (url) => {
    if (url === doc.id) return doc;
    const method = doc.verificationMethod.find((m) => m.id === url);
    return method ? { '@context': doc['@context'], ...method } : undefined;
  });
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** base58btc decode, written here so the Multikey check does not trust the library that made it. */
function base58btc(s: string): Buffer {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error('not base58');
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return Buffer.concat([Buffer.alloc(/^1*/.exec(s)![0].length), Buffer.from(hex, 'hex')]);
}

const clone = <T>(x: T): T => structuredClone(x);
const withoutProof = (doc: Record<string, unknown>) => {
  const { proof: _proof, ...rest } = doc;
  return rest;
};

let org: Org;
let kidOld: string;
let kidNow: string;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  ownerPool = createPool(urls.owner, 'cm-test-s1-owner', 2);
  appPool = createPool(urls.app, 'cm-test-s1-app');
  verifyPool = createPool(urls.verify, 'cm-test-s1-verify');
  keysDir = mkdtempSync(path.join(tmpdir(), 'cm-keys-s1-'));
  kidOld = (await generateKey(ownerPool, keysDir)).kid;
  signer = createSigner(appPool, { keysDir, publicBaseUrl: `${BASE}/` });
  org = await seedOrg();
});

afterAll(async () => {
  await owner?.end();
  await ownerPool?.end();
  await appPool?.end();
  await verifyPool?.end();
});

// ---------- Static document loader ----------

describe('static document loader (local copies only)', () => {
  it('answers VC v2, Data Integrity v2, Multikey v1, Bitstring Status List v1 and OB 3.0 from memory', async () => {
    expect([...CONTEXT_URLS].sort()).toEqual([
      'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json',
      'https://w3id.org/security/data-integrity/v2',
      'https://w3id.org/security/multikey/v1',
      'https://www.w3.org/ns/credentials/status/v1',
      'https://www.w3.org/ns/credentials/v2',
    ]);
    const load = staticDocumentLoader();
    for (const url of CONTEXT_URLS) {
      const r = await load(url);
      expect(r.documentUrl).toBe(url);
      expect((r.document as { '@context': unknown })['@context']).toBeTruthy();
    }
  });

  it('any other URL throws, also well-known ones and DIDs, and nothing is fetched', async () => {
    const load = staticDocumentLoader(localDidResolver(await loadPublicKeys(appPool)));
    const refused = [
      'https://evil.example/context.jsonld',
      'https://www.w3.org/2018/credentials/v1', // real, but not on our list
      'https://w3id.org/security/v2',
      'http://127.0.0.1:4100/orgs/x/did.json',
      'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK',
      'did:web:evil.example',
      `${DID_HOST}:orgs:not-a-uuid`,
      `${issuerDid(BASE, org.id)}#${'A'.repeat(43)}`, // our DID, unknown kid
      'file:///etc/passwd',
    ];
    for (const url of refused) await expect(load(url), url).rejects.toBeInstanceOf(DocumentNotAllowed);
  });

  it('the vendored OB 3.0 context is byte for byte what the README records (URL and sha256)', () => {
    const readme = readFileSync(path.join(CONTEXTS_DIR, 'README.md'), 'utf8');
    const sha = createHash('sha256').update(readFileSync(OB_CONTEXT_FILE)).digest('hex');
    expect(readme).toContain(`\`${sha}\``);
    expect(readme).toContain('https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json');
  });
});

// ---------- did:web ----------

describe('did:web per organisation', () => {
  it('encodes a port as %3A, keeps base path segments, drops the default https port', () => {
    expect(didWebOf('http://127.0.0.1:4100')).toBe('did:web:127.0.0.1%3A4100');
    expect(didWebOf('https://certs.example.test')).toBe('did:web:certs.example.test');
    expect(didWebOf('https://certs.example.test:443/')).toBe('did:web:certs.example.test');
    expect(didWebOf('https://example.test:8443/cert%20s/app')).toBe('did:web:example.test%3A8443:cert%20s:app');
    const tid = '0b9f3c1e-0000-4000-8000-000000000001';
    expect(issuerDid(BASE, tid)).toBe(`did:web:127.0.0.1%3A4100:orgs:${tid}`);
    expect(parseOrgDid(`did:web:example.test:app:orgs:${tid}#${'k'.repeat(43)}`)).toEqual({ did: `did:web:example.test:app:orgs:${tid}`, tenantId: tid, kid: 'k'.repeat(43) });
    expect(parseOrgDid(issuerDid(BASE, tid))).toEqual({ did: issuerDid(BASE, tid), tenantId: tid, kid: null });
    for (const bad of ['did:web:example.test', `did:web:example.test:orgs:${tid}#short`, `did:key:orgs:${tid}`, `did:web:a/b:orgs:${tid}`, null, 42])
      expect(parseOrgDid(bad), String(bad)).toBeNull();
  });

  it('uuidV5 matches the RFC 9562 example (DNS namespace, www.example.com)', () => {
    expect(uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
  });

  it('did.json lists ACTIVE and RETIRED keys as Multikey, ids <did>#<kid> with the JWS kid, public, cacheable and CORS-open', async () => {
    await seed(org);
    kidNow = (await generateKey(ownerPool, keysDir)).kid; // rotation: kidOld is RETIRED now
    const app = appWith('web', appPool);
    const res = await request(app).get(`/orgs/${org.id}/did.json`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const did = `${DID_HOST}:orgs:${org.id}`;
    const doc = res.body as DidDocument;
    expect(doc['@context']).toEqual(['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1']);
    expect(doc.id).toBe(did);
    const jwks = (await request(app).get('/.well-known/jwks.json')).body.keys as Array<{ kid: string; x: string }>;
    expect(jwks.map((k) => k.kid)).toEqual(expect.arrayContaining([kidOld, kidNow]));
    expect(doc.verificationMethod.map((m) => m.id)).toEqual(jwks.map((k) => `${did}#${k.kid}`));
    expect(doc.assertionMethod).toEqual(doc.verificationMethod.map((m) => m.id));
    for (const m of doc.verificationMethod) {
      expect(m.type).toBe('Multikey');
      expect(m.controller).toBe(did);
      const bytes = base58btc(m.publicKeyMultibase.slice(1));
      expect(m.publicKeyMultibase[0]).toBe('z');
      expect([...bytes.subarray(0, 2)]).toEqual([0xed, 0x01]); // multicodec ed25519-pub
      const jwk = jwks.find((k) => m.id.endsWith(`#${k.kid}`))!;
      expect(bytes.subarray(2).toString('base64url')).toBe(jwk.x);
    }
    expect(JSON.stringify(doc)).not.toMatch(/"d"\s*:/);
  });

  it('did.json: 404 for a malformed id or an organisation that has not issued; 503 without PUBLIC_BASE_URL', async () => {
    const app = appWith('web', appPool);
    const never = await seedOrg('Never Issued Club');
    for (const p of [`/orgs/${never.id}/did.json`, `/orgs/${randomUUID()}/did.json`, '/orgs/not-a-uuid/did.json', `/orgs/${org.id.toUpperCase()}/did.json`]) {
      const res = await request(app).get(p);
      expect(res.status, p).toBe(404);
      expect(res.body).toEqual({ error: 'NOT_FOUND' });
    }
    const res = await request(appWith('web', appPool, null)).get(`/orgs/${org.id}/did.json`);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'NOT_CONFIGURED' });
  });

  it('did.json is served in ROLE=verify on the read-only pool', async () => {
    const res = await request(appWith('verify', verifyPool)).get(`/orgs/${org.id}/did.json`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(issuerDid(BASE, org.id));
    expect(res.body.verificationMethod.length).toBeGreaterThanOrEqual(2);
  });

  it('the exported credentialsModule serves did.json from PUBLIC_BASE_URL and registers the standards.resign worker', async () => {
    vi.stubEnv('PUBLIC_BASE_URL', `${BASE}/`);
    try {
      const app = createApp({ role: 'verify', pool: verifyPool, modules: [credentialsModule], services: servicesWith(createSigner(verifyPool, {})) });
      const res = await request(app).get(`/orgs/${org.id}/did.json`);
      expect(res.body.id).toBe(issuerDid(BASE, org.id));
    } finally {
      vi.unstubAllEnvs();
    }
    expect(credentialsModule.workers?.map((w) => w.queue)).toEqual(['standards.resign']);
  });
});

// ---------- Data Integrity: the exit test ----------

describe('Data Integrity copy (eddsa-rdfc-2022)', () => {
  it('EXIT: @digitalbazaar/vc verifyCredential verifies it with only the local loader and the served did.json, no network', async () => {
    const c = await seed(org, { holderName: 'கார்த்திகேயன் சுப்பிரமணியம்' });
    const didDoc = (await request(appWith('web', appPool)).get(`/orgs/${org.id}/did.json`)).body as DidDocument;
    const result = await vc.verifyCredential({
      credential: c.di!,
      suite: new DataIntegrityProof({ cryptosuite }),
      documentLoader: loaderFromDidDocument(didDoc),
      checkStatus: async () => ({ verified: true }),
    });
    expect(result.verified).toBe(true);
    // Valid for both formats: the DI copy is the JWS payload plus a proof by the same key.
    const payload = JSON.parse(Buffer.from(c.jwt.split('.')[1]!, 'base64url').toString('utf8'));
    expect(withoutProof(c.di!)).toEqual(payload);
    const header = JSON.parse(Buffer.from(c.jwt.split('.')[0]!, 'base64url').toString('utf8'));
    expect(c.di!.proof).toMatchObject({
      type: 'DataIntegrityProof',
      cryptosuite: 'eddsa-rdfc-2022',
      proofPurpose: 'assertionMethod',
      verificationMethod: `${issuerDid(BASE, org.id)}#${header.kid}`,
    });
  });

  it('EXIT: any change to the signed document fails', async () => {
    const c = await seed(org, { holderName: LONG_NAME });
    const keys = await loadPublicKeys(appPool);
    expect(await verifyDataIntegrity(c.di, keys)).toBe(true);
    const other = await seedOrg('Other Org');
    const edits: Array<[string, (d: any) => void]> = [
      ['holder name', (d) => (d.credentialSubject.name = `${LONG_NAME.slice(0, -1)}m`)],
      ['achievement name', (d) => (d.credentialSubject.achievement.name = 'Participant · Synthetic Hackathon 2026')],
      ['issuer name', (d) => (d.issuer.name = 'Another Institute')],
      ['issuer website', (d) => (d.issuer.url = 'https://evil.example')],
      ['issuer DID', (d) => (d.issuer.id = issuerDid(BASE, other.id))],
      ['date', (d) => (d.validFrom = '2026-12-08T00:00:00+05:30')],
      ['status index', (d) => (d.credentialStatus.statusListIndex = '1')],
      ['credential id', (d) => (d.id = `${BASE}/v/${newPublicId()}`)],
      ['added field', (d) => (d.description = 'added later')],
      ['removed field', (d) => delete d.credentialSubject.achievement.description],
      ['proof value', (d) => (d.proof.proofValue = d.proof.proofValue.slice(0, -2) + (d.proof.proofValue.endsWith('A') ? 'BB' : 'AA'))],
      ['proof created', (d) => (d.proof.created = '2020-01-01T00:00:00Z')],
      ['other key', (d) => (d.proof.verificationMethod = `${issuerDid(BASE, org.id)}#${kidOld === d.proof.verificationMethod.split('#')[1] ? kidNow : kidOld}`)],
      ['unknown context', (d) => d['@context'].push('https://evil.example/context.jsonld')],
      ['no proof', (d) => delete d.proof],
    ];
    for (const [what, edit] of edits) {
      const d = clone(c.di!);
      edit(d);
      expect(await verifyDataIntegrity(d, keys), what).toBe(false);
    }
  });

  it('a proof by a key that is not in public_keys fails; a RETIRED key still verifies', async () => {
    const c = await seed(org);
    const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const forged = await signDataIntegrity(withoutProof(c.di!), issuerDid(BASE, org.id), 'F'.repeat(43), privateKey as CryptoKey);
    expect(await verifyDataIntegrity(forged, await loadPublicKeys(appPool))).toBe(false);
    // Signed by kidNow; retire it by rotating again: still verifies, and new copies use the new key.
    const before = await seed(org);
    const kidNewest = (await generateKey(ownerPool, keysDir)).kid;
    expect(await verifyDataIntegrity(before.di, await loadPublicKeys(verifyPool))).toBe(true);
    const after = await seed(org);
    expect((after.di!.proof as { verificationMethod: string }).verificationMethod.endsWith(`#${kidNewest}`)).toBe(true);
    kidOld = kidNow;
    kidNow = kidNewest;
  });

  it('documents too large or of the wrong type are not verified at all (even with a genuine proof)', async () => {
    const keys = await loadPublicKeys(appPool);
    const c = await seed(org);
    const big = withoutProof(c.di!) as any;
    big.credentialSubject.name = 'x'.repeat(70_000);
    const bigSigned = await signer.addDataIntegrity(org.id, big); // a real proof: only the size bound refuses it
    for (const d of [bigSigned, null, 'text', [c.di]]) expect(await verifyDataIntegrity(d, keys)).toBe(false);
  });

  it('a validFrom up to 6 hours ahead (old <date>T00:00:00Z credentials) still verifies; further ahead does not', async () => {
    const keys = await loadPublicKeys(appPool);
    const c = await seed(org);
    const at = (hours: number) => ({ ...withoutProof(c.di!), validFrom: new Date(Date.now() + hours * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z') });
    expect(await verifyDataIntegrity(await signer.addDataIntegrity(org.id, at(5.5)), keys)).toBe(true);
    expect(await verifyDataIntegrity(await signer.addDataIntegrity(org.id, at(7)), keys)).toBe(false);
  });

  it('addDataIntegrity refuses an issuer that is not this organisation, an unknown shape, and a bad tenant id', async () => {
    const c = await seed(org);
    const other = await seedOrg('Second Org');
    const plain = withoutProof(c.di!);
    const cases: Array<[string, Record<string, unknown>]> = [
      [other.id, plain], // the DID names org, not other
      [org.id, { ...plain, issuer: { ...(plain.issuer as object), id: `${BASE}/issuers/${org.id}` } }],
      [org.id, { '@context': ['https://www.w3.org/ns/credentials/v2'], type: ['VerifiableCredential'], id: 'x' }],
      [org.id, { ...legacyCredential(inputFor(org, newPublicId(), 'प्रिया शर्मा', 1)), evidence: 'a fact the upgrade would drop' }],
      ['not-a-uuid', plain],
    ];
    for (const [tenantId, credential] of cases) await expect(signer.addDataIntegrity(tenantId, credential)).rejects.toBeInstanceOf(CredentialError);
    expect(canSignDataIntegrity(signer)).toBe(true);
    expect(canSignDataIntegrity(jwsOnly(signer))).toBe(false);
  });
});

// ---------- Public verify: dataIntegrity ----------

describe('public verify reports dataIntegrity', () => {
  it('VALID with a verifying copy; the status still comes from the JWS and the row', async () => {
    const c = await seed(org);
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'VALID', holderName: 'प्रिया शर्मा', dataIntegrity: 'VALID' });
  });

  it('INVALID when the stored copy was edited, belongs to another certificate, or to another organisation; the JWS answer is unchanged', async () => {
    const app = appWith('web', appPool);
    const a = await seed(org);
    const b = await seed(org);
    const edited = clone(a.di!) as any;
    edited.credentialSubject.name = 'Someone Else';
    const otherOrg = await seedOrg('Third Org');
    const foreign = await seed(otherOrg);
    for (const [what, doc] of [['edited', edited], ['another certificate', b.di], ['another organisation', foreign.di]] as const) {
      await owner.query('UPDATE public_credentials SET credential_di = $2 WHERE public_id = $1', [a.publicId, doc]);
      const res = await request(app).get(`/api/public/verify/${a.publicId}`);
      expect(res.body.status, what).toBe('VALID');
      expect(res.body.dataIntegrity, what).toBe('INVALID');
    }
  });

  it('ABSENT for a certificate signed the old way, which still verifies VALID', async () => {
    const c = await seed(org, { legacy: true });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.body).toMatchObject({ status: 'VALID', holderName: 'प्रिया शर्मा', role: ROLE, eventName: EVENT.name, dataIntegrity: 'ABSENT' });
  });

  it('works in ROLE=verify on the read-only pool', async () => {
    const c = await seed(org);
    const res = await request(appWith('verify', verifyPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.body).toMatchObject({ status: 'VALID', dataIntegrity: 'VALID' });
  });

  it('a database outage while reading keys for the copy answers 503, never INVALID', async () => {
    const c = await seed(org);
    const app = appWith('web', appPool);
    const spy = vi.spyOn(appPool, 'query').mockImplementation((async (text: unknown, ...rest: unknown[]) => {
      if (typeof text === 'string' && text.includes('FROM public_keys') && text.includes('ORDER BY')) throw Object.assign(new Error('down'), { code: '57P01' });
      return (pg.Pool.prototype.query as (...a: unknown[]) => unknown).call(appPool, text, ...rest);
    }) as never);
    try {
      const res = await request(app).get(`/api/public/verify/${c.publicId}`);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'UNAVAILABLE' });
    } finally {
      spy.mockRestore();
    }
  });

  it('pure rule: the copy must name this row (id, facts) and this row\'s organisation DID', async () => {
    const c = await seed(org);
    const facts = { publicId: c.publicId, issuerName: ISSUER.name, issuerWebsite: ISSUER.website, eventName: EVENT.name, role: ROLE, holderName: 'प्रिया शर्मा', issuedOn: '2026-12-09' };
    expect(dataIntegrityMatchesRow(c.di!, { ...facts, tenantId: org.id })).toEqual({ ok: true });
    expect(dataIntegrityMatchesRow(c.di!, { ...facts, tenantId: randomUUID() })).toEqual({ ok: false, reason: 'credential issuer is not this organisation' });
    expect(dataIntegrityMatchesRow(c.di!, { ...facts, tenantId: null }).ok).toBe(false);
    expect(dataIntegrityMatchesRow(c.di!, { ...facts, tenantId: org.id, publicId: newPublicId() }).ok).toBe(false);
    expect(dataIntegrityMatchesRow({ ...c.di!, issuer: { ...(c.di!.issuer as object), id: `${issuerDid(BASE, org.id)}#${kidNow}` } }, { ...facts, tenantId: org.id }).ok).toBe(false);
  });
});

// ---------- Holder credential.json ----------

describe('holder credential.json', () => {
  it('downloads the Data Integrity copy with the holder token; details say it is there', async () => {
    const c = await seed(org);
    const app = appWith('web', appPool);
    const res = await request(app).get(`/api/public/holder/${c.publicId}/credential.json`).set('x-holder-token', c.token).buffer(true).parse((r, cb) => {
      let body = '';
      r.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      r.on('end', () => cb(null, body));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/vc/);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="credential-${c.publicId}.json"`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(res.body as string)).toEqual(c.di);
    const details = await request(app).get(`/api/public/holder/${c.publicId}`).set('x-holder-token', c.token);
    expect(details.body.hasCredentialJson).toBe(true);
  });

  it('a wrong or missing token is the same 404 NOT_FOUND; a certificate without a copy is 404 CREDENTIAL_JSON_NOT_READY', async () => {
    const c = await seed(org);
    const legacy = await seed(org, { legacy: true });
    const app = appWith('web', appPool);
    for (const res of [
      await request(app).get(`/api/public/holder/${c.publicId}/credential.json`).set('x-holder-token', newHolderToken()),
      await request(app).get(`/api/public/holder/${c.publicId}/credential.json`),
      await request(app).get(`/api/public/holder/${newPublicId()}/credential.json`).set('x-holder-token', c.token),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'NOT_FOUND' });
    }
    const res = await request(app).get(`/api/public/holder/${legacy.publicId}/credential.json`).set('x-holder-token', legacy.token);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'CREDENTIAL_JSON_NOT_READY' });
    expect((await request(app).get(`/api/public/holder/${legacy.publicId}`).set('x-holder-token', legacy.token)).body.hasCredentialJson).toBe(false);
  });
});

// ---------- standards.resign ----------

describe('standards.resign', () => {
  it('adds the copy to a certificate signed the old way: JWS unchanged, the same signed facts, static copy refreshed, verify then says VALID twice', async () => {
    const c = await seed(org, { legacy: true });
    const { boss } = fakeBoss();
    staticScheduled.length = 0;
    await handleResign({ tenantId: org.id }, workerCtx(boss));
    expect(staticScheduled).toContain(c.publicId); // the static verify copy is refreshed with the new credential_di
    const r = await diRows(c.certificateId);
    expect(r.jwt).toBe(c.jwt);
    expect(r.pjwt).toBe(c.jwt);
    expect(r.c).not.toBeNull();
    expect(r.p).toEqual(r.c);
    const di = r.c as any;
    const old = c.credential as any;
    expect(di.id).toBe(old.id);
    expect(di.validFrom).toBe(old.validFrom);
    expect(di.name).toBe(old.name);
    expect(di.credentialStatus).toEqual(old.credentialStatus);
    expect(di.issuer).toEqual({ id: issuerDid(BASE, org.id), type: ['Profile'], name: old.issuer.name, url: old.issuer.url });
    expect(di.credentialSubject.name).toBe(old.credentialSubject.name);
    expect(di.credentialSubject.achievement).toMatchObject(old.credentialSubject.achievement);
    expect(di.type).toEqual(['VerifiableCredential', 'OpenBadgeCredential']);
    expect(await verifyDataIntegrity(di, await loadPublicKeys(appPool))).toBe(true);
    const res = await request(appWith('verify', verifyPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.body).toMatchObject({ status: 'VALID', dataIntegrity: 'VALID' });
  });

  it('is idempotent: a second run signs nothing and changes no row', async () => {
    const c = await seed(org, { legacy: true });
    const { boss } = fakeBoss();
    await handleResign({ tenantId: org.id }, workerCtx(boss));
    const first = await diRows(c.certificateId);
    const spy = vi.spyOn(signer, 'addDataIntegrity');
    staticScheduled.length = 0;
    await handleResign({ tenantId: org.id }, workerCtx(boss));
    expect(spy).not.toHaveBeenCalled();
    expect(staticScheduled).toEqual([]);
    expect(await diRows(c.certificateId)).toEqual(first);
    spy.mockRestore();
  });

  it('a stored JWS that does not verify, or is another certificate\'s, is left without a copy (never re-signed); the others are signed', async () => {
    const bad = await seed(org, { legacy: true }); // the edit below keeps the shape valid: only the signature check refuses it
    const [h, p, s] = bad.jwt.split('.') as [string, string, string];
    const tampered = `${h}.${Buffer.from(Buffer.from(p, 'base64url').toString('utf8').replace('प्रिया शर्मा', 'Someone Else')).toString('base64url')}.${s}`;
    await owner.query('UPDATE certificates SET credential_jwt = $2 WHERE id = $1', [bad.certificateId, tampered]);
    const good = await seed(org, { legacy: true });
    const pasted = await seed(org, { legacy: true, jwt: good.jwt }); // a genuine JWS, but another certificate's
    const { boss } = fakeBoss();
    await handleResign({ tenantId: org.id }, workerCtx(boss));
    expect((await diRows(bad.certificateId)).c).toBeNull();
    expect((await diRows(pasted.certificateId)).c).toBeNull();
    expect((await diRows(good.certificateId)).c).not.toBeNull();
  });

  it('works in chunks: a full chunk queues the next one (cursor = last id, same transaction); the last chunk queues nothing', async () => {
    const big = await seedOrg('Big Batch College');
    const ids: string[] = [];
    for (let i = 0; i < RESIGN_CHUNK + 1; i++) ids.push((await seed(big, { legacy: true, holderName: i % 2 ? 'प्रिया शर्मा' : LONG_NAME })).certificateId);
    ids.sort();
    const first = fakeBoss();
    await handleResign({ tenantId: big.id }, workerCtx(first.boss));
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]).toMatchObject({ queue: 'standards.resign', data: { tenantId: big.id, cursor: ids[RESIGN_CHUNK - 1] } });
    expect(typeof (first.sent[0]!.options as { db: { executeSql: unknown } }).db.executeSql).toBe('function');
    const left = await owner.query<{ id: string }>('SELECT id FROM certificates WHERE tenant_id = $1 AND credential_di IS NULL', [big.id]);
    expect(left.rows.map((r) => r.id)).toEqual([ids[RESIGN_CHUNK]]);
    const second = fakeBoss();
    await handleResign(first.sent[0]!.data, workerCtx(second.boss));
    expect(second.sent).toHaveLength(0);
    expect((await owner.query('SELECT 1 FROM certificates WHERE tenant_id = $1 AND credential_di IS NULL', [big.id])).rowCount).toBe(0);
  });

  it('an outage while checking a JWS rolls the chunk back and throws, so pg-boss retries', async () => {
    const c = await seed(org, { legacy: true });
    const broken: Signer & Pick<typeof signer, 'addDataIntegrity'> = {
      ...jwsOnly(signer),
      verifyCredential: async () => {
        throw Object.assign(new Error('connection terminated'), { code: '57P01' });
      },
      addDataIntegrity: signer.addDataIntegrity,
    };
    const { boss } = fakeBoss();
    await expect(handleResign({ tenantId: org.id }, workerCtx(boss, broken))).rejects.toThrow();
    expect((await diRows(c.certificateId)).c).toBeNull();
  });

  it('bad job data is ignored; enqueueResign queues one job per organisation', async () => {
    const { boss, sent } = fakeBoss();
    await handleResign({ tenantId: 'nope' }, workerCtx(boss));
    expect(sent).toHaveLength(0);
    expect(await enqueueResign(boss, [org.id, randomUUID()])).toBe(2);
    expect(sent.map((s) => s.queue)).toEqual(['standards.resign', 'standards.resign']);
    expect(sent[0]!.data).toEqual({ tenantId: org.id });
  });
});

// ---------- Issuance stores the copy ----------

describe('issuance stores the Data Integrity copy', () => {
  async function issuingBatch(o: Org, names: string[]): Promise<string> {
    const tv = (await owner.query<{ template_version_id: string }>('SELECT template_version_id FROM batches WHERE id = $1', [o.batchId])).rows[0]!.template_version_id;
    const batchId = (
      await owner.query<{ id: string }>(
        "INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, status, row_count, created_by) VALUES ($1,$2,$3,'Speaker','Run','ISSUING',$4,'user-1') RETURNING id",
        [o.id, o.eventId, tv, names.length],
      )
    ).rows[0]!.id;
    for (const [i, name] of names.entries()) {
      const n = row++;
      await owner.query('INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, identity_key) VALUES ($1,$2,$3,$4,$5)', [o.id, batchId, i + 2, name, `i:issue-${n}`]);
    }
    return batchId;
  }

  it('the issue-batch worker stores the copy in certificates and public_credentials: the JWS payload plus a proof', async () => {
    const o = await seedOrg('Issuing Org');
    const batchId = await issuingBatch(o, ['प्रिया शर्मा', 'கார்த்திகேயன் சுப்பிரமணியம்', LONG_NAME]);
    const { boss } = fakeBoss();
    await handleIssueBatch({ tenantId: o.id, batchId }, workerCtx(boss));
    const certs = await owner.query<{ id: string; credential_jwt: string }>('SELECT id, credential_jwt FROM certificates WHERE batch_id = $1', [batchId]);
    expect(certs.rows).toHaveLength(3);
    const keys = await loadPublicKeys(appPool);
    for (const cert of certs.rows) {
      const r = await diRows(cert.id);
      expect(r.c).not.toBeNull();
      expect(r.p).toEqual(r.c);
      const payload = JSON.parse(Buffer.from(cert.credential_jwt.split('.')[1]!, 'base64url').toString('utf8'));
      expect(withoutProof(r.c!)).toEqual(payload);
      expect(await verifyDataIntegrity(r.c, keys)).toBe(true);
    }
  });

  it('a signer that cannot add the copy (other lanes\' fakes) still issues, with credential_di NULL', async () => {
    const o = await seedOrg('Fake Signer Org');
    const batchId = await issuingBatch(o, ['प्रिया शर्मा']);
    const { boss } = fakeBoss();
    await handleIssueBatch({ tenantId: o.id, batchId }, workerCtx(boss, jwsOnly(signer)));
    const certs = await owner.query<{ id: string }>('SELECT id FROM certificates WHERE batch_id = $1', [batchId]);
    expect(certs.rows).toHaveLength(1);
    expect((await diRows(certs.rows[0]!.id)).c).toBeNull();
  });

  it('a failing Data Integrity step never stops a certificate: it is issued without the copy', async () => {
    const o = await seedOrg('Failing DI Org');
    const batchId = await issuingBatch(o, ['प्रिया शर्मा']);
    const failing = { ...jwsOnly(signer), addDataIntegrity: async () => { throw new Error('canonicalisation failed'); } };
    const { boss } = fakeBoss();
    await handleIssueBatch({ tenantId: o.id, batchId }, workerCtx(boss, failing));
    const certs = await owner.query<{ id: string }>('SELECT id FROM certificates WHERE batch_id = $1', [batchId]);
    expect(certs.rows).toHaveLength(1);
    expect((await diRows(certs.rows[0]!.id)).c).toBeNull();
  });
});
