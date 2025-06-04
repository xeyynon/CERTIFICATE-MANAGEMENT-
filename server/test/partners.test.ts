// P2: API keys, the partner key check + Postgres token bucket, bulk verify and the own-organisation certificate
// list, on real Postgres (cm_test_p2). The signer is the real verify-only createSigner against a key registered in
// public_keys; credentials are built by the real buildCredential. P1's owner-only guard is a fake here.
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { CompactSign, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthContext, CredentialInput, Services, Signer } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { buildCredential, createSigner } from '../src/modules/credentials/index.js';
import { createPartnersModule, type PartnersOptions } from '../src/modules/partners/index.js';
import { MAX_VERIFY_IDS, PAGE_SIZE } from '../src/modules/partners/partner-api.js';
import { newPublicId } from '../src/tokens.js';
import { urls } from './db-urls.js';

const BASE = 'https://verify.example.test';
const LONG_NAME = 'Aaravindakshan Venkataramanan Subramaniam Ramachandran Krishnamoorthy Balasubramanian Chandrasekaran Ayyar Iyengar'.padEnd(120, 'x');
const ISSUER = { name: 'Example Institute of Technology', kind: 'institute', website: 'https://iit.example.test' } as const;
const EVENT = { name: 'Data Analytics Hackathon 2026', kind: 'hackathon', startsOn: '2026-10-06', endsOn: '2026-10-11' } as const;
const ROLE = 'Winner';

const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
const PUB = await exportJWK(publicKey);
const KID = await calculateJwkThumbprint(PUB);
const sign = (payload: Record<string, unknown>) =>
  new CompactSign(new TextEncoder().encode(JSON.stringify(payload))).setProtectedHeader({ alg: 'EdDSA', typ: 'vc+jwt', kid: KID }).sign(privateKey);

let owner: pg.Client;
let appPool: Pool;
let appPool2: Pool;
type Org = { tenantId: string; eventId: string; event2Id: string; batchId: string; statusListId: string };
let orgA: Org;
let orgB: Org;
let row = 2;
let statusIndex = 0;

const notUsed = async () => {
  throw new Error('not used');
};
const servicesWith = (signer: Signer): Services => ({
  signer,
  status: { allocate: notUsed, setRevoked: notUsed, schedulePublish: notUsed },
  templates: { getVersion: notUsed, readBackground: notUsed },
  renderer: { renderPdf: notUsed },
  delivery: { enqueueCertificateEmail: notUsed },
  webhooks: { emit: async () => {} },
  staticPublish: { scheduleCertificate: async () => {}, scheduleStatusList: async () => {} },
});

/** The signed-in user the fake guard reports (P1 owns the real guard and the owner-only rule). */
let auth: AuthContext;
const as = (tenantId: string, userId = 'user-owner-a'): AuthContext => ({ userId, email: `${userId}@example.test`, tenantId, memberRole: 'owner' });

function appFor(opts: Partial<PartnersOptions> = {}, pool: Pool = appPool, signer?: Signer) {
  return createApp({
    role: 'web',
    pool,
    modules: [createPartnersModule({ publicBaseUrl: BASE, allowPrivate: false, resolve: async () => [], ...opts })],
    services: servicesWith(signer ?? createSigner(pool, {})),
    authGuard: (_req, res, next) => {
      res.locals.auth = auth;
      next();
    },
  });
}

async function makeOrg(name: string): Promise<Org> {
  const tenantId = (await owner.query<{ id: string }>('INSERT INTO tenants (name, kind, website) VALUES ($1, $2, $3) RETURNING id', [name, ISSUER.kind, ISSUER.website])).rows[0]!.id;
  const ev = (n: string) => owner.query<{ id: string }>('INSERT INTO events (tenant_id, name, kind, starts_on, ends_on) VALUES ($1,$2,$3,$4,$5) RETURNING id', [tenantId, n, EVENT.kind, EVENT.startsOn, EVENT.endsOn]);
  const eventId = (await ev(EVENT.name)).rows[0]!.id;
  const event2Id = (await ev('Second Event')).rows[0]!.id;
  const templateId = (await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'Classic') RETURNING id", [tenantId])).rows[0]!.id;
  const tv = (
    await owner.query<{ id: string }>(
      "INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout) VALUES ($1,$2,1,'bg/t.jpg','00',842,595,'{}') RETURNING id",
      [tenantId, templateId],
    )
  ).rows[0]!.id;
  const batchId = (
    await owner.query<{ id: string }>("INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, row_count, created_by) VALUES ($1,$2,$3,$4,'Run',0,'u') RETURNING id", [tenantId, eventId, tv, ROLE])
  ).rows[0]!.id;
  const statusListId = (await owner.query<{ id: string }>("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16384), 'hex')) RETURNING id", [tenantId])).rows[0]!.id;
  return { tenantId, eventId, event2Id, batchId, statusListId };
}

