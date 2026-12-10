// P3: the issue worker with eligibility: only eligible or overridden recipients are issued, each certificate
// emits `certificate.issued` in the same transaction as its insert, and the counts include `ineligible`.
// Real Postgres; fakes for the signer, status list, delivery and webhooks (P2 implements the real emitter).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CredentialInput, ModuleContext, Services, WebhookEvent } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { identityKey } from '../src/identity.js';
import { batchCounts, handleIssueBatch } from '../src/modules/issuance/worker.js';
import { urls } from './db-urls.js';

const HINDI = 'प्रिया शर्मा';
const TAMIL = 'கார்த்திகேயன் சுப்பிரமணியம்';
const NAME_120 = 'Ananya Venkataraman Subramaniam Iyer '.repeat(4).slice(0, 120);

let owner: pg.Client;
let pool: Pool;
let tenantId: string;
let tvId: string;

type Emitted = WebhookEvent & { tenantId: string; visibleInTx: number; visibleOutside: number };

function makeFakes() {
  const state = { signed: [] as CredentialInput[], emitted: [] as Emitted[], failEmitAt: Infinity, failSign: false };
  const services: Services = {
    signer: {
      async issueCredential(input) {
        if (state.failSign) throw new Error('fake signer down');
        state.signed.push(input);
        return { jwt: `h.${Buffer.from(input.publicId).toString('base64url')}.s`, kid: 'fake-kid-0001', credential: {} };
      },
      signCredential: async () => { throw new Error('unused'); },
      verifyCredential: async () => { throw new Error('unused'); },
    },
    status: {
      async allocate(tx, t) {
        const r = await tx.client.query<{ id: string; idx: number }>('UPDATE status_lists SET next_index = next_index + 1 WHERE tenant_id = $1 RETURNING id, next_index - 1 AS idx', [t]);
        return { statusListId: r.rows[0]!.id, statusIndex: r.rows[0]!.idx, statusListUrl: `https://example.test/status/${r.rows[0]!.id}` };
      },
      setRevoked: async () => { throw new Error('unused'); },
      schedulePublish: async () => { throw new Error('unused'); },
    },
    templates: { getVersion: async () => { throw new Error('unused'); }, readBackground: async () => { throw new Error('unused'); } },
    renderer: { renderPdf: async () => { throw new Error('unused'); } },
    delivery: { enqueueCertificateEmail: async () => {} },
    staticPublish: { scheduleCertificate: async () => {}, scheduleStatusList: async () => {} },
    webhooks: {
      // Proves the transaction: the certificate is visible through the caller's tx, and not yet to anyone else.
      async emit(tx, t, event) {
        if (state.emitted.length + 1 >= state.failEmitAt) throw new Error('fake webhook queue down');
        const inTx = await tx.client.query<{ n: number }>('SELECT count(*)::int AS n FROM certificates WHERE id = $1 AND public_id = $2', [event.certificateId, event.publicId]);
        const outside = await owner.query<{ n: number }>('SELECT count(*)::int AS n FROM certificates WHERE id = $1', [event.certificateId]);
        state.emitted.push({ ...event, tenantId: t, visibleInTx: inTx.rows[0]!.n, visibleOutside: outside.rows[0]!.n });
      },
    },
  };
  return { state, services };
}

type Row = { name: string; email?: string; eligible?: boolean; overridden?: boolean };
/** A batch on its own new event (so names never collide across tests), or on `event` when given. */
async function seedBatch(rows: Row[], event?: string): Promise<string> {
  const ev = event ?? (await newEvent());
  const b = await owner.query<{ id: string }>(
    `INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, status, row_count, created_by, issue_requested_at)
     VALUES ($1, $2, $3, 'Completion', 'Run', 'ISSUING', $4, 'user-seed', now()) RETURNING id`,
    [tenantId, ev, tvId, rows.length],
  );
  const batchId = b.rows[0]!.id;
  for (const [i, r] of rows.entries()) {
    const eligible = r.eligible ?? true;
    await owner.query(
      `INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, email, identity_key, eligible, ineligible_reasons, override_reason, overridden_by, overridden_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        tenantId, batchId, i + 2, r.name, r.email ?? null, identityKey({ email: r.email ?? null, externalId: null, fullName: r.name }), eligible,
        eligible ? null : JSON.stringify(['attendance 62 is below 75']),
        r.overridden ? 'medical leave' : null, r.overridden ? 'user-seed' : null, r.overridden ? new Date() : null,
      ],
    );
  }
  return batchId;
}
async function newEvent(): Promise<string> {
  return (await owner.query<{ id: string }>("INSERT INTO events (tenant_id, name, kind) VALUES ($1, 'Course 2026', 'course') RETURNING id", [tenantId])).rows[0]!.id;
}
const ctxOf = (services: Services): ModuleContext => ({ role: 'worker', pool, services });
/** Runs the job like pg-boss would: until it stops asking for a retry (at most `tries` deliveries). */
async function runJob(services: Services, batchId: string, tries = 5) {
  for (let i = 0; i < tries; i++) {
    try {
      await handleIssueBatch({ tenantId, batchId }, ctxOf(services));
      return;
    } catch {
      /* pg-boss would retry */
    }
  }
}
const issuedNames = async (batchId: string) =>
  (await owner.query<{ full_name: string }>('SELECT r.full_name FROM certificates c JOIN recipients r ON r.id = c.recipient_id WHERE c.batch_id = $1 ORDER BY r.row_number', [batchId])).rows.map((r) => r.full_name);
const counts = (batchId: string) => withTenant(pool, tenantId, (tx) => batchCounts(tx, batchId));

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  pool = createPool(urls.app, 'cm-test-rules-worker');
  tenantId = (await owner.query<{ id: string }>("INSERT INTO tenants (name, kind) VALUES ('Worker', 'institute') RETURNING id")).rows[0]!.id;
  const tpl = await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'T') RETURNING id", [tenantId]);
  tvId = (
    await owner.query<{ id: string }>(
      `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
       VALUES ($1, $2, 1, 'bg/x.jpg', 'sha', 842, 595, '{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
      [tenantId, tpl.rows[0]!.id],
    )
  ).rows[0]!.id;
  await owner.query("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16384), 'hex'))", [tenantId]);
});

