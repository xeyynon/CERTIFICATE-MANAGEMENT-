// W2 (was lane 9): public verify + holder routes, on real Postgres (cm_test_w2). The signature check is the
// real signer (lane 2's createSigner, verify-only) against a key registered in public_keys; credentials are
// built by the real buildCredential. Templates and renderer are fakes.
import { randomUUID } from 'node:crypto';
import { CompactSign, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { AppModule, CredentialInput, ModuleContext, RenderInput, Services, TemplateVersion } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { buildCredential, createSigner } from '../src/modules/credentials/index.js';
import { buildVerifyAnswer, credentialMatchesRow, type PublicRow } from '../src/modules/verify/answer.js';
import { DEFAULT_RATE_LIMIT, createVerifyRouter, optionsFromEnv, verifyModule, type VerifyOptions } from '../src/modules/verify/index.js';
import { takeToken } from '../src/modules/verify/rate-limit.js';
import { hashHolderToken, newHolderToken, newPublicId } from '../src/tokens.js';
import { urls } from './db-urls.js';

const BASE = 'https://verify.example.test';
const LONG_NAME = 'Aaravindakshan Venkataramanan Subramaniam Ramachandran Krishnamoorthy Balasubramanian Chandrasekaran Ayyar Iyengar'.padEnd(120, 'x');
const ISSUER = { name: 'Example Institute of Technology', kind: 'institute', website: 'https://iit.example.test' } as const;
const EVENT = { name: 'Data Analytics Hackathon 2026', kind: 'hackathon', startsOn: '2026-10-06', endsOn: '2026-10-11' } as const;
const ROLE = 'Winner';

// ---------- Signing key: registered RETIRED (verify accepts it; it never changes which key signs elsewhere) ----------

const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
const PUB = await exportJWK(publicKey);
const KID = await calculateJwkThumbprint(PUB);

async function sign(payload: Record<string, unknown>): Promise<string> {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(payload))).setProtectedHeader({ alg: 'EdDSA', typ: 'vc+jwt', kid: KID }).sign(privateKey);
}

// ---------- Fakes for other lanes (templates = W3, renderer = lane 5) ----------

const VERSION: TemplateVersion = {
  id: randomUUID(),
  templateId: randomUUID(),
  version: 1,
  pageWidthPt: 842,
  pageHeightPt: 595,
  layout: { version: 1, fields: [], showVerifyDomain: true },
  backgroundKey: 'bg/test.jpg',
};
const BACKGROUND = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const renderPdf = vi.fn(async (_input: RenderInput) => Buffer.from('%PDF-1.7 fake'));
const getVersion = vi.fn(async (_tx: unknown, id: string) => ({ ...VERSION, id }));

/** Services with a real verify-only signer reading keys through `signerPool`. */
const servicesFor = (signerPool: Pool): Services => ({
  signer: createSigner(signerPool, {}),
  status: {
    allocate: async () => { throw new Error('not used'); },
    setRevoked: async () => { throw new Error('not used'); },
    schedulePublish: async () => { throw new Error('not used'); },
  },
  templates: { getVersion, readBackground: async () => BACKGROUND },
  renderer: { renderPdf },
  delivery: { enqueueCertificateEmail: async () => { throw new Error('not used'); } },
  webhooks: { emit: async () => {} },
  staticPublish: { scheduleCertificate: async () => {}, scheduleStatusList: async () => {} },
});

const OPTS: VerifyOptions = { publicBaseUrl: BASE, turnstileSecret: null, rateLimit: { capacity: 1000, refillPerSec: 1000, maxKeys: 100 } };

function appWith(role: 'web' | 'verify', pool: Pool, opts: Partial<VerifyOptions> = {}, signerPool: Pool = pool) {
  const mod: AppModule = { ...verifyModule, publicRouter: (ctx: ModuleContext) => createVerifyRouter(ctx, { ...OPTS, ...opts }) };
  return createApp({ role, pool, modules: [mod], services: servicesFor(signerPool) });
}