type Seed = { status?: 'VALID' | 'REVOKED' | 'REPLACED'; holderName?: string; rowHolderName?: string; replacedByPublicId?: string; event2?: boolean; externalId?: string };
async function seedCert(org: Org, s: Seed = {}): Promise<{ publicId: string; certificateId: string; email: string; holderName: string }> {
  const publicId = newPublicId();
  const holderName = s.holderName ?? 'प्रिया शर्मा';
  const status = s.status ?? 'VALID';
  const input: CredentialInput = {
    tenantId: org.tenantId, issuer: { ...ISSUER, name: ISSUER.name }, publicId, holderName, event: EVENT, role: ROLE, issuedOn: '2026-12-09',
    statusListUrl: `${BASE}/status/${org.statusListId}`, statusIndex,
  };
  const jwt = await sign(buildCredential(input, BASE));
  const n = row++;
  const email = `person${n}@example.test`;
  const rec = await owner.query<{ id: string }>(
    'INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, email, identity_key, external_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [org.tenantId, org.batchId, n, holderName, email, `e:${email}`, s.externalId ?? null],
  );
  let replacedBy: string | null = null;
  if (status === 'REPLACED') replacedBy = (await seedCert(org)).certificateId;
  const cert = await owner.query<{ id: string }>(
    `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status, status_list_id, status_index, credential_jwt, kid, revoked_at, revoke_reason, replaced_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [org.tenantId, org.batchId, rec.rows[0]!.id, s.event2 ? org.event2Id : org.eventId, ROLE, `e:${email}`, publicId, status, org.statusListId, statusIndex++, jwt, KID,
      status === 'VALID' ? null : new Date(), status === 'VALID' ? null : 'Issued by mistake', replacedBy],
  );
  await owner.query(
    `INSERT INTO public_credentials (public_id, status, credential_jwt, tenant_id, certificate_id, issuer_name, issuer_kind, issuer_website, event_name, role, holder_name, issued_on, replaced_by_public_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'2026-12-09',$12)`,
    [publicId, status, jwt, org.tenantId, cert.rows[0]!.id, ISSUER.name, ISSUER.kind, ISSUER.website, EVENT.name, ROLE, s.rowHolderName ?? holderName, s.replacedByPublicId ?? (status === 'REPLACED' ? 'R'.repeat(22) : null)],
  );
  return { publicId, certificateId: cert.rows[0]!.id, email, holderName };
}

async function createKey(app = appFor(), tenantId = orgA.tenantId, name = 'LMS sync') {
  auth = as(tenantId);
  const res = await request(app).post('/api/api-keys').send({ name });
  expect(res.status).toBe(201);
  return res.body as { id: string; key: string; prefix: string; name: string };
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-p2-app', 20);
  appPool2 = createPool(urls.app, 'cm-test-p2-app2', 20);
  await owner.query("INSERT INTO public_keys (kid, public_jwk, status, retired_at) VALUES ($1, $2, 'RETIRED', now())", [
    KID,
    { kty: 'OKP', crv: 'Ed25519', x: PUB.x, kid: KID, alg: 'EdDSA', use: 'sig' },
  ]);
  orgA = await makeOrg('Org A Institute');
  orgB = await makeOrg('Org B Club');
});

afterAll(async () => {
  await owner?.end();
  await appPool?.end();
  await appPool2?.end();
});

// ---------- API keys ----------

describe('API keys', () => {
  it('create shows the key once; only its SHA-256 is stored; lists never show key or hash', async () => {
    const app = appFor();
    const k = await createKey(app, orgA.tenantId, 'प्रिया का LMS');
    expect(k.key).toMatch(/^cmk_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
    expect(k.key.startsWith(`cmk_${k.prefix}_`)).toBe(true);
    const stored = await owner.query('SELECT * FROM api_keys WHERE id = $1', [k.id]);
    expect(stored.rows[0].secret_hash).toBe(createHash('sha256').update(k.key).digest('hex'));
    expect(JSON.stringify(stored.rows[0])).not.toContain(k.key.slice(14));
    const list = await request(app).get('/api/api-keys');
    expect(list.status).toBe(200);
    const mine = list.body.find((x: { id: string }) => x.id === k.id);
    expect(Object.keys(mine).sort()).toEqual(['createdAt', 'createdBy', 'id', 'lastUsedAt', 'name', 'prefix', 'revokedAt']);
    expect(mine).toMatchObject({ name: 'प्रिया का LMS', prefix: k.prefix, createdBy: 'user-owner-a', lastUsedAt: null, revokedAt: null });
    expect(JSON.stringify(list.body)).not.toContain(k.key.slice(14));
    expect(JSON.stringify(list.body)).not.toContain(stored.rows[0].secret_hash);
    const auditRow = await owner.query("SELECT detail FROM audit_log WHERE action = 'api_key.created' AND subject_id = $1", [k.id]);
    expect(auditRow.rows).toEqual([{ detail: { prefix: k.prefix } }]);
  });

  it('rejects a blank or too long name', async () => {
    auth = as(orgA.tenantId);
    for (const name of ['', '   ', 'x'.repeat(101)]) expect((await request(appFor()).post('/api/api-keys').send({ name })).status).toBe(400);
    expect((await request(appFor()).post('/api/api-keys').send({})).status).toBe(400);
  });

  it('an organisation never sees or revokes another organisation’s keys', async () => {
    const app = appFor();
    const a = await createKey(app, orgA.tenantId);
    auth = as(orgB.tenantId, 'user-owner-b');
    const listB = await request(app).get('/api/api-keys');
    expect(listB.body.map((x: { id: string }) => x.id)).not.toContain(a.id);
    expect((await request(app).delete(`/api/api-keys/${a.id}`)).status).toBe(404);
    expect((await owner.query('SELECT revoked_at FROM api_keys WHERE id = $1', [a.id])).rows[0].revoked_at).toBeNull();
  });

  it('revoke: the key stops working at once (401), revoke is idempotent and audited once', async () => {
    const app = appFor();
    const k = await createKey(app);
    expect((await request(app).get('/api/partner/v1/certificates').set('x-api-key', k.key)).status).toBe(200);
    expect((await request(app).delete(`/api/api-keys/${k.id}`)).status).toBe(204);
    expect((await request(app).delete(`/api/api-keys/${k.id}`)).status).toBe(204);
    const res = await request(app).get('/api/partner/v1/certificates').set('x-api-key', k.key);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'INVALID_API_KEY' });
    const audits = await owner.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'api_key.revoked' AND subject_id = $1", [k.id]);
    expect(audits.rows[0].n).toBe(1);
    expect((await request(app).delete('/api/api-keys/not-a-uuid')).status).toBe(404);
  });

  it('last_used_at is set when the key is used', async () => {
    const app = appFor();
    const k = await createKey(app);
    expect((await owner.query('SELECT last_used_at FROM api_keys WHERE id = $1', [k.id])).rows[0].last_used_at).toBeNull();
    await request(app).get('/api/partner/v1/certificates').set('x-api-key', k.key);
    const used = (await owner.query('SELECT last_used_at FROM api_keys WHERE id = $1', [k.id])).rows[0].last_used_at as Date;
    expect(Date.now() - used.getTime()).toBeLessThan(60_000);
    const list = await request(app).get('/api/api-keys');
    expect(list.body.find((x: { id: string }) => x.id === k.id).lastUsedAt).not.toBeNull();
  });
});

// ---------- Partner key check ----------

describe('partner key check', () => {
  it('401 without a key, with a malformed key, and with a well-formed unknown key', async () => {
    const app = appFor();
    const k = await createKey(app);
    for (const key of [undefined, '', 'garbage', k.key.slice(0, -1), `${k.key}x`, k.key.replace('cmk_', 'CMK_')]) {
      const r = request(app).post('/api/partner/v1/verify');
      const res = await (key === undefined ? r : r.set('x-api-key', key)).send({ ids: ['A'.repeat(22)] });
      expect(res.status).toBe(401);
    }
    const unknown = `cmk_${k.prefix}_${'A'.repeat(43)}`;
    expect((await request(app).post('/api/partner/v1/verify').set('x-api-key', unknown).send({ ids: ['A'.repeat(22)] })).status).toBe(401);
  });

  it('a malformed key never reaches the database', async () => {
    let queries = 0;
    const counting = new Proxy(appPool, {
      get(target, prop, receiver) {
        if (prop === 'query') return (...args: unknown[]) => { queries++; return (target.query as (...a: unknown[]) => unknown)(...args); };
        return Reflect.get(target, prop, receiver);
      },
    });
    const app = appFor({}, counting as Pool, createSigner(appPool, {}));
    const res = await request(app).get('/api/partner/v1/certificates').set('x-api-key', 'cmk_short_nope');
    expect(res.status).toBe(401);
    expect(queries).toBe(0);
  });

  it('a database outage during the key check is 503, never 401', async () => {
    const dead = createPool('postgres://cm_app:x@127.0.0.1:1/none', 'cm-test-p2-dead', 1);
    const app = appFor({}, dead, createSigner(appPool, {}));
    const res = await request(app).get('/api/partner/v1/certificates').set('x-api-key', `cmk_abcd1234_${'A'.repeat(43)}`);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'UNAVAILABLE' });
    await dead.end();
  });

  it('answers are never cached', async () => {
    const res = await request(appFor()).get('/api/partner/v1/certificates');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

// ---------- Token bucket ----------

describe('per-key token bucket in Postgres', () => {
  it('default limit: 20 at once, then 429 with Retry-After 1; after a second it answers again', async () => {
    const app = appFor({ bucket: { capacity: 20, refillPerSec: 10 } });
    const k = await createKey(app);
    const server = app.listen(0);
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/partner/v1/certificates`;
      const hit = () => fetch(url, { headers: { 'x-api-key': k.key } }).then(async (r) => ({ status: r.status, retryAfter: r.headers.get('retry-after'), body: (await r.json()) as { error?: string } }));
      const burst = await Promise.all(Array.from({ length: 40 }, hit));
      const passed = burst.filter((r) => r.status === 200).length;
      // The burst lasts a moment (longer on a busy machine), so tokens may refill at 10/s; never fewer than the
      // capacity, and some are refused. The exact capacity is checked below with refill near 0.
      expect(passed).toBeGreaterThanOrEqual(20);
      expect(passed).toBeLessThan(40);
      const limited = burst.filter((r) => r.status === 429);
      expect(limited.length).toBe(40 - passed);
      expect(limited.every((r) => r.retryAfter === '1' && r.body.error === 'RATE_LIMITED')).toBe(true);
      await new Promise((r) => setTimeout(r, 1100));
      expect((await hit()).status).toBe(200);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('exactly capacity requests pass when 40 arrive at once, across two processes (pools)', async () => {
    const opts = { bucket: { capacity: 20, refillPerSec: 0.0001 } };
    const app1 = appFor(opts, appPool);
    const app2 = appFor(opts, appPool2);
    const k = await createKey(app1);
    const servers: Server[] = [app1.listen(0), app2.listen(0)];
    try {
      const urlOf = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
      const all = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          fetch(`${urlOf(servers[i % 2]!)}/api/partner/v1/certificates`, { headers: { 'x-api-key': k.key } }).then(async (r) => {
            await r.arrayBuffer();
            return { status: r.status, retryAfter: r.headers.get('retry-after') };
          }),
        ),
      );
      expect(all.filter((r) => r.status === 200)).toHaveLength(20);
      const limited = all.filter((r) => r.status === 429);
      expect(limited).toHaveLength(20);
      expect(limited.every((r) => Number(r.retryAfter) >= 1)).toBe(true);
    } finally {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    }
  });

  it('each key has its own bucket', async () => {
    const opts = { bucket: { capacity: 2, refillPerSec: 0.0001 } };
    const app = appFor(opts);
    const k1 = await createKey(app);
    const k2 = await createKey(app);
    for (let i = 0; i < 2; i++) expect((await request(app).get('/api/partner/v1/certificates').set('x-api-key', k1.key)).status).toBe(200);
    expect((await request(app).get('/api/partner/v1/certificates').set('x-api-key', k1.key)).status).toBe(429);
    expect((await request(app).get('/api/partner/v1/certificates').set('x-api-key', k2.key)).status).toBe(200);
  });

  it('the database refuses a limit that would switch the check off', async () => {
    for (const [cap, rate] of [[0, 10], [20, 0], [20, -1], [null, 10]]) {
      await expect(appPool.query('SELECT * FROM api_key_take($1, $2, $3)', ['0'.repeat(64), cap, rate])).rejects.toMatchObject({ code: '22023' });
    }
  });

  it('the app role can not read keys across organisations except through api_key_take', async () => {
    expect((await appPool.query('SELECT * FROM api_keys')).rowCount).toBe(0);
    const verify = createPool(urls.verify, 'cm-test-p2-verify', 1);
    await expect(verify.query('SELECT * FROM api_key_take($1, 20, 10)', ['0'.repeat(64)])).rejects.toMatchObject({ code: '42501' });
    await verify.end();
  });
});

