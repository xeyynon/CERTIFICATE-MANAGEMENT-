// Phase 3 lane S2: the static publisher (publish.static queue), its worker and the republish rebuild, on real
// Postgres (cm_test_s2) with the real issuance worker, signer and status lists.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../src/db/tenant.js';
import { QUEUES } from '../src/jobs.js';
import { createStaticPublisher, publishModule } from '../src/modules/publish/index.js';
import { publishConfigFromEnv, republishAll, type PublishConfig } from '../src/modules/publish/publish.js';
import { writeAtomic } from '../src/modules/publish/files.js';
import { decodeList, isSet } from '../src/modules/status/index.js';
import { urls } from './db-urls.js';
import { BASE, EVENT, ISSUER, NAMES, ROLE, drain, issue, newTenant, payloadOf, revoke, setup, tree, type Fixture } from './publish-fixtures.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let f: Fixture;
let staticOn = true;
let tenantId: string;
let ids: string[];

const read = (rel: string) => readFileSync(path.join(f.cfg.staticDir, rel), 'utf8');
const json = (rel: string) => JSON.parse(read(rel)) as Record<string, any>;
const staticJobs = async () =>
  (await f.owner.query<{ data: Record<string, unknown> }>("SELECT data FROM pgboss.job WHERE name = $1 AND state = 'created' ORDER BY created_on", [QUEUES.publishStatic])).rows.map((r) => r.data);
const clearJobs = () => f.owner.query("UPDATE pgboss.job SET state = 'completed' WHERE name = ANY($1) AND state = 'created'", [[QUEUES.publishStatic, QUEUES.publishStatusList]]);

beforeAll(async () => {
  f = await setup(() => (staticOn ? f.cfg : null));
  tenantId = await newTenant(f);
  ids = await issue(f, tenantId, NAMES);
  await drain(f);
});

afterAll(async () => {
  await f?.close();
  f?.removeFiles();
});