// ---------- Database fixtures ----------

let owner: pg.Client;
let appPool: Pool;
let verifyPool: Pool;
let deadPool: Pool;
let tenantId: string;
let eventId: string;
let batchId: string;
let undatedEventId: string;
let undatedBatchId: string;
let statusListId: string;
let templateVersionId: string;
let row = 2;
let statusIndex = 0;

type PublicOverrides = Partial<Pick<PublicRow, 'issuerName' | 'issuerWebsite' | 'eventName' | 'role' | 'holderName'>>;
type Seed = {
  status?: 'VALID' | 'REVOKED' | 'REPLACED';
  holderName?: string;
  fields?: Record<string, string>;
  /** Override what gets signed (to paste another certificate's credential, or different facts). */
  signed?: (publicId: string, real: Record<string, unknown>) => Record<string, unknown>;
  jwt?: string;
  /** Change one character of the signed payload after signing (in the host, so the id/name binding would still pass). */
  tamper?: boolean;
  tokenExpiresAt?: Date;
  replacedBy?: { certificateId: string; publicId: string };
  issuedOn?: string | null;
  /** public_credentials values that differ from what was signed. */
  row?: PublicOverrides;
  undated?: boolean;
};

async function seed(s: Seed = {}) {
  const publicId = newPublicId();
  const token = newHolderToken();
  const holderName = s.holderName ?? 'प्रिया शर्मा';
  const status = s.status ?? 'VALID';
  const event = s.undated ? { ...EVENT, name: 'Undated Meetup', kind: 'meetup' as const, startsOn: null, endsOn: null } : EVENT;
  const input: CredentialInput = {
    tenantId, issuer: { ...ISSUER }, publicId, holderName, event, role: ROLE, issuedOn: '2026-12-09',
    statusListUrl: `${BASE}/status/${statusListId}`, statusIndex,
  };
  const real = buildCredential(input, BASE);
  let jwt = s.jwt ?? (await sign(s.signed ? s.signed(publicId, real) : real));
  if (s.tamper) {
    const [h, p, sig] = jwt.split('.') as [string, string, string];
    const json = Buffer.from(p, 'base64url').toString('utf8').replace('verify.example.test', 'verify.example.tesx');
    jwt = `${h}.${Buffer.from(json, 'utf8').toString('base64url')}.${sig}`;
  }
  const recipientRow = row++;
  const email = `person${recipientRow}@example.test`;
  const rec = await owner.query<{ id: string }>(
    'INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, email, identity_key, fields) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [tenantId, s.undated ? undatedBatchId : batchId, recipientRow, holderName, email, `e:${email}`, JSON.stringify(s.fields ?? {})],
  );
  const cert = await owner.query<{ id: string }>(
    `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status, status_list_id, status_index,
       credential_jwt, kid, revoked_at, revoke_reason, replaced_by, holder_token_hash, holder_token_expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [
      tenantId, s.undated ? undatedBatchId : batchId, rec.rows[0]!.id, s.undated ? undatedEventId : eventId, ROLE, `e:${email}`, publicId, status, statusListId, statusIndex++,
      jwt, KID, status === 'VALID' ? null : new Date(), status === 'VALID' ? null : 'Issued by mistake',
      s.replacedBy?.certificateId ?? null, hashHolderToken(token), s.tokenExpiresAt ?? new Date(Date.now() + 86_400_000),
    ],
  );
  const certificateId = cert.rows[0]!.id;
  const o = s.row ?? {};
  const pick = <K extends keyof PublicOverrides>(k: K, d: PublicOverrides[K]) => (Object.hasOwn(o, k) ? o[k] : d);
  await owner.query(
    `INSERT INTO public_credentials (public_id, status, credential_jwt, tenant_id, certificate_id, issuer_name, issuer_kind, issuer_website,
       event_name, role, holder_name, issued_on, replaced_by_public_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [publicId, status, jwt, tenantId, certificateId, pick('issuerName', ISSUER.name), ISSUER.kind, pick('issuerWebsite', ISSUER.website),
      pick('eventName', event.name), pick('role', ROLE), pick('holderName', holderName),
      s.issuedOn === undefined ? '2026-12-09' : s.issuedOn, s.replacedBy?.publicId ?? null],
  );
  return { publicId, token, certificateId, jwt };
}

const TRUSTED = (holderName = 'प्रिया शर्मा') => ({
  issuer: { name: ISSUER.name, kind: 'institute', website: ISSUER.website },
  eventName: EVENT.name,
  role: ROLE,
  holderName,
  issuedOn: '2026-12-09',
});
const UNTRUSTED = { issuer: null, eventName: null, role: null, holderName: null, issuedOn: null };

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-w2-verify-app');
  verifyPool = createPool(urls.verify, 'cm-test-w2-verify-ro');
  deadPool = createPool(urls.verify, 'cm-test-w2-verify-dead', 1);
  await deadPool.end(); // every query on it now fails, like a database outage
  await owner.query("INSERT INTO public_keys (kid, public_jwk, status, retired_at) VALUES ($1, $2, 'RETIRED', now())", [
    KID,
    { kty: 'OKP', crv: 'Ed25519', x: PUB.x, kid: KID, alg: 'EdDSA', use: 'sig' },
  ]);
  tenantId = (await owner.query<{ id: string }>('INSERT INTO tenants (name, kind, website) VALUES ($1, $2, $3) RETURNING id', [ISSUER.name, ISSUER.kind, ISSUER.website])).rows[0]!.id;
  eventId = (
    await owner.query<{ id: string }>('INSERT INTO events (tenant_id, name, kind, starts_on, ends_on) VALUES ($1,$2,$3,$4,$5) RETURNING id', [tenantId, EVENT.name, EVENT.kind, EVENT.startsOn, EVENT.endsOn])
  ).rows[0]!.id;
  undatedEventId = (await owner.query<{ id: string }>("INSERT INTO events (tenant_id, name, kind) VALUES ($1, 'Undated Meetup', 'meetup') RETURNING id", [tenantId])).rows[0]!.id;
  const templateId = (await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'Classic') RETURNING id", [tenantId])).rows[0]!.id;
  templateVersionId = (
    await owner.query<{ id: string }>(
      "INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout) VALUES ($1,$2,1,'bg/test.jpg','00',842,595,$3) RETURNING id",
      [tenantId, templateId, JSON.stringify(VERSION.layout)],
    )
  ).rows[0]!.id;
  const batch = (ev: string) =>
    owner.query<{ id: string }>("INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, row_count, created_by) VALUES ($1,$2,$3,$4,'Dec run',0,'user-1') RETURNING id", [tenantId, ev, templateVersionId, ROLE]);
  batchId = (await batch(eventId)).rows[0]!.id;
  undatedBatchId = (await batch(undatedEventId)).rows[0]!.id;
  statusListId = (await owner.query<{ id: string }>("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16384), 'hex')) RETURNING id", [tenantId])).rows[0]!.id;
});