// ---------- Bulk verify ----------

describe('POST /api/partner/v1/verify', () => {
  const TRUSTED = (holderName: string) => ({
    issuer: { name: ISSUER.name, kind: 'institute', website: ISSUER.website },
    eventName: EVENT.name,
    role: ROLE,
    holderName,
    issuedOn: '2026-12-09',
  });
  const UNTRUSTED = { issuer: null, eventName: null, role: null, holderName: null, issuedOn: null };

  it('answers every id in order: VALID, REVOKED, REPLACED, INVALID, NOT_FOUND, MALFORMED, duplicates kept; any organisation', async () => {
    const app = appFor();
    const k = await createKey(app, orgB.tenantId);
    const valid = await seedCert(orgA, { holderName: 'கார்த்திகேயன் சுப்பிரமணியம்' });
    const long = await seedCert(orgA, { holderName: LONG_NAME });
    const revoked = await seedCert(orgA, { status: 'REVOKED' });
    const replaced = await seedCert(orgA, { status: 'REPLACED', replacedByPublicId: 'Z'.repeat(22) });
    const edited = await seedCert(orgA, { rowHolderName: 'Someone Else' });
    const missing = newPublicId();
    const ids = [valid.publicId, 'short', long.publicId, revoked.publicId, replaced.publicId, edited.publicId, missing, valid.publicId, "'; DROP TABLE x;--"];
    const res = await request(app).post('/api/partner/v1/verify').set('x-api-key', k.key).send({ ids });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([
      { publicId: valid.publicId, status: 'VALID', ...TRUSTED('கார்த்திகேயன் சுப்பிரமணியம்') },
      { publicId: 'short', status: 'MALFORMED' },
      { publicId: long.publicId, status: 'VALID', ...TRUSTED(LONG_NAME) },
      { publicId: revoked.publicId, status: 'REVOKED', ...TRUSTED('प्रिया शर्मा') },
      { publicId: replaced.publicId, status: 'REPLACED', ...TRUSTED('प्रिया शर्मा'), replacedByPublicId: 'Z'.repeat(22) },
      { publicId: edited.publicId, status: 'INVALID', ...UNTRUSTED },
      { publicId: missing, status: 'NOT_FOUND' },
      { publicId: valid.publicId, status: 'VALID', ...TRUSTED('கார்த்திகேயன் சுப்பிரமணியம்') },
      { publicId: "'; DROP TABLE x;--", status: 'MALFORMED' },
    ]);
    // Never e-mail, tenant id or certificate id.
    const text = JSON.stringify(res.body);
    for (const leak of [valid.email, orgA.tenantId, valid.certificateId]) expect(text).not.toContain(leak);
  });

  it('malformed ids never reach the database (only well-formed ids, once each, are queried; none = no query)', async () => {
    const seen: unknown[][] = [];
    const capturing = new Proxy(appPool, {
      get(target, prop, receiver) {
        if (prop === 'query')
          return (text: unknown, values?: unknown[]) => {
            if (typeof text === 'string' && text.includes('public_credentials')) seen.push(values ?? []);
            return target.query(text as string, values);
          };
        return Reflect.get(target, prop, receiver);
      },
    });
    const app = appFor({}, capturing as Pool, createSigner(appPool, {}));
    const k = await createKey(app);
    const good = newPublicId();
    const res = await request(app).post('/api/partner/v1/verify').set('x-api-key', k.key).send({ ids: ["x' OR 1=1 --", good, 'short', good] });
    expect(res.status).toBe(200);
    expect(seen).toEqual([[[good]]]);
    seen.length = 0;
    const none = await request(app).post('/api/partner/v1/verify').set('x-api-key', k.key).send({ ids: ['bad', 'worse'] });
    expect(none.body.results.map((r: { status: string }) => r.status)).toEqual(['MALFORMED', 'MALFORMED']);
    expect(seen).toEqual([]);
  });

  it('a credential that fails its signature is INVALID with no facts', async () => {
    const app = appFor();
    const k = await createKey(app);
    const c = await seedCert(orgA);
    await owner.query("UPDATE public_credentials SET credential_jwt = credential_jwt || 'x' WHERE public_id = $1", [c.publicId]);
    const res = await request(app).post('/api/partner/v1/verify').set('x-api-key', k.key).send({ ids: [c.publicId] });
    expect(res.body.results).toEqual([{ publicId: c.publicId, status: 'INVALID', ...UNTRUSTED }]);
  });

  it('1000 ids are accepted; 1001, none, or a non-string is 400', async () => {
    const app = appFor();
    const k = await createKey(app);
    const ok = await request(app).post('/api/partner/v1/verify').set('x-api-key', k.key).send({ ids: Array.from({ length: MAX_VERIFY_IDS }, () => newPublicId()) });
    expect(ok.status).toBe(200);
    expect(ok.body.results).toHaveLength(1000);
    expect(ok.body.results.every((r: { status: string }) => r.status === 'NOT_FOUND')).toBe(true);
    for (const body of [{ ids: Array.from({ length: 1001 }, () => newPublicId()) }, { ids: [] }, {}, { ids: [1] }, { ids: ['x'.repeat(65)] }, { ids: 'abc' }]) {
      expect((await request(app).post('/api/partner/v1/verify').set('x-api-key', k.key).send(body)).status).toBe(400);
    }
  });

  it('fail-closed: a key-lookup outage while checking signatures is 503 for the whole request', async () => {
    const c = await seedCert(orgA);
    const outage: Signer = { ...createSigner(appPool, {}), verifyCredential: async () => { throw new Error('connection refused'); } };
    const app = appFor({}, appPool, outage);
    const k = await createKey(app);
    const res = await request(app).post('/api/partner/v1/verify').set('x-api-key', k.key).send({ ids: [c.publicId, newPublicId()] });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'UNAVAILABLE' });
  });

  it('fail-closed: a failed record read is 503, never NOT_FOUND', async () => {
    const c = await seedCert(orgA);
    const flaky = new Proxy(appPool, {
      get(target, prop, receiver) {
        if (prop === 'query')
          return (text: unknown, values?: unknown) =>
            typeof text === 'string' && text.includes('public_credentials') ? Promise.reject(Object.assign(new Error('boom'), { code: '57P01' })) : target.query(text as string, values as unknown[]);
        return Reflect.get(target, prop, receiver);
      },
    });
    const app = appFor({}, flaky as Pool, createSigner(appPool, {}));
    const k = await createKey(app);
    const res = await request(app).post('/api/partner/v1/verify').set('x-api-key', k.key).send({ ids: [c.publicId] });
    expect(res.status).toBe(503);
  });
});