afterAll(async () => {
  await owner?.end();
  await pool?.end();
});

describe('issue worker with eligibility', () => {
  it('issues only eligible and overridden recipients; the batch finishes ISSUED; counts and the audit include ineligible', async () => {
    const { state, services } = makeFakes();
    const batchId = await seedBatch([
      { name: HINDI, email: 'priya@example.test' },
      { name: TAMIL, eligible: false },
      { name: NAME_120, eligible: false, overridden: true },
      { name: 'Asha Rao', eligible: false },
      { name: 'Ravi Kumar', email: 'ravi@example.test' },
    ]);
    await runJob(services, batchId);
    expect(await issuedNames(batchId)).toEqual([HINDI, NAME_120, 'Ravi Kumar']);
    expect(state.signed.map((s) => s.holderName)).toEqual([HINDI, NAME_120, 'Ravi Kumar']);
    expect((await owner.query('SELECT status FROM batches WHERE id = $1', [batchId])).rows[0].status).toBe('ISSUED');
    expect(await counts(batchId)).toEqual({ total: 5, issued: 3, withheld: 0, ineligible: 2 });
    const audit = await owner.query("SELECT detail FROM audit_log WHERE action = 'batch.issued' AND subject_id = $1", [batchId]);
    expect(audit.rows).toEqual([{ detail: { issued: 3, withheld: 0, ineligible: 2 } }]);
  });

  it('emits certificate.issued once per certificate, in the same transaction as the insert, with ids only', async () => {
    const { state, services } = makeFakes();
    const batchId = await seedBatch([{ name: HINDI }, { name: TAMIL, eligible: false }, { name: 'Ravi Kumar', eligible: false, overridden: true }]);
    await runJob(services, batchId);
    const certs = await owner.query<{ id: string; public_id: string }>('SELECT c.id, c.public_id FROM certificates c JOIN recipients r ON r.id = c.recipient_id WHERE c.batch_id = $1 ORDER BY r.row_number', [batchId]);
    expect(certs.rows).toHaveLength(2);
    expect(state.emitted.map(({ occurredAt: _, ...e }) => e)).toEqual(
      certs.rows.map((c) => ({ type: 'certificate.issued', certificateId: c.id, publicId: c.public_id, tenantId, visibleInTx: 1, visibleOutside: 0 })),
    );
    for (const e of state.emitted) expect(Date.now() - Date.parse(e.occurredAt)).toBeLessThan(60_000);
  });

  it('a failing emit rolls the certificate back with it: no certificate is ever committed without its event', async () => {
    const { state, services } = makeFakes();
    const batchId = await seedBatch([{ name: 'Asha Rao' }, { name: 'Meena Iyer' }, { name: 'Ravi Kumar' }]);
    state.failEmitAt = 2; // the second certificate's emit throws
    await expect(handleIssueBatch({ tenantId, batchId }, ctxOf(services))).rejects.toThrow();
    expect(await issuedNames(batchId)).toEqual([]); // the whole chunk rolled back, the first certificate included
    state.failEmitAt = Infinity;
    state.emitted.length = 0;
    await runJob(services, batchId);
    expect(await issuedNames(batchId)).toEqual(['Asha Rao', 'Meena Iyer', 'Ravi Kumar']);
    expect(state.emitted).toHaveLength(3);
  });

  it('a withheld recipient (already holds a VALID certificate) emits nothing', async () => {
    const { state, services } = makeFakes();
    const ev = await newEvent();
    const first = await seedBatch([{ name: 'Kavya Nair', email: 'kavya@example.test' }], ev);
    await runJob(services, first);
    const second = await seedBatch([{ name: 'Kavya Nair', email: 'kavya@example.test' }], ev);
    state.emitted.length = 0;
    await runJob(services, second);
    expect([await issuedNames(second), state.emitted, (await counts(second)).withheld]).toEqual([[], [], 1]);
  });

  it('a batch where nobody is eligible finishes ISSUED with nothing signed or emitted', async () => {
    const { state, services } = makeFakes();
    const batchId = await seedBatch([{ name: 'Asha Rao', eligible: false }, { name: 'Ravi Kumar', eligible: false }]);
    await runJob(services, batchId);
    expect([(await owner.query('SELECT status FROM batches WHERE id = $1', [batchId])).rows[0].status, state.signed, state.emitted]).toEqual(['ISSUED', [], []]);
    expect(await counts(batchId)).toEqual({ total: 2, issued: 0, withheld: 0, ineligible: 2 });
  });

  it('a FAILED batch: notIssued leaves out the ineligible recipients', async () => {
    const { state, services } = makeFakes();
    state.failSign = true;
    const batchId = await seedBatch([{ name: 'Asha Rao' }, { name: 'Ravi Kumar', eligible: false }, { name: 'Meena Iyer', eligible: false, overridden: true }]);
    await runJob(services, batchId, 3);
    const audit = await owner.query("SELECT detail FROM audit_log WHERE action = 'batch.failed' AND subject_id = $1", [batchId]);
    expect(audit.rows).toEqual([{ detail: { reason: 'Error', attempts: 3, issued: 0, withheld: 0, ineligible: 1, notIssued: 2 } }]);
  });
});