describe('publisher: queues publish.static in the caller transaction', () => {
  it('scheduleCertificate and scheduleStatusList queue { tenantId, kind, id } when the transaction commits', async () => {
    await clearJobs();
    await withTenant(f.appPool, tenantId, async (tx) => {
      await f.ctx.services.staticPublish.scheduleCertificate(tx, tenantId, ids[0]!);
      await f.ctx.services.staticPublish.scheduleStatusList(tx, tenantId, '0b5e7c1a-9d2f-4e8b-a6c3-5f1d2e3b4a59');
    });
    expect(await staticJobs()).toEqual([
      { tenantId, kind: 'certificate', id: ids[0] },
      { tenantId, kind: 'status-list', id: '0b5e7c1a-9d2f-4e8b-a6c3-5f1d2e3b4a59' },
    ]);
    await clearJobs();
  });

  it('a rolled-back transaction queues nothing', async () => {
    await clearJobs();
    await expect(
      withTenant(f.appPool, tenantId, async (tx) => {
        await f.ctx.services.staticPublish.scheduleCertificate(tx, tenantId, ids[0]!);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(await staticJobs()).toEqual([]);
  });

  it('issuing queues one certificate job per certificate', async () => {
    await clearJobs();
    const [one] = await issue(f, tenantId, ['Asha Verma']);
    expect(await staticJobs()).toContainEqual({ tenantId, kind: 'certificate', id: one });
    await drain(f);
  });

  it('without the job queue (ROLE=verify) scheduling throws instead of dropping silently', async () => {
    await withTenant(f.appPool, tenantId, async (tx) => {
      await expect(createStaticPublisher().scheduleCertificate(tx, tenantId, ids[0]!)).rejects.toThrow(/job queue/);
    });
  });

  it('the module registers the publish.static worker', () => {
    expect(publishModule.workers?.map((w) => w.queue)).toEqual([QUEUES.publishStatic]);
  });
});

describe('worker: writes the static copy', () => {
  it('v/<id>.json holds exactly the public facts, the signed credential and its status list entry', async () => {
    const file = json(`v/${ids[0]}.json`);
    expect(Object.keys(file).sort()).toEqual(['credential_jwt', 'eventName', 'holderName', 'issuedOn', 'issuer', 'publicId', 'role', 'status', 'statusList'].sort());
    const row = (await f.owner.query('SELECT credential_jwt, issued_on::text AS issued_on, certificate_id, tenant_id FROM public_credentials WHERE public_id = $1', [ids[0]])).rows[0];
    expect(file).toMatchObject({
      publicId: ids[0],
      status: 'VALID',
      issuer: { name: ISSUER.name, kind: ISSUER.kind, website: ISSUER.website },
      eventName: EVENT.name,
      role: ROLE,
      holderName: NAMES[0],
      issuedOn: row.issued_on,
      credential_jwt: row.credential_jwt,
    });
    const signed = payloadOf(file.credential_jwt).credentialStatus;
    expect(file.statusList).toEqual({ url: signed.statusListCredential, index: Number(signed.statusListIndex) });
    const text = read(`v/${ids[0]}.json`);
    for (const internal of [row.certificate_id, row.tenant_id]) expect(text).not.toContain(internal);
  });

  it('every name round-trips byte for byte (Devanagari, Tamil, 120 characters)', () => {
    expect(ids.map((id) => json(`v/${id}.json`).holderName)).toEqual(NAMES);
  });

  it('status/<id>.jwt is byte for byte the signed public copy, and jwks.json lists ACTIVE and RETIRED public keys only', async () => {
    const list = (await f.owner.query<{ id: string; credential_jwt: string }>('SELECT id, credential_jwt FROM public_status_lists')).rows;
    expect(list.length).toBeGreaterThan(0);
    for (const l of list) expect(read(`status/${l.id}.jwt`)).toBe(l.credential_jwt);
    // A key retired earlier still verifies old certificates, so it must stay published.
    const retiredKid = 'R'.repeat(43);
    await f.owner.query(
      "INSERT INTO public_keys (kid, public_jwk, status, created_at, retired_at) VALUES ($1, $2, 'RETIRED', now() - interval '1 year', now()) ON CONFLICT (kid) DO NOTHING",
      [retiredKid, { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo', kid: retiredKid, alg: 'EdDSA', use: 'sig' }],
    );
    await f.publishHandle({ tenantId, kind: 'certificate', id: ids[0] }, f.ctx);
    const keys = (await f.owner.query<{ kid: string }>("SELECT kid FROM public_keys WHERE status IN ('ACTIVE', 'RETIRED') ORDER BY created_at, kid")).rows.map((r) => r.kid);
    expect(keys).toContain(retiredKid);
    const jwks = json('.well-known/jwks.json');
    expect(jwks.keys.map((k: { kid: string }) => k.kid)).toEqual(keys);
    for (const k of jwks.keys) expect(Object.keys(k).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x']);
    expect(read('.well-known/jwks.json')).not.toMatch(/"d"/);
  });

  it("writes the organisation's did:web document next to the keys (lead, Phase 3 integration)", async () => {
    const doc = json(`orgs/${tenantId}/did.json`);
    expect(doc.id).toMatch(new RegExp(`^did:web:.+:orgs:${tenantId}$`));
    const keys = (await f.owner.query<{ kid: string }>("SELECT kid FROM public_keys WHERE status IN ('ACTIVE', 'RETIRED')")).rows.map((r) => r.kid);
    expect(doc.verificationMethod.length).toBeGreaterThan(0);
    expect(doc.verificationMethod.length).toBeLessThanOrEqual(keys.length);
    expect(read(`orgs/${tenantId}/did.json`)).not.toMatch(/"d"/);
  });

  it('copies the built page into STATIC_DIR', () => {
    expect(read('index.html')).toContain('Certificate check');
    expect(existsSync(path.join(f.cfg.staticDir, 'assets', 'app.js'))).toBe(true);
  });

  it('a revoke rewrites the certificate file as REVOKED and the status list file with its bit set', async () => {
    const [id] = await issue(f, tenantId, ['Rahul Nair']);
    await drain(f);
    expect(json(`v/${id}.json`).status).toBe('VALID');
    await revoke(f, tenantId, id!);
    await drain(f);
    const file = json(`v/${id}.json`);
    expect(file.status).toBe('REVOKED');
    const { statusList } = file;
    const listId = statusList.url.split('/').at(-1);
    const bits = decodeList(payloadOf(read(`status/${listId}.jwt`)).credentialSubject.encodedList);
    expect(isSet(bits, statusList.index)).toBe(true);
    expect(isSet(bits, json(`v/${ids[0]}.json`).statusList.index)).toBe(false);
  });

  it('running a job again changes no bytes and leaves no temp files (idempotent)', async () => {
    const before = tree(f.cfg.staticDir);
    const mtime = statSync(path.join(f.cfg.staticDir, 'v', `${ids[1]}.json`)).mtimeMs;
    await f.publishHandle({ tenantId, kind: 'certificate', id: ids[1] }, f.ctx);
    await f.publishHandle({ tenantId, kind: 'certificate', id: ids[1] }, f.ctx);
    expect(tree(f.cfg.staticDir)).toEqual(before);
    expect(statSync(path.join(f.cfg.staticDir, 'v', `${ids[1]}.json`)).mtimeMs).toBe(mtime);
    expect([...before.keys()].filter((k) => k.endsWith('.tmp'))).toEqual([]);
  });

  it('a job that runs while a revoke is in flight waits for it and writes REVOKED, never the older state', async () => {
    const [id] = await issue(f, tenantId, ['Meera Iyer']);
    await drain(f);
    await f.owner.query('BEGIN');
    await f.owner.query("UPDATE public_credentials SET status = 'REVOKED' WHERE public_id = $1", [id]);
    let settled = false;
    const job = f.publishHandle({ tenantId, kind: 'certificate', id }, f.ctx).finally(() => (settled = true));
    try {
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false); // blocked on the row lock
    } finally {
      await f.owner.query('COMMIT'); // never leave the lock open for the next tests
      await job;
    }
    expect(json(`v/${id}.json`).status).toBe('REVOKED');
  });

  it("another tenant's public id or status list writes nothing", async () => {
    const other = await newTenant(f, 'Other Org');
    const before = tree(f.cfg.staticDir);
    const listId = json(`v/${ids[0]}.json`).statusList.url.split('/').at(-1);
    // Change both rows, so a write that slipped through would show in the files.
    await f.owner.query("UPDATE public_credentials SET holder_name = holder_name || ' (edited)' WHERE public_id = $1", [ids[2]]);
    await f.owner.query("UPDATE public_status_lists SET credential_jwt = credential_jwt || 'x' WHERE id = $1", [listId]);
    try {
      await f.publishHandle({ tenantId: other, kind: 'certificate', id: ids[2] }, f.ctx);
      await f.publishHandle({ tenantId: other, kind: 'status-list', id: listId }, f.ctx);
      expect(tree(f.cfg.staticDir)).toEqual(before);
    } finally {
      await f.owner.query('UPDATE public_credentials SET holder_name = $2 WHERE public_id = $1', [ids[2], NAMES[2]]);
      await f.owner.query("UPDATE public_status_lists SET credential_jwt = left(credential_jwt, -1) WHERE id = $1", [listId]);
    }
  });

  it('bad job data is dropped, and an id that is not a public id never becomes a path', async () => {
    const before = tree(f.cfg.staticDir);
    for (const data of [null, {}, { tenantId, kind: 'certificate', id: '../../escape-1234567890' }, { tenantId, kind: 'status-list', id: '../x' }, { tenantId: 'x', kind: 'certificate', id: ids[0] }])
      await f.publishHandle(data, f.ctx);
    expect(tree(f.cfg.staticDir)).toEqual(before);
    expect(existsSync(path.join(f.tmp, 'escape-1234567890.json'))).toBe(false);
    expect(() => writeAtomic(f.cfg.staticDir, '../outside.json', '{}')).toThrow(/outside STATIC_DIR/);
  });

  it('with STATIC_DIR unset the worker drops jobs and writes nothing', async () => {
    const before = tree(f.cfg.staticDir);
    await f.owner.query("UPDATE public_credentials SET holder_name = holder_name || ' (edited)' WHERE public_id = $1", [ids[2]]);
    staticOn = false;
    try {
      await f.publishHandle({ tenantId, kind: 'certificate', id: ids[2] }, f.ctx);
    } finally {
      staticOn = true;
      await f.owner.query("UPDATE public_credentials SET holder_name = $2 WHERE public_id = $1", [ids[2], NAMES[2]]);
    }
    expect(tree(f.cfg.staticDir)).toEqual(before);
  });

  it('settings: STATIC_DIR unset or empty is off; set without PUBLIC_BASE_URL is an error', () => {
    expect(publishConfigFromEnv({})).toBeNull();
    expect(publishConfigFromEnv({ STATIC_DIR: '' })).toBeNull();
    expect(() => publishConfigFromEnv({ STATIC_DIR: '/data/static' })).toThrow(/PUBLIC_BASE_URL/);
    expect(publishConfigFromEnv({ STATIC_DIR: '/data/static', PUBLIC_BASE_URL: `${BASE}/` })).toMatchObject({ staticDir: '/data/static', publicBaseUrl: BASE });
  });

  // Last in the file: once the column exists the worker remembers it.
  it('credential_di is in the file only when public_credentials has the column (S1, 0014) and a value', async () => {
    expect(json(`v/${ids[0]}.json`)).not.toHaveProperty('credential_di');
    await f.owner.query('ALTER TABLE public_credentials ADD COLUMN IF NOT EXISTS credential_di jsonb');
    await f.publishHandle({ tenantId, kind: 'certificate', id: ids[0] }, f.ctx);
    expect(json(`v/${ids[0]}.json`)).not.toHaveProperty('credential_di');
    const di = { '@context': ['https://www.w3.org/ns/credentials/v2'], type: ['VerifiableCredential'], proof: { type: 'DataIntegrityProof', cryptosuite: 'eddsa-rdfc-2022' } };
    await f.owner.query('UPDATE public_credentials SET credential_di = $2 WHERE public_id = $1', [ids[0], di]);
    await f.publishHandle({ tenantId, kind: 'certificate', id: ids[0] }, f.ctx);
    expect(json(`v/${ids[0]}.json`).credential_di).toEqual(di);
  });
});

describe('republish: rebuilds everything from the database', () => {
  it('into an empty folder, the same files the jobs wrote', async () => {
    const cfg: PublishConfig = { ...f.cfg, staticDir: path.join(f.tmp, 'rebuilt') };
    const counts = await republishAll(f.appPool, cfg);
    const total = Number((await f.owner.query('SELECT count(*) FROM public_credentials')).rows[0].count);
    expect(counts).toMatchObject({ certificates: total, pageFiles: 2 });
    expect(counts.statusLists).toBeGreaterThan(0);
    expect(tree(cfg.staticDir)).toEqual(tree(f.cfg.staticDir));
  });

  it('pages through more certificates than one page holds', async () => {
    const tenant = await newTenant(f, 'Big Org');
    const many = await issue(f, tenant, Array.from({ length: 501 }, (_, i) => `Holder ${i}`));
    await f.owner.query("UPDATE pgboss.job SET state = 'completed' WHERE name = ANY($1) AND state = 'created'", [[QUEUES.publishStatic, QUEUES.publishStatusList]]);
    const cfg: PublishConfig = { ...f.cfg, staticDir: path.join(f.tmp, 'rebuilt-many') };
    const counts = await republishAll(f.appPool, cfg);
    expect(counts.certificates).toBe(Number((await f.owner.query('SELECT count(*) FROM public_credentials')).rows[0].count));
    for (const id of [many[0], many[499], many[500]]) expect(existsSync(path.join(cfg.staticDir, 'v', `${id}.json`))).toBe(true);
    expect(readdirSync(path.join(cfg.staticDir, 'v')).length).toBe(counts.certificates);
  }, 120_000);

  it('the CLI rebuilds from DATABASE_URL into STATIC_DIR and refuses to run without STATIC_DIR', () => {
    const cli = path.join(repoRoot, 'server', 'src', 'modules', 'publish', 'republish.ts');
    const tsx = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const dir = path.join(f.tmp, 'cli');
    mkdirSync(dir);
    const env = { ...process.env, DATABASE_URL: urls.app, PUBLIC_BASE_URL: BASE, STATIC_PAGE_DIR: f.pageDir };
    const off = spawnSync(process.execPath, [tsx, cli], { env: { ...env, STATIC_DIR: '' }, encoding: 'utf8', timeout: 60_000 });
    expect(off.status).toBe(2);
    expect(off.stdout + off.stderr).toContain('STATIC_DIR is not set');
    const on = spawnSync(process.execPath, [tsx, cli], { env: { ...env, STATIC_DIR: dir }, encoding: 'utf8', timeout: 60_000 });
    expect(on.status).toBe(0);
    expect(on.stdout).toContain('static verify copy rebuilt');
    expect(existsSync(path.join(dir, 'v', `${ids[0]}.json`))).toBe(true);
    expect(existsSync(path.join(dir, 'index.html'))).toBe(true);
  }, 120_000);
});
