// W1 (was lane 7): issuance & revoke against real Postgres, with fakes for the signer, status list and delivery lanes.
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, CredentialInput, ModuleContext, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { identityKey } from '../src/identity.js';
import { QUEUES, createBoss } from '../src/jobs.js';
import { batchesModule } from '../src/modules/batches/index.js';
import { issuanceModule } from '../src/modules/issuance/index.js';
import { MAX_ATTEMPTS, issuedOnFor } from '../src/modules/issuance/worker.js';
import { urls } from './db-urls.js';

// Synthetic names: Indic scripts and a 120-character name.
const LONG_NAME = `Venkata ${'Lakshmi '.repeat(13)}Narasimha`.slice(0, 120);
const NAMES = ['प्रिया शर्मा', 'கார்த்திகேயன் சுப்பிரமணியம்', LONG_NAME, 'Asha Rao'];

let owner: pg.Client;
let appPool: Pool;
let boss: PgBoss;

/** Fakes honouring contracts.ts: allocation, revocation and delivery write inside the caller's transaction. */
function makeFakes() {
  const state = {
    signed: [] as CredentialInput[],
    failSignAfter: Infinity,
    failSetRevoked: false,
    published: [] as string[],
    beforeAllocate: null as (() => Promise<void>) | null,
  };
  const services: Services = {
    signer: {
      async issueCredential(input) {
        if (state.signed.length >= state.failSignAfter) throw new Error('fake signer down');
        state.signed.push(input);
        return { jwt: `h.${Buffer.from(input.publicId).toString('base64url')}.s`, kid: 'fake-kid-0001', credential: {} };
      },
      signCredential: async () => { throw new Error('unused'); },
      verifyCredential: async () => { throw new Error('unused'); },
    },
    status: {
      async allocate(tx, tenantId) {
        await state.beforeAllocate?.();
        const r = await tx.client.query<{ id: string; idx: number }>(
          'UPDATE status_lists SET next_index = next_index + 1 WHERE tenant_id = $1 RETURNING id, next_index - 1 AS idx',
          [tenantId],
        );
        const row = r.rows[0]!;
        return { statusListId: row.id, statusIndex: row.idx, statusListUrl: `https://example.test/status/${row.id}` };
      },
      async setRevoked(tx, statusListId, statusIndex) {
        await tx.client.query('UPDATE status_lists SET bits = set_bit(bits, $2, 1) WHERE id = $1', [statusListId, statusIndex]);
        if (state.failSetRevoked) throw new Error('fake status down');
      },
      async schedulePublish(_tx, statusListId) {
        state.published.push(statusListId);
      },
    },
    templates: { getVersion: async () => { throw new Error('unused'); }, readBackground: async () => { throw new Error('unused'); } },
    renderer: { renderPdf: async () => { throw new Error('unused'); } },
    webhooks: { emit: async () => {} },
    staticPublish: { scheduleCertificate: async () => {}, scheduleStatusList: async () => {} },
    delivery: {
      async enqueueCertificateEmail(tx, _tenantId, certificateId) {
        await tx.client.query(
          `INSERT INTO deliveries (tenant_id, certificate_id, to_address, idempotency_key)
           SELECT c.tenant_id, c.id, r.email, 'email:' || c.id FROM certificates c JOIN recipients r ON r.id = c.recipient_id WHERE c.id = $1`,
          [certificateId],
        );
      },
    },
  };
  return { state, services };
}

type Tenant = { id: string; name: string; eventId: string; templateVersionId: string };
type Person = { externalId: string | null; fullName: string; email: string | null };

const TENANT_WEBSITE = 'https://club.example.test';