afterAll(async () => {
  await owner?.end();
  await appPool?.end();
  await verifyPool?.end();
});

// ---------- Pure rules ----------

describe('verify answer rules (pure)', () => {
  const rowOf = (status: 'VALID' | 'REVOKED' | 'REPLACED'): PublicRow => ({
    publicId: 'A'.repeat(22), status, issuerName: 'I', issuerKind: 'club', issuerWebsite: null, eventName: 'E', role: 'R', holderName: 'N', issuedOn: '2026-12-09',
    replacedByPublicId: status === 'REPLACED' ? 'B'.repeat(22) : null,
  });

  it('a VALID row whose credential fails is INVALID and shows no facts', () => {
    const { answer, problem } = buildVerifyAnswer(rowOf('VALID'), { ok: false, reason: 'signature' });
    expect(answer).toEqual({ status: 'INVALID', ...UNTRUSTED });
    expect(problem).toBe('signature');
  });

  it('REVOKED wins over a valid signature', () => {
    expect(buildVerifyAnswer(rowOf('REVOKED'), { ok: true }).answer.status).toBe('REVOKED');
  });

  it('REPLACED names the replacement', () => {
    expect(buildVerifyAnswer(rowOf('REPLACED'), { ok: true }).answer).toMatchObject({ status: 'REPLACED', replacedByPublicId: 'B'.repeat(22) });
  });

  it('the credential must name this row: id, holder, role · event, issuer and date, compared exactly', () => {
    const r = rowOf('VALID');
    const good = { id: `${BASE}/v/${'A'.repeat(22)}`, issuer: { id: 'x', name: 'I' }, validFrom: '2026-12-09T00:00:00Z', credentialSubject: { name: 'N', achievement: { name: 'R · E' } } };
    expect(credentialMatchesRow(good, r)).toEqual({ ok: true });
    const bad: Array<[string, Record<string, unknown>, Partial<PublicRow>?]> = [
      ['other id', { ...good, id: `${BASE}/v/${'C'.repeat(22)}` }],
      ['no id', { ...good, id: undefined }],
      ['other holder', { ...good, credentialSubject: { name: 'Other', achievement: { name: 'R · E' } } }],
      ['no subject', { ...good, credentialSubject: undefined }],
      ['other role', { ...good, credentialSubject: { name: 'N', achievement: { name: 'Winner · E' } } }],
      ['spaced', { ...good, credentialSubject: { name: 'N', achievement: { name: 'R  · E' } } }],
      ['no achievement', { ...good, credentialSubject: { name: 'N' } }],
      ['other issuer', { ...good, issuer: { id: 'x', name: 'J' } }],
      ['signed website, row none', { ...good, issuer: { id: 'x', name: 'I', url: 'https://i.example.test' } }],
      ['row website not signed', good, { issuerWebsite: 'https://phish.example.test' }],
      ['other date', { ...good, validFrom: '2026-12-10T00:00:00Z' }],
      ['row role null', good, { role: null }],
      ['row event null', good, { eventName: null }],
      ['row holder null', good, { holderName: null }],
      ['row issued_on null', good, { issuedOn: null }],
    ];
    for (const [name, payload, over] of bad) expect(credentialMatchesRow(payload, { ...r, ...over }).ok, name).toBe(false);
  });

  it('token bucket: allows the burst, then refuses with a whole-second Retry-After, then refills', () => {
    const cfg = { capacity: 2, refillPerSec: 0.5 };
    let s = takeToken(null, cfg, 0);
    s = takeToken(s.state, cfg, 0);
    expect(s.result.allowed).toBe(true);
    const refused = takeToken(s.state, cfg, 0);
    expect(refused.result).toEqual({ allowed: false, retryAfterSec: 2 });
    expect(takeToken(refused.state, cfg, 2000).result.allowed).toBe(true);
  });

  it('options from env: base URL loses its trailing slash; Turnstile is off when unset', () => {
    expect(optionsFromEnv({ PUBLIC_BASE_URL: 'https://v.example.test/' })).toMatchObject({ publicBaseUrl: 'https://v.example.test', turnstileSecret: null });
    expect(optionsFromEnv({}).publicBaseUrl).toBeNull();
    expect(optionsFromEnv({ PUBLIC_BASE_URL: 'javascript:alert(1)' }).publicBaseUrl).toBeNull();
  });
});