// ---------- Own certificates ----------

describe('GET /api/partner/v1/certificates', () => {
  it('lists only the key’s own organisation, with filters, newest first, no e-mail', async () => {
    const app = appFor();
    const a1 = await seedCert(orgA, { externalId: 'ROLL-001', holderName: 'प्रिया शर्मा' });
    const a2 = await seedCert(orgA, { status: 'REVOKED', event2: true });
    const b1 = await seedCert(orgB);
    const kB = await createKey(app, orgB.tenantId);
    const resB = await request(app).get('/api/partner/v1/certificates').set('x-api-key', kB.key);
    const idsB = resB.body.items.map((x: { publicId: string }) => x.publicId);
    expect(idsB).toContain(b1.publicId);
    expect(idsB).not.toContain(a1.publicId);

    const kA = await createKey(app, orgA.tenantId);
    const all = await request(app).get('/api/partner/v1/certificates').set('x-api-key', kA.key);
    expect(all.status).toBe(200);
    const item = all.body.items.find((x: { publicId: string }) => x.publicId === a1.publicId);
    expect(item).toEqual({
      certificateId: a1.certificateId, publicId: a1.publicId, eventId: orgA.eventId, eventName: EVENT.name, role: ROLE, status: 'VALID',
      holderName: 'प्रिया शर्मा', externalId: 'ROLL-001', issuedAt: expect.any(String), revokedAt: null, verifyUrl: `${BASE}/v/${a1.publicId}`,
    });
    expect(JSON.stringify(all.body)).not.toContain('@example.test');
    const issued = all.body.items.map((x: { issuedAt: string }) => x.issuedAt);
    expect([...issued].sort().reverse()).toEqual(issued);

    const revoked = await request(app).get('/api/partner/v1/certificates').query({ status: 'REVOKED' }).set('x-api-key', kA.key);
    expect(revoked.body.items.every((x: { status: string }) => x.status === 'REVOKED')).toBe(true);
    expect(revoked.body.items.map((x: { publicId: string }) => x.publicId)).toContain(a2.publicId);
    const ev2 = await request(app).get('/api/partner/v1/certificates').query({ eventId: orgA.event2Id }).set('x-api-key', kA.key);
    expect(ev2.body.items.map((x: { publicId: string }) => x.publicId)).toEqual([a2.publicId]);
    // Another organisation's event id finds nothing (RLS), never their certificates.
    const foreign = await request(app).get('/api/partner/v1/certificates').query({ eventId: orgB.eventId }).set('x-api-key', kA.key);
    expect(foreign.body).toEqual({ items: [], nextCursor: null });
  });

  it('pages by cursor with no gaps or repeats, including rows issued in the same instant', async () => {
    const org = await makeOrg('Paging Org');
    for (let i = 0; i < PAGE_SIZE + 5; i++) await seedCert(org);
    // Same issued_at for a block of rows, so the id breaks ties.
    await owner.query("UPDATE certificates SET issued_at = '2026-12-01T10:00:00.123456Z' WHERE tenant_id = $1 AND status_index % 3 = 0", [org.tenantId]);
    const app = appFor();
    const k = await createKey(app, org.tenantId);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: { status: number; body: { items: Array<{ certificateId: string }>; nextCursor: string | null } } = await request(app)
        .get('/api/partner/v1/certificates')
        .query(cursor ? { cursor } : {})
        .set('x-api-key', k.key);
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((x: { certificateId: string }) => x.certificateId));
      cursor = res.body.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(2);
    expect(seen).toHaveLength(PAGE_SIZE + 5);
    expect(new Set(seen).size).toBe(PAGE_SIZE + 5);
  });

  it('400 on a bad filter or cursor', async () => {
    const app = appFor();
    const k = await createKey(app);
    for (const query of [{ eventId: 'x' }, { status: 'valid' }, { cursor: 'garbage' }, { cursor: Buffer.from('["2026-01-01", "x"]').toString('base64url') }]) {
      expect((await request(app).get('/api/partner/v1/certificates').query(query).set('x-api-key', k.key)).status).toBe(400);
    }
  });
});