async function seedTenant(name: string, opts: { website?: string | null } = {}): Promise<Tenant> {
  const t = await owner.query<{ id: string }>("INSERT INTO tenants (name, kind, website) VALUES ($1, 'club', $2) RETURNING id", [
    name,
    opts.website === undefined ? TENANT_WEBSITE : opts.website,
  ]);
  const id = t.rows[0]!.id;
  const eventId = await seedEvent(id, { name: 'Data Science Hackathon 2026', startsOn: '2026-10-06', endsOn: '2026-10-11' });
  const tpl = await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'Default') RETURNING id", [id]);
  const tv = await owner.query<{ id: string }>(
    `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
     VALUES ($1, $2, 1, 'bg/test.jpg', 'x', 841.89, 595.28, '{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
    [id, tpl.rows[0]!.id],
  );
  await owner.query("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16384), 'hex'))", [id]);
  return { id, name, eventId, templateVersionId: tv.rows[0]!.id };
}

async function seedEvent(tenantId: string, e: { name: string; startsOn?: string; endsOn?: string }): Promise<string> {
  const r = await owner.query<{ id: string }>("INSERT INTO events (tenant_id, name, kind, starts_on, ends_on) VALUES ($1, $2, 'hackathon', $3, $4) RETURNING id", [
    tenantId,
    e.name,
    e.startsOn ?? null,
    e.endsOn ?? null,
  ]);
  return r.rows[0]!.id;
}

/** Person n: id EXT-n, a name from NAMES, e-mail rn@example.test except every third person. Stable across batches. */
const person = (n: number): Person => ({ externalId: `EXT-${n}`, fullName: NAMES[n % 4]!, email: n % 3 === 0 ? null : `r${n}@example.test` });

/** A batch of persons from..from+n-1 (or the given people), identity keys from the real identityKey(). */
async function seedBatch(
  t: Tenant,
  n: number,
  opts: { status?: string; from?: number; role?: string; eventId?: string; people?: Person[] } = {},
): Promise<string> {
  const people = opts.people ?? Array.from({ length: n }, (_, i) => person((opts.from ?? 1) + i));
  const b = await owner.query<{ id: string }>(
    `INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, status, row_count, created_by)
     VALUES ($1, $2, $3, $4, 'Batch', $5, $6, 'user-seed') RETURNING id`,
    [t.id, opts.eventId ?? t.eventId, t.templateVersionId, opts.role ?? 'Participant', opts.status ?? 'ISSUING', people.length],
  );
  const batchId = b.rows[0]!.id;
  await owner.query(
    `INSERT INTO recipients (tenant_id, batch_id, row_number, external_id, full_name, email, identity_key)
     SELECT $1, $2, i + 1, x, f, e, k FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) WITH ORDINALITY AS u(x, f, e, k, i)`,
    [t.id, batchId, people.map((p) => p.externalId), people.map((p) => p.fullName), people.map((p) => p.email), people.map((p) => identityKey(p))],
  );
  return batchId;
}

const count = async (sql: string, params: unknown[]) => (await owner.query<{ n: number }>(sql, params)).rows[0]!.n;
const certCount = (batchId: string) => count('SELECT count(*)::int AS n FROM certificates WHERE batch_id = $1', [batchId]);
const publicCount = (batchId: string) =>
  count('SELECT count(*)::int AS n FROM public_credentials p JOIN certificates c ON c.id = p.certificate_id WHERE c.batch_id = $1', [batchId]);
const batchRow = async (batchId: string) =>
  (await owner.query<{ status: string; issued_at: Date | null; issue_requested_at: Date | null }>('SELECT status, issued_at, issue_requested_at FROM batches WHERE id = $1', [batchId])).rows[0]!;

const guard: AuthGuard = (req, res, next) => {
  res.locals.auth = { userId: 'user-test', email: 'staff@example.test', tenantId: req.get('x-test-tenant') ?? null };
  next();
};
const appWith = (services: Services, b: PgBoss = boss) =>
  createApp({ role: 'web', pool: appPool, modules: [issuanceModule], services, boss: b, authGuard: guard });
const ctxWith = (services: Services): ModuleContext => ({ role: 'worker', pool: appPool, boss, services });
const runJob = (services: Services, tenantId: string, batchId: string) => issuanceModule.workers![0]!.handle({ tenantId, batchId }, ctxWith(services));

const BASE = 'https://certs.example.test';
beforeAll(async () => {
  process.env.PUBLIC_BASE_URL = `${BASE}/`; // the trailing slash is dropped in verifyUrl
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-issuance');
  boss = createBoss(urls.app, { worker: false });
  await boss.start();
});

afterAll(async () => {
  await boss?.stop({ graceful: false });
  await owner?.end();
  await appPool?.end();
});

describe('issuedOn', () => {
  it('is the calendar date in India, not UTC (00:30 IST on 9 Dec is still 8 Dec in UTC)', () => {
    expect(issuedOnFor(new Date('2026-12-08T19:00:00Z'))).toBe('2026-12-09');
    expect(issuedOnFor(new Date('2026-12-09T18:29:59Z'))).toBe('2026-12-09');
  });
});

describe('POST /api/batches/:id/issue', () => {
  it('flips READY to ISSUING, stamps issue_requested_at, enqueues one job keyed by the batch, audits, answers 202', async () => {
    const t = await seedTenant('Issue Route College');
    const batchId = await seedBatch(t, 3, { status: 'READY' });
    const res = await request(appWith(makeFakes().services)).post(`/api/batches/${batchId}/issue`).set('x-test-tenant', t.id);
    expect(res.status).toBe(202);
    const b = await batchRow(batchId);
    expect(b.status).toBe('ISSUING');
    expect(b.issue_requested_at).not.toBeNull();
    const jobs = await owner.query("SELECT data, singleton_key FROM pgboss.job WHERE name = $1 AND data->>'batchId' = $2", [QUEUES.issueBatch, batchId]);
    expect(jobs.rows).toEqual([{ data: { tenantId: t.id, batchId }, singleton_key: batchId }]);
    expect(await count("SELECT count(*)::int AS n FROM audit_log WHERE action = 'batch.issue_requested' AND subject_id = $1 AND actor = 'user-test'", [batchId])).toBe(1);
  });

  it('answers 409 for a batch that is not READY and enqueues nothing', async () => {
    const t = await seedTenant('Not Ready College');
    const batchId = await seedBatch(t, 2, { status: 'ISSUED' });
    const res = await request(appWith(makeFakes().services)).post(`/api/batches/${batchId}/issue`).set('x-test-tenant', t.id);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'NOT_READY', detail: { status: 'ISSUED' } });
    expect(await count("SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 AND data->>'batchId' = $2", [QUEUES.issueBatch, batchId])).toBe(0);
  });

  it('a request that fails after enqueueing leaves no job and the batch READY (same-transaction enqueue)', async () => {
    const t = await seedTenant('Rollback College');
    const batchId = await seedBatch(t, 2, { status: 'READY' });
    const sent: string[] = [];
    const failingBoss = new Proxy(boss, {
      get(target, prop, receiver) {
        if (prop !== 'send') return Reflect.get(target, prop, receiver);
        return async (...args: Parameters<PgBoss['send']>) => {
          const id = await target.send(...args);
          if (id) sent.push(id);
          throw new Error('fail after enqueue');
        };
      },
    });
    const res = await request(appWith(makeFakes().services, failingBoss)).post(`/api/batches/${batchId}/issue`).set('x-test-tenant', t.id);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'INTERNAL' });
    expect(sent).toHaveLength(1);
    expect(await boss.getJobById(QUEUES.issueBatch, sent[0]!)).toBeNull();
    expect((await batchRow(batchId)).status).toBe('READY');
  });

  it('answers 400 for a malformed id and 404 for an unknown batch', async () => {
    const t = await seedTenant('Bad Id College');
    const app = appWith(makeFakes().services);
    expect((await request(app).post('/api/batches/not-a-uuid/issue').set('x-test-tenant', t.id)).status).toBe(400);
    expect((await request(app).post('/api/batches/7d0f4c5e-2b1a-4c3d-9e8f-0a1b2c3d4e5f/issue').set('x-test-tenant', t.id)).status).toBe(404);
  });
});

describe('issue-batch worker', () => {
  it('issues a 75-recipient batch: 75 certificates, 75 public rows, e-mail only where there is an address, batch ISSUED', async () => {
    const t = await seedTenant('Seventy Five College');
    const batchId = await seedBatch(t, 75);
    const { state, services } = makeFakes();
    await runJob(services, t.id, batchId);

    expect(await certCount(batchId)).toBe(75);
    expect(await publicCount(batchId)).toBe(75);
    const b = await batchRow(batchId);
    expect(b.status).toBe('ISSUED');
    expect(b.issued_at).not.toBeNull();
    // every third recipient has no e-mail: 75 - 25 = 50 deliveries
    expect(await count('SELECT count(*)::int AS n FROM deliveries d JOIN certificates c ON c.id = d.certificate_id WHERE c.batch_id = $1', [batchId])).toBe(50);

    // What was signed: the organisation's profile, the event (dates as calendar days), the role, the
    // recipient's name exactly (Indic and long names intact), and the India date.
    const today = issuedOnFor(new Date());
    expect(state.signed).toHaveLength(75);
    expect(new Set(state.signed.map((s) => s.holderName))).toEqual(new Set(NAMES));
    for (const s of state.signed) {
      expect(s).toEqual({
        tenantId: t.id,
        issuer: { name: t.name, kind: 'club', website: TENANT_WEBSITE },
        publicId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
        holderName: expect.any(String),
        event: { name: 'Data Science Hackathon 2026', kind: 'hackathon', startsOn: '2026-10-06', endsOn: '2026-10-11' },
        role: 'Participant',
        issuedOn: today,
        statusListUrl: expect.stringMatching(/^https:\/\/example\.test\/status\//),
        statusIndex: expect.any(Number),
      });
    }
    // The public row mirrors the certificate; holder_name is the same string that was signed.
    const pub = await owner.query(
      `SELECT p.status, p.issuer_name, p.issuer_kind, p.issuer_website, p.event_name, p.role, p.holder_name, to_char(p.issued_on, 'YYYY-MM-DD') AS issued_on,
              p.tenant_id, p.credential_jwt = c.credential_jwt AS same_jwt, p.public_id AS public_id, p.public_id = c.public_id AS same_id
         FROM public_credentials p JOIN certificates c ON c.id = p.certificate_id JOIN recipients r ON r.id = c.recipient_id
        WHERE c.batch_id = $1 AND r.full_name = $2 LIMIT 1`,
      [batchId, LONG_NAME],
    );
    expect(pub.rows[0]).toEqual({
      status: 'VALID', issuer_name: t.name, issuer_kind: 'club', issuer_website: TENANT_WEBSITE, event_name: 'Data Science Hackathon 2026',
      role: 'Participant', holder_name: LONG_NAME, issued_on: today, tenant_id: t.id, same_jwt: true, public_id: expect.any(String), same_id: true,
    });
    expect(state.signed.find((s) => s.publicId === pub.rows[0].public_id)!.holderName).toBe(pub.rows[0].holder_name);
    // Certificates carry the event, role and identity of their recipient.
    const mismatched = await count(
      `SELECT count(*)::int AS n FROM certificates c JOIN recipients r ON r.id = c.recipient_id
        WHERE c.batch_id = $1 AND (c.event_id <> $2 OR c.role <> 'Participant' OR c.identity_key <> r.identity_key)`,
      [batchId, t.eventId],
    );
    expect(mismatched).toBe(0);

    const progress = await request(appWith(services)).get(`/api/batches/${batchId}/progress`).set('x-test-tenant', t.id);
    expect(progress.body).toEqual({ status: 'ISSUED', total: 75, issued: 75, withheld: 0, ineligible: 0, failed: 0 });
  });

  it('running the job again after it finished creates nothing new', async () => {
    const t = await seedTenant('Twice College');
    const batchId = await seedBatch(t, 75);
    const { state, services } = makeFakes();
    await runJob(services, t.id, batchId);
    await runJob(services, t.id, batchId);
    expect(await certCount(batchId)).toBe(75);
    expect(await publicCount(batchId)).toBe(75);
    expect(state.signed).toHaveLength(75);
    expect(await count("SELECT count(*)::int AS n FROM audit_log WHERE action = 'batch.issued' AND subject_id = $1", [batchId])).toBe(1);
  });

  it('two deliveries of the same job at the same moment still give one certificate per recipient', async () => {
    const t = await seedTenant('Concurrent College');
    const batchId = await seedBatch(t, 150);
    const { state, services } = makeFakes();
    await Promise.all([runJob(services, t.id, batchId), runJob(services, t.id, batchId)]);
    expect(await certCount(batchId)).toBe(150);
    expect(await publicCount(batchId)).toBe(150);
    expect(state.signed).toHaveLength(150);
    expect((await batchRow(batchId)).status).toBe('ISSUED');
  });

  it('a crash mid-batch keeps the committed chunk, rolls back the rest, and the retry finishes with no duplicates or lost status indexes', async () => {
    const t = await seedTenant('Crash College');
    const batchId = await seedBatch(t, 250);
    const { state, services } = makeFakes();
    state.failSignAfter = 150; // chunk 1 (100) commits; chunk 2 dies at its 51st recipient
    await expect(runJob(services, t.id, batchId)).rejects.toThrow('fake signer down');
    expect(await certCount(batchId)).toBe(100);
    expect(await publicCount(batchId)).toBe(100);
    expect((await batchRow(batchId)).status).toBe('ISSUING');
    // the rolled-back chunk returned its 50 status indexes: the list handed out exactly 100
    expect(await count('SELECT next_index AS n FROM status_lists WHERE tenant_id = $1', [t.id])).toBe(100);

    state.failSignAfter = Infinity;
    await runJob(services, t.id, batchId);
    expect(await certCount(batchId)).toBe(250);
    expect(await publicCount(batchId)).toBe(250);
    expect(await count('SELECT count(DISTINCT recipient_id)::int AS n FROM certificates WHERE batch_id = $1', [batchId])).toBe(250);
    expect(await count('SELECT next_index AS n FROM status_lists WHERE tenant_id = $1', [t.id])).toBe(250);
    expect(await count('SELECT count(*)::int AS n FROM deliveries d JOIN certificates c ON c.id = d.certificate_id WHERE c.batch_id = $1', [batchId])).toBe(167);
    expect((await batchRow(batchId)).status).toBe('ISSUED');
  });

  it('two batches of one event and role racing for the same people: one issues, the other withholds, neither fails', async () => {
    const t = await seedTenant('Race College');
    const a = await seedBatch(t, 10);
    const b = await seedBatch(t, 10); // the same 10 people
    const { state, services } = makeFakes();
    // Hold both jobs at their first allocation, so both have passed the "already holds a VALID one" check.
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    state.beforeAllocate = async () => {
      if (++arrived === 2) release();
      if (arrived <= 2) await both;
    };
    await Promise.all([runJob(services, t.id, a), runJob(services, t.id, b)]);
    expect(await count("SELECT count(*)::int AS n FROM certificates WHERE tenant_id = $1 AND status = 'VALID'", [t.id])).toBe(10);
    const app = appWith(services);
    for (const batchId of [a, b]) {
      const p = (await request(app).get(`/api/batches/${batchId}/progress`).set('x-test-tenant', t.id)).body;
      expect(p.status).toBe('ISSUED');
      expect(p.issued + p.withheld).toBe(10);
    }
    // the loser's first recipient lost at the insert: its status index was allocated and is left unused
    expect(await count('SELECT next_index AS n FROM status_lists WHERE tenant_id = $1', [t.id])).toBe(11);
  });

  it(`after ${MAX_ATTEMPTS} failed attempts the batch is FAILED and progress counts the recipients not issued`, async () => {
    const t = await seedTenant('Failing College');
    const batchId = await seedBatch(t, 130);
    const { state, services } = makeFakes();
    state.failSignAfter = 100;
    for (let i = 1; i < MAX_ATTEMPTS; i++) await expect(runJob(services, t.id, batchId)).rejects.toThrow('fake signer down');
    expect((await batchRow(batchId)).status).toBe('ISSUING');
    await runJob(services, t.id, batchId); // last attempt: no throw, so pg-boss stops retrying
    expect((await batchRow(batchId)).status).toBe('FAILED');
    const progress = await request(appWith(services)).get(`/api/batches/${batchId}/progress`).set('x-test-tenant', t.id);
    expect(progress.body).toEqual({ status: 'FAILED', total: 130, issued: 100, withheld: 0, ineligible: 0, failed: 30 });
    const failed = await owner.query("SELECT detail FROM audit_log WHERE action = 'batch.failed' AND subject_id = $1", [batchId]);
    expect(failed.rows).toEqual([{ detail: { reason: 'Error', attempts: MAX_ATTEMPTS, issued: 100, withheld: 0, ineligible: 0, notIssued: 30 } }]);
    // A FAILED batch is left alone by a late delivery of the job.
    state.failSignAfter = Infinity;
    await runJob(services, t.id, batchId);
    expect(await certCount(batchId)).toBe(100);
  });

  it('a recipient who already holds a VALID certificate for the event in this role is withheld, recorded with ids only, and counted', async () => {
    const t = await seedTenant('Withheld College');
    const first = await seedBatch(t, 10); // persons 1..10
    const { services } = makeFakes();
    await runJob(services, t.id, first);
    const revoked = await owner.query<{ id: string }>(
      "UPDATE certificates SET status = 'REVOKED', revoked_at = now(), revoke_reason = 'test' WHERE batch_id = $1 AND identity_key = $2 RETURNING id",
      [first, identityKey(person(10))],
    );
    expect(revoked.rowCount).toBe(1);

    const second = await seedBatch(t, 10, { from: 6 }); // persons 6..15: 6..9 hold VALID ones, 10 was revoked
    await runJob(services, t.id, second);
    await runJob(services, t.id, second); // re-run: nothing recorded twice
    expect(await certCount(second)).toBe(6);
    const progress = await request(appWith(services)).get(`/api/batches/${second}/progress`).set('x-test-tenant', t.id);
    expect(progress.body).toEqual({ status: 'ISSUED', total: 10, issued: 6, withheld: 4, ineligible: 0, failed: 0 });
    const audits = await owner.query<{ detail: Record<string, unknown> }>(
      "SELECT a.detail FROM audit_log a JOIN recipients r ON a.subject_id = r.id::text WHERE a.action = 'certificate.withheld' AND r.batch_id = $1",
      [second],
    );
    expect(audits.rows).toHaveLength(4);
    for (const a of audits.rows) {
      expect(Object.keys(a.detail).sort()).toEqual(['batchId', 'existingCertificateId']);
      expect(a.detail.batchId).toBe(second);
    }
    expect(await count("SELECT count(*)::int AS n FROM certificates WHERE tenant_id = $1 AND status = 'VALID' AND identity_key = $2", [t.id, identityKey(person(7))])).toBe(1);
  });
});

describe('the general model: events, roles and identities (DEC-014)', () => {
  const validFor = (tenantId: string) => count("SELECT count(*)::int AS n FROM certificates WHERE tenant_id = $1 AND status = 'VALID'", [tenantId]);

  it('the same person as Winner and as Coordinator of one event gets both certificates', async () => {
    const t = await seedTenant('Two Roles Club');
    const winners = await seedBatch(t, 6, { role: 'Winner' });
    const coordinators = await seedBatch(t, 6, { role: 'Coordinator' }); // the same 6 people
    const { state, services } = makeFakes();
    await runJob(services, t.id, winners);
    await runJob(services, t.id, coordinators);
    expect([await certCount(winners), await certCount(coordinators), await validFor(t.id)]).toEqual([6, 6, 12]);
    expect(state.signed.filter((s) => s.role === 'Coordinator')).toHaveLength(6);
    const pub = await owner.query("SELECT DISTINCT role FROM public_credentials WHERE tenant_id = $1 ORDER BY role", [t.id]);
    expect(pub.rows).toEqual([{ role: 'Coordinator' }, { role: 'Winner' }]);
  });

  it('the same person as Winner twice in one event: the second run withholds them', async () => {
    const t = await seedTenant('Winner Twice Club');
    const first = await seedBatch(t, 4, { role: 'Winner' });
    const second = await seedBatch(t, 4, { role: 'Winner' });
    const { services } = makeFakes();
    await runJob(services, t.id, first);
    await runJob(services, t.id, second);
    const progress = await request(appWith(services)).get(`/api/batches/${second}/progress`).set('x-test-tenant', t.id);
    expect(progress.body).toEqual({ status: 'ISSUED', total: 4, issued: 0, withheld: 4, ineligible: 0, failed: 0 });
    expect(await validFor(t.id)).toBe(4);
  });

  it('the same person as Winner of another event is issued again', async () => {
    const t = await seedTenant('Two Events Club');
    const other = await seedEvent(t.id, { name: 'Winter Webinar' });
    const a = await seedBatch(t, 3, { role: 'Winner' });
    const b = await seedBatch(t, 3, { role: 'Winner', eventId: other });
    const { state, services } = makeFakes();
    await runJob(services, t.id, a);
    await runJob(services, t.id, b);
    expect([await certCount(a), await certCount(b)]).toEqual([3, 3]);
    // An event without dates signs null dates, not a made-up day.
    expect(state.signed.at(-1)!.event).toEqual({ name: 'Winter Webinar', kind: 'hackathon', startsOn: null, endsOn: null });
  });

  it('e-mail first: the same e-mail with another id is withheld; the same id with another e-mail is a different person', async () => {
    const t = await seedTenant('Identity Club');
    const first = await seedBatch(t, 0, {
      people: [
        { externalId: 'R-1', fullName: 'Asha Rao', email: 'asha@example.test' },
        { externalId: 'R-2', fullName: 'Ravi Kumar', email: 'ravi@example.test' },
        { externalId: null, fullName: 'प्रिया शर्मा', email: null },
      ],
    });
    const second = await seedBatch(t, 0, {
      people: [
        { externalId: 'NEW-9', fullName: 'Asha R.', email: 'ASHA@Example.test' }, // same e-mail, other id and spelling: withheld
        { externalId: 'R-2', fullName: 'Ravi Kumar', email: 'ravi.k@example.test' }, // same id, other e-mail: issued
        { externalId: null, fullName: '  प्रिया   शर्मा ', email: null }, // same name, no e-mail or id: withheld
      ],
    });
    const { services } = makeFakes();
    await runJob(services, t.id, first);
    await runJob(services, t.id, second);
    const issued = await owner.query('SELECT r.external_id FROM certificates c JOIN recipients r ON r.id = c.recipient_id WHERE c.batch_id = $1', [second]);
    expect(issued.rows).toEqual([{ external_id: 'R-2' }]);
    const progress = await request(appWith(services)).get(`/api/batches/${second}/progress`).set('x-test-tenant', t.id);
    expect(progress.body).toMatchObject({ issued: 1, withheld: 2 });
  });

  it('a FAILED batch can be issued again: only the missing recipients are issued, and the attempt count starts afresh', async () => {
    const t = await seedTenant('Retry Club');
    const batchId = await seedBatch(t, 130);
    const { state, services } = makeFakes();
    state.failSignAfter = 100;
    for (let i = 1; i < MAX_ATTEMPTS; i++) await expect(runJob(services, t.id, batchId)).rejects.toThrow('fake signer down');
    await runJob(services, t.id, batchId);
    expect((await batchRow(batchId)).status).toBe('FAILED');
    const firstRequest = (await batchRow(batchId)).issue_requested_at;

    const app = appWith(services);
    const res = await request(app).post(`/api/batches/${batchId}/issue`).set('x-test-tenant', t.id);
    expect([res.status, res.body]).toEqual([202, { id: batchId, status: 'ISSUING' }]);
    const b = await batchRow(batchId);
    expect(b.status).toBe('ISSUING');
    expect(b.issue_requested_at!.getTime()).toBeGreaterThan(firstRequest?.getTime() ?? 0);
    expect(await count("SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 AND data->>'batchId' = $2", [QUEUES.issueBatch, batchId])).toBe(1);
    const req = await owner.query("SELECT detail FROM audit_log WHERE action = 'batch.issue_requested' AND subject_id = $1", [batchId]);
    expect(req.rows).toEqual([{ detail: { previousStatus: 'FAILED' } }]);
    // A second request while it runs is refused.
    expect((await request(app).post(`/api/batches/${batchId}/issue`).set('x-test-tenant', t.id)).status).toBe(409);

    // One more failure after the re-issue is a first attempt again, not the fourth: still ISSUING, retried.
    await expect(runJob(services, t.id, batchId)).rejects.toThrow('fake signer down');
    expect((await batchRow(batchId)).status).toBe('ISSUING');

    state.failSignAfter = Infinity;
    await runJob(services, t.id, batchId);
    expect((await batchRow(batchId)).status).toBe('ISSUED');
    expect(await certCount(batchId)).toBe(130);
    expect(await count('SELECT count(DISTINCT recipient_id)::int AS n FROM certificates WHERE batch_id = $1', [batchId])).toBe(130);
    expect(state.signed).toHaveLength(130); // 100 before, 30 after: nobody signed twice
    expect((await request(app).post(`/api/batches/${batchId}/issue`).set('x-test-tenant', t.id)).status).toBe(409);
  });

  it('issue refuses to leave a batch ISSUING when the queue returns no job', async () => {
    const t = await seedTenant('No Job Club');
    const batchId = await seedBatch(t, 2, { status: 'READY' });
    const nullBoss = new Proxy(boss, { get: (target, prop, receiver) => (prop === 'send' ? async () => null : Reflect.get(target, prop, receiver)) });
    const res = await request(appWith(makeFakes().services, nullBoss)).post(`/api/batches/${batchId}/issue`).set('x-test-tenant', t.id);
    expect(res.status).toBe(500);
    expect((await batchRow(batchId)).status).toBe('READY');
  });
});

describe('certificates: list, detail, revoke', () => {
  let t: Tenant;
  let other: Tenant;
  let batchId: string;
  let otherBatch: string;
  const fakes = makeFakes();

  beforeAll(async () => {
    t = await seedTenant('Revoke College');
    other = await seedTenant('Other College');
    batchId = await seedBatch(t, 12);
    otherBatch = await seedBatch(other, 3);
    await runJob(fakes.services, t.id, batchId);
    await runJob(fakes.services, other.id, otherBatch);
  });
  const ids = async (b: string) => (await owner.query<{ id: string }>('SELECT id FROM certificates WHERE batch_id = $1 ORDER BY id', [b])).rows.map((r) => r.id);

  it('the list is cursor-paged by batch with no overlap and no gap, and never includes the credential or token hash', async () => {
    const app = appWith(fakes.services);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: request.Response = await request(app)
        .get('/api/certificates')
        .query({ batchId, limit: 5, ...(cursor ? { cursor } : {}) })
        .set('x-test-tenant', t.id);
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeLessThanOrEqual(5);
      for (const item of res.body.items) {
        expect(item).not.toHaveProperty('credentialJwt');
        expect(item).not.toHaveProperty('holderTokenHash');
        seen.push(item.id);
      }
      cursor = res.body.nextCursor;
    } while (cursor);
    expect(seen.slice().sort()).toEqual(await ids(batchId));
    expect(new Set(seen).size).toBe(12);
  });

  it('the list refuses a limit above 100', async () => {
    const res = await request(appWith(fakes.services)).get('/api/certificates').query({ limit: 101 }).set('x-test-tenant', t.id);
    expect(res.status).toBe(400);
  });

  it('detail answers the certificate, and 404 for an unknown id', async () => {
    const [id] = await ids(batchId);
    const app = appWith(fakes.services);
    const res = await request(app).get(`/api/certificates/${id}`).set('x-test-tenant', t.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, batchId, status: 'VALID', revokedAt: null });
    expect(res.body.publicId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(res.body.verifyUrl).toBe(`${BASE}/v/${res.body.publicId}`);
    expect(res.body).not.toHaveProperty('credentialJwt');
    expect((await request(app).get('/api/certificates/7d0f4c5e-2b1a-4c3d-9e8f-0a1b2c3d4e5f').set('x-test-tenant', t.id)).status).toBe(404);
  });

  it('revoke flips the certificate, the public row and the status bit together, schedules a publish and audits', async () => {
    const [id] = await ids(batchId);
    const res = await request(appWith(fakes.services)).post(`/api/certificates/${id}/revoke`).set('x-test-tenant', t.id).send({ reason: '  Issued to the wrong person  ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, status: 'REVOKED', revokeReason: 'Issued to the wrong person' });
    const row = await owner.query(
      `SELECT c.status, c.revoked_at IS NOT NULL AS revoked, p.status AS public_status, get_bit(s.bits, c.status_index) AS bit, c.status_list_id
         FROM certificates c JOIN public_credentials p ON p.certificate_id = c.id JOIN status_lists s ON s.id = c.status_list_id WHERE c.id = $1`,
      [id],
    );
    expect(row.rows[0]).toMatchObject({ status: 'REVOKED', revoked: true, public_status: 'REVOKED', bit: 1 });
    expect(fakes.state.published).toContain(row.rows[0].status_list_id);
    const a = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'certificate.revoked' AND subject_id = $1", [id]);
    expect(a.rows).toEqual([{ actor: 'user-test', detail: {} }]);
  });

  it('revoking a certificate that is not VALID answers 409', async () => {
    const [id] = await ids(batchId); // revoked by the previous test
    const res = await request(appWith(fakes.services)).post(`/api/certificates/${id}/revoke`).set('x-test-tenant', t.id).send({ reason: 'again please' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'NOT_VALID', detail: { status: 'REVOKED' } });
  });

  it('revoke is all or nothing: when the status list update fails, the certificate, public row and bit are unchanged', async () => {
    const [, id] = await ids(batchId);
    const broken = makeFakes();
    broken.state.failSetRevoked = true;
    const res = await request(appWith(broken.services)).post(`/api/certificates/${id}/revoke`).set('x-test-tenant', t.id).send({ reason: 'Duplicate record' });
    expect(res.status).toBe(500);
    const row = await owner.query(
      `SELECT c.status, c.revoked_at, c.revoke_reason, p.status AS public_status, get_bit(s.bits, c.status_index) AS bit
         FROM certificates c JOIN public_credentials p ON p.certificate_id = c.id JOIN status_lists s ON s.id = c.status_list_id WHERE c.id = $1`,
      [id],
    );
    expect(row.rows[0]).toEqual({ status: 'VALID', revoked_at: null, revoke_reason: null, public_status: 'VALID', bit: 0 });
    expect(await count("SELECT count(*)::int AS n FROM audit_log WHERE action = 'certificate.revoked' AND subject_id = $1", [id])).toBe(0);
  });

  it('the revoke reason must be 3 to 500 characters after trimming', async () => {
    const [, , id] = await ids(batchId);
    const app = appWith(fakes.services);
    for (const reason of ['  ab ', 'x'.repeat(501), undefined]) {
      const res = await request(app).post(`/api/certificates/${id}/revoke`).set('x-test-tenant', t.id).send(reason === undefined ? {} : { reason });
      expect(res.status).toBe(400);
    }
    expect(await count("SELECT count(*)::int AS n FROM certificates WHERE id = $1 AND status = 'VALID'", [id])).toBe(1);
  });

  it('tenant isolation: another tenant cannot see, list, issue, revoke or read progress of these batches and certificates', async () => {
    const [id] = await ids(otherBatch);
    const app = appWith(fakes.services);
    const as = (path: string) => request(app).get(path).set('x-test-tenant', t.id);
    expect((await as(`/api/certificates/${id}`)).status).toBe(404);
    expect((await as(`/api/batches/${otherBatch}/progress`)).status).toBe(404);
    const list = await as(`/api/certificates?batchId=${otherBatch}`);
    expect(list.body).toEqual({ items: [], nextCursor: null });
    const all = await as('/api/certificates?limit=100');
    expect(all.body.items.every((c: { batchId: string }) => c.batchId === batchId)).toBe(true);
    expect((await request(app).post(`/api/certificates/${id}/revoke`).set('x-test-tenant', t.id).send({ reason: 'not mine' })).status).toBe(404);
    expect((await request(app).post(`/api/batches/${otherBatch}/issue`).set('x-test-tenant', t.id)).status).toBe(404);
    expect(await count("SELECT count(*)::int AS n FROM certificates WHERE id = $1 AND status = 'VALID'", [id])).toBe(1);
    // and a job naming the wrong tenant issues nothing
    const otherReady = await seedBatch(other, 2);
    await runJob(fakes.services, t.id, otherReady);
    expect(await certCount(otherReady)).toBe(0);
  });

  it('answers 403 when the signed-in user has no organisation', async () => {
    const res = await request(appWith(fakes.services)).get('/api/certificates');
    expect(res.status).toBe(403);
  });
});

describe('certificates: search and filters', () => {
  let t: Tenant;
  let other: string; // a second event
  const fakes = makeFakes();
  const people: Person[] = [
    { externalId: 'S-1', fullName: 'Asha_Rao', email: 'asha.rao@example.test' },
    { externalId: 'S-2', fullName: 'AshaXRao', email: 'x@example.test' },
    { externalId: 'S-3', fullName: 'प्रिया शर्मा', email: 'PRIYA@Example.test' },
    { externalId: 'S-4', fullName: '100% Kumar', email: null },
  ];
  beforeAll(async () => {
    t = await seedTenant('Search Club');
    other = await seedEvent(t.id, { name: 'Other Event' });
    await runJob(fakes.services, t.id, await seedBatch(t, 0, { people, role: 'Winner' }));
    await runJob(fakes.services, t.id, await seedBatch(t, 0, { people: people.slice(0, 2), role: 'Speaker', eventId: other }));
  });
  const list = async (query: Record<string, string>) => {
    const res = await request(appWith(fakes.services)).get('/api/certificates').query({ limit: '100', ...query }).set('x-test-tenant', t.id);
    expect(res.status).toBe(200);
    return res.body.items as Array<{ holderName: string; eventName: string; role: string; eventId: string; status: string; externalId: string | null }>;
  };

  it('items carry the verify link built from PUBLIC_BASE_URL; without that setting the list answers 503, never a made-up link', async () => {
    const items = (await request(appWith(fakes.services)).get('/api/certificates').set('x-test-tenant', t.id)).body.items as Array<{ publicId: string; verifyUrl: string }>;
    expect(items.length).toBeGreaterThan(0);
    for (const i of items) expect(i.verifyUrl).toBe(`${BASE}/v/${i.publicId}`);
    const saved = process.env.PUBLIC_BASE_URL;
    try {
      for (const bad of [undefined, 'not a url', 'ftp://certs.example.test']) {
        if (bad === undefined) delete process.env.PUBLIC_BASE_URL;
        else process.env.PUBLIC_BASE_URL = bad;
        const res = await request(appWith(fakes.services)).get('/api/certificates').set('x-test-tenant', t.id);
        expect([res.status, res.body]).toEqual([503, { error: 'NOT_CONFIGURED', detail: { setting: 'PUBLIC_BASE_URL' } }]);
      }
    } finally {
      process.env.PUBLIC_BASE_URL = saved;
    }
  });

  it('items carry the event id and name and the role', async () => {
    const items = await list({ eventId: other });
    expect(items.map((i) => [i.holderName, i.eventName, i.role, i.eventId]).sort()).toEqual([
      ['AshaXRao', 'Other Event', 'Speaker', other],
      ['Asha_Rao', 'Other Event', 'Speaker', other],
    ]);
  });

  it('filters by event, role and status, together', async () => {
    expect(await list({ eventId: t.eventId })).toHaveLength(4);
    expect(await list({ role: 'Speaker' })).toHaveLength(2);
    expect(await list({ role: 'Winner', eventId: other })).toHaveLength(0);
    const [first] = await list({ eventId: t.eventId });
    const certId = (await owner.query<{ id: string }>("SELECT c.id FROM certificates c JOIN recipients r ON r.id = c.recipient_id WHERE r.external_id = 'S-4'")).rows[0]!.id;
    await request(appWith(fakes.services)).post(`/api/certificates/${certId}/revoke`).set('x-test-tenant', t.id).send({ reason: 'test revoke' });
    expect((await list({ status: 'REVOKED' })).map((i) => i.holderName)).toEqual(['100% Kumar']);
    expect(await list({ status: 'VALID', eventId: t.eventId })).toHaveLength(3);
    expect(first).toBeDefined();
  });

  it('q matches part of the name or e-mail in any case, and treats % and _ literally', async () => {
    const names = async (q: string) => (await list({ q })).map((i) => i.holderName).sort();
    expect(await names('asha')).toEqual(['AshaXRao', 'AshaXRao', 'Asha_Rao', 'Asha_Rao']);
    expect(await names('a_r')).toEqual(['Asha_Rao', 'Asha_Rao']); // "_" is not "any character"
    expect(await names('100%')).toEqual(['100% Kumar']);
    expect(await names('%')).toEqual(['100% Kumar']);
    expect(await names('priya@example')).toEqual(['प्रिया शर्मा']); // e-mail, any case
    expect(await names('प्रिया')).toEqual(['प्रिया शर्मा']);
    expect(await names('nobody')).toEqual([]);
  });

  it('refuses bad filters with 400', async () => {
    const app = appWith(fakes.services);
    for (const query of [{ eventId: 'nope' }, { status: 'valid' }, { role: 'r'.repeat(81) }, { q: 'q'.repeat(201) }, { q: '  ' }]) {
      expect((await request(app).get('/api/certificates').query(query).set('x-test-tenant', t.id)).status).toBe(400);
    }
  });
});

describe('end to end: paste, issue, list (batches and issuance modules together)', () => {
  it('a pasted run is issued and listed with what the batch writer stored', async () => {
    const t = await seedTenant('End To End Club');
    const { state, services } = makeFakes();
    const app = createApp({ role: 'web', pool: appPool, modules: [batchesModule, issuanceModule], services, boss, authGuard: guard });
    const ev = await request(app).post('/api/events').set('x-test-tenant', t.id).send({ name: 'Build Weekend', kind: 'hackathon', startsOn: '2026-12-05', endsOn: '2026-12-06' });
    expect(ev.status).toBe(201);
    const rows = `Full Name,E-mail\n${NAMES[0]},priya@example.test\n${NAMES[1]},\n${LONG_NAME},long@example.test\n`;
    const run = await request(app).post('/api/batches').set('x-test-tenant', t.id)
      .field('eventId', ev.body.id).field('templateVersionId', t.templateVersionId).field('role', 'Runner-up').field('name', 'Weekend').field('rows', rows);
    expect(run.status).toBe(201);
    expect((await request(app).post(`/api/batches/${run.body.id}/issue`).set('x-test-tenant', t.id)).status).toBe(202);
    await runJob(services, t.id, run.body.id);

    const list = await request(app).get('/api/certificates').query({ batchId: run.body.id }).set('x-test-tenant', t.id);
    expect(list.body.items.map((i: { holderName: string; email: string | null; eventName: string; role: string; externalId: string | null }) => [i.holderName, i.email, i.eventName, i.role, i.externalId]).sort()).toEqual(
      [
        [NAMES[0], 'priya@example.test', 'Build Weekend', 'Runner-up', null],
        [NAMES[1], null, 'Build Weekend', 'Runner-up', null],
        [LONG_NAME, 'long@example.test', 'Build Weekend', 'Runner-up', null],
      ].sort(),
    );
    expect(state.signed.map((s) => [s.holderName, s.role, s.event.startsOn, s.event.endsOn]).sort()).toEqual(
      [NAMES[0], NAMES[1], LONG_NAME].map((n) => [n, 'Runner-up', '2026-12-05', '2026-12-06']).sort(),
    );
    const pub = await owner.query('SELECT holder_name FROM public_credentials WHERE tenant_id = $1', [t.id]);
    expect(pub.rows.map((r) => r.holder_name).sort()).toEqual([NAMES[0], NAMES[1], LONG_NAME].sort());
  });
});