// ---------- GET /api/public/verify/:publicId ----------

describe('public verify', () => {
  it('VALID: answers exactly the contract fields (organisation, event, role), with noindex and no-store', async () => {
    const c = await seed({ holderName: 'கார்த்திகேயன் சுப்பிரமணியம்' });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'VALID', ...TRUSTED('கார்த்திகேயன் சுப்பிரமணியம்'), dataIntegrity: 'ABSENT' });
    expect(res.headers['x-robots-tag']).toBe('noindex');
    expect(res.headers['cache-control']).toBe('no-store');
    // No e-mail, tenant id or certificate id anywhere in the answer.
    expect(JSON.stringify(res.body)).not.toMatch(/@example\.test|tenant|certificate/i);
    expect(JSON.stringify(res.body)).not.toContain(tenantId);
    expect(JSON.stringify(res.body)).not.toContain(c.certificateId);
  });

  it('a 120-character name comes back whole', async () => {
    const c = await seed({ holderName: LONG_NAME });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.body.holderName).toBe(LONG_NAME);
  });

  it('tampered JWT (one payload character changed) is INVALID with no facts', async () => {
    const c = await seed({ tamper: true });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'INVALID', ...UNTRUSTED, dataIntegrity: 'ABSENT' });
  });

  it('a genuine credential of another certificate pasted onto the row is INVALID', async () => {
    const other = newPublicId();
    const c = await seed({ signed: (_id, real) => ({ ...real, id: `${BASE}/v/${other}` }) });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.body.status).toBe('INVALID');
  });

  it('a signed name that differs from the row is INVALID', async () => {
    const c = await seed({ signed: (_id, real) => ({ ...real, credentialSubject: { ...(real.credentialSubject as object), name: 'Someone Else' } }) });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.body.status).toBe('INVALID');
  });

  it('a row whose role, event, issuer or website differs from the signed credential is INVALID', async () => {
    const app = appWith('web', appPool);
    for (const row of [
      { role: 'Participant' },
      { eventName: 'Another Event' },
      { issuerName: 'Another Institute' },
      { issuerWebsite: 'https://phish.example.test' },
    ] as PublicOverrides[]) {
      const c = await seed({ row });
      expect((await request(app).get(`/api/public/verify/${c.publicId}`)).body, JSON.stringify(row)).toEqual({ status: 'INVALID', ...UNTRUSTED, dataIntegrity: 'ABSENT' });
    }
  });

  it('a row with a missing role, event name or holder name is INVALID, never shown', async () => {
    const app = appWith('web', appPool);
    for (const row of [{ role: null }, { eventName: null }, { holderName: null }] as PublicOverrides[]) {
      const c = await seed({ row });
      expect((await request(app).get(`/api/public/verify/${c.publicId}`)).body.status, JSON.stringify(row)).toBe('INVALID');
    }
  });

  it('REVOKED wins over a valid signature', async () => {
    const c = await seed({ status: 'REVOKED' });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.body).toEqual({ status: 'REVOKED', ...TRUSTED(), dataIntegrity: 'ABSENT' });
  });

  it('REVOKED with a broken signature stays REVOKED (never upgraded or downgraded to INVALID) and shows no facts', async () => {
    const c = await seed({ status: 'REVOKED', jwt: 'not.a.jwt' });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${c.publicId}`);
    expect(res.body).toEqual({ status: 'REVOKED', ...UNTRUSTED, dataIntegrity: 'ABSENT' });
  });

  it('REPLACED links to the new certificate', async () => {
    const next = await seed();
    const old = await seed({ status: 'REPLACED', replacedBy: { certificateId: next.certificateId, publicId: next.publicId } });
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${old.publicId}`);
    expect(res.body).toMatchObject({ status: 'REPLACED', replacedByPublicId: next.publicId });
  });

  it('unknown id is 404 NOT_FOUND, with noindex and no-store', async () => {
    const res = await request(appWith('web', appPool)).get(`/api/public/verify/${newPublicId()}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'NOT_FOUND' });
    expect(res.headers['x-robots-tag']).toBe('noindex');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('malformed id is 404 without a database query', async () => {
    const pool = { query: vi.fn(), connect: vi.fn() } as unknown as Pool;
    const app = appWith('verify', pool);
    for (const id of ['CERT-2026-000001', 'short', `${'A'.repeat(22)}x`, '%27%20OR%201%3D1--']) {
      const res = await request(app).get(`/api/public/verify/${id}`);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'NOT_FOUND' });
    }
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('a database outage on the record read answers 503 UNAVAILABLE, not INVALID or NOT_FOUND', async () => {
    const c = await seed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = appWith('verify', deadPool);
    for (const res of [await request(app).get(`/api/public/verify/${c.publicId}`), await request(app).post('/api/public/verify/lookup').send({ publicId: c.publicId })]) {
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'UNAVAILABLE' });
      expect(res.headers['cache-control']).toBe('no-store');
    }
    vi.restoreAllMocks();
  });

  it('a database outage during the key lookup (cold key cache) answers 503, not INVALID', async () => {
    const c = await seed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(appWith('verify', verifyPool, {}, deadPool)).get(`/api/public/verify/${c.publicId}`);
    vi.restoreAllMocks();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'UNAVAILABLE' });
  });

  it('rate limit: after the burst the same IP gets 429 with Retry-After, also on unknown ids', async () => {
    const app = appWith('web', appPool, { rateLimit: { capacity: 3, refillPerSec: 0.1, maxKeys: 100 } });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await request(app).get(`/api/public/verify/${newPublicId()}`)).status);
    expect(codes).toEqual([404, 404, 404, 429, 429]);
    const res = await request(app).get(`/api/public/verify/${newPublicId()}`);
    expect(res.body).toEqual({ error: 'RATE_LIMITED' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('the limiter is scoped to this module: other paths are never limited', async () => {
    const app = appWith('web', appPool, { rateLimit: { capacity: 1, refillPerSec: 0.01, maxKeys: 100 } });
    await request(app).get(`/api/public/verify/${newPublicId()}`);
    // Requests that pass through this router to later handlers (other modules, the guard, the SPA).
    for (let i = 0; i < 3; i++) {
      const res = await request(app).get('/api/other-module/thing');
      expect(res.status).toBe(401); // the private-API guard answers, not this module's limiter
      expect(res.headers['x-robots-tag']).toBeUndefined();
    }
  });

  it('ROLE=verify on the cm_verify pool answers VALID, has no holder routes, and that pool cannot read tenant tables', async () => {
    const c = await seed();
    const app = appWith('verify', verifyPool);
    const res = await request(app).get(`/api/public/verify/${c.publicId}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('VALID');
    const holder = await request(app).get(`/api/public/holder/${c.publicId}`).set('x-holder-token', c.token);
    expect(holder.status).toBe(404);
    for (const table of ['certificates', 'recipients', 'tenants', 'events', 'deliveries']) {
      await expect(verifyPool.query(`SELECT 1 FROM ${table} LIMIT 1`)).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('the exported verifyModule is mounted in ROLE=verify (publicInVerifyRole) and answers', async () => {
    expect(verifyModule.publicInVerifyRole).toBe(true);
    const c = await seed();
    const res = await request(createApp({ role: 'verify', pool: verifyPool, modules: [verifyModule], services: servicesFor(verifyPool) })).get(`/api/public/verify/${c.publicId}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('VALID');
  });
});

// ---------- POST /api/public/verify/lookup ----------

describe('typed lookup', () => {
  it('answers the same as GET, and a malformed id is 404', async () => {
    const c = await seed();
    const app = appWith('web', appPool);
    const res = await request(app).post('/api/public/verify/lookup').send({ publicId: ` ${c.publicId} ` });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('VALID');
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await request(app).post('/api/public/verify/lookup').send({ publicId: 'CERT-1' })).status).toBe(404);
  });

  it('a body of the wrong shape is 400', async () => {
    const res = await request(appWith('web', appPool)).post('/api/public/verify/lookup').send({ publicId: 42 });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'BAD_REQUEST' });
  });

  describe('with TURNSTILE_SECRET set', () => {
    const fetchAnswer = (body: unknown, status = 200) =>
      vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

    it('no token is 403 TURNSTILE_REQUIRED and Cloudflare is not called', async () => {
      const fetchFn = fetchAnswer({ success: true });
      const res = await request(appWith('web', appPool, { turnstileSecret: 'sec', fetchFn })).post('/api/public/verify/lookup').send({ publicId: newPublicId() });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'TURNSTILE_REQUIRED' });
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('a failed challenge is 403 TURNSTILE_FAILED', async () => {
      const res = await request(appWith('web', appPool, { turnstileSecret: 'sec', fetchFn: fetchAnswer({ success: false }) }))
        .post('/api/public/verify/lookup')
        .send({ publicId: newPublicId(), turnstileToken: 'tok' });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'TURNSTILE_FAILED' });
    });

    it('Cloudflare down is 503 TURNSTILE_UNAVAILABLE, not "you failed"', async () => {
      const fetchFn = vi.fn(async () => { throw new TypeError('fetch failed'); });
      const res = await request(appWith('web', appPool, { turnstileSecret: 'sec', fetchFn }))
        .post('/api/public/verify/lookup')
        .send({ publicId: newPublicId(), turnstileToken: 'tok' });
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'TURNSTILE_UNAVAILABLE' });
    });

    it('a passed challenge answers, and siteverify got the secret and the token', async () => {
      const c = await seed();
      const fetchFn = fetchAnswer({ success: true });
      const res = await request(appWith('web', appPool, { turnstileSecret: 'sec', fetchFn }))
        .post('/api/public/verify/lookup')
        .send({ publicId: c.publicId, turnstileToken: 'tok' });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('VALID');
      const [url, init] = fetchFn.mock.calls[0]!;
      expect(String(url)).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
      const sent = init!.body as URLSearchParams;
      expect(sent.get('secret')).toBe('sec');
      expect(sent.get('response')).toBe('tok');
    });
  });
});


// ---------- Holder routes ----------

describe('holder routes', () => {
  it('details with the right token: status, organisation, event, role, verify link and link expiry; no e-mail', async () => {
    const c = await seed();
    const res = await request(appWith('web', appPool)).get(`/api/public/holder/${c.publicId}`).set('x-holder-token', c.token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      publicId: c.publicId,
      status: 'VALID',
      ...TRUSTED(),
      replacedByPublicId: null,
      verifyUrl: `${BASE}/v/${c.publicId}`,
      linkExpiresAt: expect.any(String),
      hasCredentialJson: false,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/@example\.test/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toBe('noindex');
  });

  it('wrong, missing, expired token and unknown or malformed id all give the same 404', async () => {
    const c = await seed();
    const expired = await seed({ tokenExpiresAt: new Date(Date.now() - 1000) });
    const app = appWith('web', appPool);
    const answers = await Promise.all([
      request(app).get(`/api/public/holder/${c.publicId}`).set('x-holder-token', newHolderToken()),
      request(app).get(`/api/public/holder/${c.publicId}`),
      request(app).get(`/api/public/holder/${expired.publicId}`).set('x-holder-token', expired.token),
      request(app).get(`/api/public/holder/${newPublicId()}`).set('x-holder-token', c.token),
      request(app).get('/api/public/holder/not-an-id').set('x-holder-token', c.token),
      request(app).get(`/api/public/holder/${c.publicId}/certificate.pdf`).set('x-holder-token', newHolderToken()),
      request(app).get(`/api/public/holder/${expired.publicId}/credential.jwt`).set('x-holder-token', expired.token),
    ]);
    for (const res of answers) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'NOT_FOUND' });
    }
  });

  it('certificate.pdf renders on demand with the run template version and the new layout values', async () => {
    renderPdf.mockClear();
    getVersion.mockClear();
    const c = await seed({ holderName: 'கார்த்திகேயன் சுப்பிரமணியம்', fields: { grade: 'A+', centre: 'चेन्नई' } });
    const res = await request(appWith('web', appPool)).get(`/api/public/holder/${c.publicId}/certificate.pdf`).set('x-holder-token', c.token).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="certificate-${c.publicId}.pdf"`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(getVersion).toHaveBeenCalledWith(expect.anything(), templateVersionId);
    expect(renderPdf).toHaveBeenCalledTimes(1);
    expect(renderPdf.mock.calls[0]![0]).toEqual({
      pageWidthPt: 842,
      pageHeightPt: 595,
      backgroundJpeg: BACKGROUND,
      layout: VERSION.layout,
      values: {
        'recipient.full_name': 'கார்த்திகேயன் சுப்பிரமணியம்',
        role: 'Winner',
        'event.name': 'Data Analytics Hackathon 2026',
        'event.dates': '6–11 October 2026',
        'issuer.name': 'Example Institute of Technology',
        issued_on: '9 December 2026',
        'certificate.public_id': c.publicId,
        'fields.grade': 'A+',
        'fields.centre': 'चेन्नई',
      },
      verifyUrl: `${BASE}/v/${c.publicId}`,
      verifyDomain: 'verify.example.test',
    });
  });

  it('a missing issue date or event dates are left out of the values, never a placeholder', async () => {
    renderPdf.mockClear();
    const c = await seed({ issuedOn: null });
    await request(appWith('web', appPool)).get(`/api/public/holder/${c.publicId}/certificate.pdf`).set('x-holder-token', c.token);
    expect(renderPdf.mock.calls[0]![0].values).not.toHaveProperty('issued_on');
    renderPdf.mockClear();
    const u = await seed({ undated: true });
    await request(appWith('web', appPool)).get(`/api/public/holder/${u.publicId}/certificate.pdf`).set('x-holder-token', u.token);
    const values = renderPdf.mock.calls[0]![0].values;
    expect(values).not.toHaveProperty('event.dates');
    expect(values['event.name']).toBe('Undated Meetup');
  });

  it('certificate.pdf for a REVOKED certificate is 409 and nothing is rendered', async () => {
    renderPdf.mockClear();
    const c = await seed({ status: 'REVOKED' });
    const res = await request(appWith('web', appPool)).get(`/api/public/holder/${c.publicId}/certificate.pdf`).set('x-holder-token', c.token);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'CERTIFICATE_REVOKED' });
    expect(renderPdf).not.toHaveBeenCalled();
  });

  it('certificate.pdf for a REPLACED certificate is 409 CERTIFICATE_REPLACED', async () => {
    const next = await seed();
    const old = await seed({ status: 'REPLACED', replacedBy: { certificateId: next.certificateId, publicId: next.publicId } });
    const res = await request(appWith('web', appPool)).get(`/api/public/holder/${old.publicId}/certificate.pdf`).set('x-holder-token', old.token);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'CERTIFICATE_REPLACED' });
  });

  it('certificate.pdf without PUBLIC_BASE_URL is 503 NOT_CONFIGURED', async () => {
    const c = await seed();
    const res = await request(appWith('web', appPool, { publicBaseUrl: null })).get(`/api/public/holder/${c.publicId}/certificate.pdf`).set('x-holder-token', c.token);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'NOT_CONFIGURED' });
  });

  it('credential.jwt downloads the stored signed credential', async () => {
    const c = await seed();
    const res = await request(appWith('web', appPool)).get(`/api/public/holder/${c.publicId}/credential.jwt`).set('x-holder-token', c.token).buffer(true).parse((r, cb) => {
      let data = '';
      r.on('data', (chunk: Buffer) => (data += chunk.toString('utf8')));
      r.on('end', () => cb(null, data));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/vc\+jwt/);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="credential-${c.publicId}.jwt"`);
    expect(res.body).toBe(c.jwt);
  });

  it('holder routes are rate limited too', async () => {
    const c = await seed();
    const app = appWith('web', appPool, { rateLimit: { capacity: 1, refillPerSec: 0.01, maxKeys: 100 } });
    expect((await request(app).get(`/api/public/holder/${c.publicId}`).set('x-holder-token', c.token)).status).toBe(200);
    expect((await request(app).get(`/api/public/holder/${c.publicId}`).set('x-holder-token', c.token)).status).toBe(429);
  });
});

it('default rate limit is 20 at once then 12 per minute per IP', () => {
  expect(DEFAULT_RATE_LIMIT).toEqual({ capacity: 20, refillPerSec: 0.2, maxKeys: 10_000 });
});
