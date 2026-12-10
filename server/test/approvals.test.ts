// P1: run approvals (submit, approve, return, reject), the issue gate, and the revoke webhook.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LONG_NAME, addMember, auditCount, count, createOrg, seedRun, setPolicy, signUp, type User } from './team-helpers.js';
import { createApp } from '../src/app.js';
import type { Services, WebhookEmitter, WebhookEvent } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { QUEUES, createBoss } from '../src/jobs.js';
import { authModule, createAuthGuard } from '../src/modules/auth/index.js';
import { issuanceModule } from '../src/modules/issuance/index.js';
import { teamModule } from '../src/modules/team/index.js';
import { urls } from './db-urls.js';

let owner: pg.Client;
let appPool: Pool;
let boss: PgBoss;
let app: ReturnType<typeof createApp>;
const emitted: Array<{ tenantId: string; event: WebhookEvent; inTx: boolean }> = [];
let emitFails = false;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-p1-approvals', 20);
  boss = createBoss(urls.app, { worker: false });
  await boss.start();
  const webhooks: WebhookEmitter = {
    async emit(tx, tenantId, event) {
      if (emitFails) throw new Error('emit failed');
      // Inside the revoke transaction, the certificate already reads REVOKED.
      const r = await tx.client.query<{ status: string }>('SELECT status FROM certificates WHERE id = $1', [event.certificateId]);
      emitted.push({ tenantId, event, inTx: r.rows[0]?.status === 'REVOKED' });
    },
  };
  const services = {
    status: { allocate: async () => { throw new Error('unused'); }, setRevoked: async () => {}, schedulePublish: async () => {} },
    webhooks,
    staticPublish: { scheduleCertificate: async () => {}, scheduleStatusList: async () => {} },
  } as unknown as Services;
  app = createApp({ role: 'web', pool: appPool, modules: [authModule, teamModule, issuanceModule], services, boss, authGuard: createAuthGuard({ role: 'web', pool: appPool }) });
});

afterAll(async () => {
  await boss?.stop({ graceful: false });
  await owner?.end();
  await appPool?.end();
});

type Team = { org: string; ownerU: User; issuer: User; approver: User; approver2: User };
/** Owner, issuer and two approvers; the policy is set directly. */
async function team(policy: number): Promise<Team> {
  const ownerU = await signUp(app, owner, 'प्रिया शर्मा');
  const org = await createOrg(ownerU);
  const issuer = await signUp(app, owner, 'கார்த்திகேயன் சுப்பிரமணியம்');
  const approver = await signUp(app, owner, LONG_NAME);
  const approver2 = await signUp(app, owner, 'Approver Two');
  await addMember(owner, org, issuer.userId, 'issuer');
  await addMember(owner, org, approver.userId, 'approver');
  await addMember(owner, org, approver2.userId, 'approver');
  await setPolicy(owner, org, policy);
  return { org, ownerU, issuer, approver, approver2 };
}

const status = async (id: string) => (await owner.query<{ status: string }>('SELECT status FROM batches WHERE id = $1', [id])).rows[0]!.status;
const submit = (u: User, id: string) => u.agent.post(`/api/batches/${id}/submit`).send({});
const approve = (u: User, id: string) => u.agent.post(`/api/batches/${id}/approve`).send({});
const ret = (u: User, id: string, reason = 'Wrong event dates on the sheet') => u.agent.post(`/api/batches/${id}/return`).send({ reason });
const reject = (u: User, id: string, reason = 'Not our event') => u.agent.post(`/api/batches/${id}/reject`).send({ reason });
const issue = (u: User, id: string) => u.agent.post(`/api/batches/${id}/issue`).send({});

describe('submit', () => {
  it('READY → PENDING_APPROVAL, copying the policy, starting round 1, audited', async () => {
    const t = await team(2);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    const res = await submit(t.issuer, run);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: run, status: 'PENDING_APPROVAL', approvalsRequired: 2, approvals: 0, round: 1 });
    const b = (await owner.query('SELECT approvals_required, submitted_by, submitted_at, approval_round FROM batches WHERE id = $1', [run])).rows[0];
    expect(b).toMatchObject({ approvals_required: 2, submitted_by: t.issuer.userId, approval_round: 1 });
    expect(b.submitted_at).not.toBeNull();
    const a = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'batch.submitted' AND subject_id = $1", [run]);
    expect(a.rows).toEqual([{ actor: t.issuer.userId, detail: { approvalsRequired: 2, round: 1, previousStatus: 'READY' } }]);
  });

  it('answers 409 APPROVALS_OFF when the policy is 0, and 409 NOT_SUBMITTABLE outside READY and RETURNED', async () => {
    const t = await team(0);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    const off = await submit(t.issuer, run);
    expect(off.status).toBe(409);
    expect(off.body).toEqual({ error: 'APPROVALS_OFF' });
    expect(await status(run)).toBe('READY');
    await setPolicy(owner, t.org, 1);
    for (const s of ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'ISSUING', 'ISSUED', 'FAILED']) {
      const other = await seedRun(owner, t.org, t.issuer.userId, s);
      const res = await submit(t.issuer, other);
      expect(res.status, s).toBe(409);
      expect(res.body).toEqual({ error: 'NOT_SUBMITTABLE', detail: { status: s } });
    }
  });

  it('a later policy change does not change what a submitted run needs', async () => {
    const t = await team(2);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    await setPolicy(owner, t.org, 1);
    expect((await approve(t.approver, run)).body.status).toBe('PENDING_APPROVAL');
    expect((await approve(t.approver2, run)).body.status).toBe('APPROVED');
  });

  it('approvers cannot submit (403 FORBIDDEN); 404 for another organisation’s run', async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    expect((await submit(t.approver, run)).status).toBe(403);
    const other = await team(1);
    expect((await submit(other.issuer, run)).status).toBe(404);
    expect(await status(run)).toBe('READY');
  });
});

describe('votes', () => {
  it('the run’s creator can’t approve, return or reject it, even as an owner (403 OWN_RUN), and no vote is stored', async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.ownerU.userId);
    await submit(t.ownerU, run);
    for (const res of [await approve(t.ownerU, run), await ret(t.ownerU, run), await reject(t.ownerU, run)]) {
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'OWN_RUN' });
    }
    expect(await count(owner, 'SELECT count(*)::int AS n FROM batch_approvals WHERE batch_id = $1', [run])).toBe(0);
    expect(await status(run)).toBe('PENDING_APPROVAL');
  });

  it('one vote per person: the same approver twice is 409 ALREADY_VOTED; two distinct approvers reach APPROVED', async () => {
    const t = await team(2);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    expect((await approve(t.approver, run)).body).toEqual({ id: run, status: 'PENDING_APPROVAL', approvalsRequired: 2, approvals: 1, round: 1 });
    const twice = await approve(t.approver, run);
    expect(twice.status).toBe(409);
    expect(twice.body).toEqual({ error: 'ALREADY_VOTED' });
    // Having approved, the same person can't then return it either.
    expect((await ret(t.approver, run)).status).toBe(409);
    expect(await status(run)).toBe('PENDING_APPROVAL');
    expect((await approve(t.ownerU, run)).body).toEqual({ id: run, status: 'APPROVED', approvalsRequired: 2, approvals: 2, round: 1 });
    expect(await auditCount(owner, 'batch.vote', run)).toBe(2);
    expect(await auditCount(owner, 'batch.approved', run)).toBe(1);
  });

  it('an approved, returned or rejected run takes no more votes (409 NOT_PENDING)', async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    await approve(t.approver, run);
    const late = await approve(t.approver2, run);
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ error: 'NOT_PENDING', detail: { status: 'APPROVED' } });
    expect((await reject(t.approver2, run)).status).toBe(409);
    const ready = await seedRun(owner, t.org, t.issuer.userId);
    expect((await approve(t.approver, ready)).body).toEqual({ error: 'NOT_PENDING', detail: { status: 'READY' } });
  });

  it('issuers cannot vote (403 FORBIDDEN)', async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.ownerU.userId);
    await submit(t.ownerU, run);
    for (const res of [await approve(t.issuer, run), await ret(t.issuer, run), await reject(t.issuer, run)]) {
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('FORBIDDEN');
    }
  });

  it('return needs a reason of 3-500 characters, closes the stage at once, and a resubmit starts a new round', async () => {
    const t = await team(2);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    await approve(t.approver, run);
    for (const reason of ['', '  ab  ', 'x'.repeat(501)]) expect((await ret(t.approver2, run, reason)).status).toBe(400);
    expect((await t.approver2.agent.post(`/api/batches/${run}/return`).send({})).status).toBe(400);
    const returned = await ret(t.approver2, run, '  तारीख़ ग़लत है  ');
    expect(returned.status).toBe(200);
    expect(returned.body.status).toBe('RETURNED');
    expect(await auditCount(owner, 'batch.returned', run)).toBe(1);
    expect((await approve(t.ownerU, run)).body).toEqual({ error: 'NOT_PENDING', detail: { status: 'RETURNED' } });
    // Round 2: earlier votes don't count, and the same approvers vote again.
    expect((await submit(t.issuer, run)).body).toEqual({ id: run, status: 'PENDING_APPROVAL', approvalsRequired: 2, approvals: 0, round: 2 });
    expect((await approve(t.approver, run)).body.approvals).toBe(1);
    expect((await approve(t.approver2, run)).body.status).toBe('APPROVED');
    const votes = (await t.issuer.agent.get(`/api/batches/${run}/approvals`)).body;
    expect(votes).toEqual({
      status: 'APPROVED',
      approvalsRequired: 2,
      round: 2,
      submittedAt: expect.any(String),
      submittedBy: t.issuer.userId,
      votes: [
        { round: 1, userId: t.approver.userId, name: LONG_NAME, decision: 'APPROVED', reason: null, at: expect.any(String) },
        { round: 1, userId: t.approver2.userId, name: 'Approver Two', decision: 'RETURNED', reason: 'तारीख़ ग़लत है', at: expect.any(String) },
        { round: 2, userId: t.approver.userId, name: LONG_NAME, decision: 'APPROVED', reason: null, at: expect.any(String) },
        { round: 2, userId: t.approver2.userId, name: 'Approver Two', decision: 'APPROVED', reason: null, at: expect.any(String) },
      ],
    });
  });

  it('reject is final: a REJECTED run can be neither submitted nor issued', async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    expect((await reject(t.approver, run)).body.status).toBe('REJECTED');
    expect(await auditCount(owner, 'batch.rejected', run)).toBe(1);
    expect((await submit(t.issuer, run)).body).toEqual({ error: 'NOT_SUBMITTABLE', detail: { status: 'REJECTED' } });
    expect((await issue(t.issuer, run)).body).toEqual({ error: 'NOT_READY', detail: { status: 'REJECTED' } });
    expect(await status(run)).toBe('REJECTED');
  });

  it('GET /api/batches/:id/approvals is open to every member; 404 for another organisation’s run; the reason is not in the audit log', async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    await ret(t.approver, run, 'Secret-ish reason text');
    for (const u of [t.ownerU, t.issuer, t.approver]) expect((await u.agent.get(`/api/batches/${run}/approvals`)).status).toBe(200);
    const other = await team(1);
    expect((await other.ownerU.agent.get(`/api/batches/${run}/approvals`)).status).toBe(404);
    expect(await count(owner, "SELECT count(*)::int AS n FROM audit_log WHERE subject_id = $1 AND detail::text LIKE '%Secret-ish%'", [run])).toBe(0);
  });
});

describe('batch_approvals in the database', () => {
  it("the app role sees no votes without a tenant or from another tenant, and can neither change nor delete a vote", async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    await ret(t.approver, run);
    expect((await appPool.query('SELECT * FROM batch_approvals')).rowCount).toBe(0);
    const other = await team(1);
    expect((await withTenant(appPool, other.org, (tx) => tx.client.query('SELECT * FROM batch_approvals WHERE batch_id = $1', [run]))).rowCount).toBe(0);
    expect((await withTenant(appPool, t.org, (tx) => tx.client.query('SELECT * FROM batch_approvals WHERE batch_id = $1', [run]))).rowCount).toBe(1);
    await expect(withTenant(appPool, t.org, (tx) => tx.client.query("UPDATE batch_approvals SET decision = 'APPROVED', reason = NULL WHERE batch_id = $1", [run]))).rejects.toMatchObject({ code: '42501' });
    await expect(withTenant(appPool, t.org, (tx) => tx.client.query('DELETE FROM batch_approvals WHERE batch_id = $1', [run]))).rejects.toMatchObject({ code: '42501' });
  });
});

describe('concurrent approvals', () => {
  it('policy 2: two approvers at the same instant both count and the run advances once (20 runs)', async () => {
    const t = await team(2);
    for (let i = 0; i < 20; i++) {
      const run = await seedRun(owner, t.org, t.issuer.userId);
      await submit(t.issuer, run);
      const [a, b] = await Promise.all([approve(t.approver, run), approve(t.approver2, run)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(await status(run)).toBe('APPROVED');
      expect(await auditCount(owner, 'batch.approved', run)).toBe(1);
      expect(await count(owner, 'SELECT count(*)::int AS n FROM batch_approvals WHERE batch_id = $1', [run])).toBe(2);
    }
  });

  it('policy 1: two approvers at the same instant: one 200, one 409, one APPROVED audit row (20 runs)', async () => {
    const t = await team(1);
    for (let i = 0; i < 20; i++) {
      const run = await seedRun(owner, t.org, t.issuer.userId);
      await submit(t.issuer, run);
      const [a, b] = await Promise.all([approve(t.approver, run), approve(t.approver2, run)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(await auditCount(owner, 'batch.approved', run)).toBe(1);
      expect(await count(owner, 'SELECT count(*)::int AS n FROM batch_approvals WHERE batch_id = $1', [run])).toBe(1);
    }
  });
});

describe('issue gate', () => {
  const jobs = (run: string) => count(owner, "SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 AND data->>'batchId' = $2", [QUEUES.issueBatch, run]);

  it('with approvals on, a READY run that was never submitted is refused (409 APPROVAL_REQUIRED) and nothing is queued', async () => {
    const t = await team(2);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    const res = await issue(t.issuer, run);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'APPROVAL_REQUIRED', detail: { approvalsRequired: 2 } });
    expect(await status(run)).toBe('READY');
    expect(await jobs(run)).toBe(0);
  });

  it('PENDING_APPROVAL and RETURNED runs are refused (409 NOT_READY)', async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    expect((await issue(t.issuer, run)).body).toEqual({ error: 'NOT_READY', detail: { status: 'PENDING_APPROVAL' } });
    await ret(t.approver, run);
    expect((await issue(t.issuer, run)).body).toEqual({ error: 'NOT_READY', detail: { status: 'RETURNED' } });
    expect(await jobs(run)).toBe(0);
  });

  it('an APPROVED run issues (202), and so does its FAILED re-run', async () => {
    const t = await team(1);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    await submit(t.issuer, run);
    await approve(t.approver, run);
    const res = await issue(t.issuer, run);
    expect(res.status).toBe(202);
    expect(await status(run)).toBe('ISSUING');
    expect(await jobs(run)).toBe(1);
    const a = await owner.query("SELECT detail FROM audit_log WHERE action = 'batch.issue_requested' AND subject_id = $1", [run]);
    expect(a.rows).toEqual([{ detail: { previousStatus: 'APPROVED' } }]);
    await owner.query("UPDATE batches SET status = 'FAILED' WHERE id = $1", [run]);
    expect((await issue(t.issuer, run)).status).toBe(202);
  });

  it('with the policy at 0, READY issues as before', async () => {
    const t = await team(0);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    expect((await issue(t.issuer, run)).status).toBe(202);
  });

  it('approvers cannot issue (403 FORBIDDEN)', async () => {
    const t = await team(0);
    const run = await seedRun(owner, t.org, t.issuer.userId);
    expect((await issue(t.approver, run)).status).toBe(403);
    expect(await status(run)).toBe('READY');
  });
});

describe('revoke webhook', () => {
  async function seedCertificate(tenantId: string, createdBy: string): Promise<{ id: string; publicId: string }> {
    const run = await seedRun(owner, tenantId, createdBy, 'ISSUED');
    const sl = await owner.query<{ id: string }>("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16384), 'hex')) RETURNING id", [tenantId]);
    const publicId = randomBytes(16).toString('base64url');
    const c = await owner.query<{ id: string }>(
      `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status_list_id, status_index, credential_jwt, kid)
       SELECT r.tenant_id, r.batch_id, r.id, b.event_id, b.role, r.identity_key, $2, $3, 0, 'jwt', 'kid' FROM recipients r JOIN batches b ON b.id = r.batch_id WHERE r.batch_id = $1
       RETURNING id`,
      [run, publicId, sl.rows[0]!.id],
    );
    await owner.query("INSERT INTO public_credentials (public_id, status, credential_jwt, tenant_id, certificate_id) VALUES ($1, 'VALID', 'jwt', $2, $3)", [publicId, tenantId, c.rows[0]!.id]);
    return { id: c.rows[0]!.id, publicId };
  }

  it('revoke emits certificate.revoked (certificateId, publicId, occurredAt) inside the revoke transaction', async () => {
    const t = await team(0);
    const cert = await seedCertificate(t.org, t.issuer.userId);
    emitted.length = 0;
    const res = await t.issuer.agent.post(`/api/certificates/${cert.id}/revoke`).send({ reason: 'Issued by mistake' });
    expect(res.status).toBe(200);
    const revokedAt = (await owner.query<{ revoked_at: Date }>('SELECT revoked_at FROM certificates WHERE id = $1', [cert.id])).rows[0]!.revoked_at;
    expect(emitted).toEqual([
      { tenantId: t.org, inTx: true, event: { type: 'certificate.revoked', certificateId: cert.id, publicId: cert.publicId, occurredAt: revokedAt.toISOString() } },
    ]);
  });

  it('a failing emit rolls the revoke back: the certificate stays VALID', async () => {
    const t = await team(0);
    const cert = await seedCertificate(t.org, t.issuer.userId);
    emitFails = true;
    try {
      expect((await t.issuer.agent.post(`/api/certificates/${cert.id}/revoke`).send({ reason: 'Issued by mistake' })).status).toBe(500);
    } finally {
      emitFails = false;
    }
    expect((await owner.query('SELECT status FROM certificates WHERE id = $1', [cert.id])).rows[0].status).toBe('VALID');
    expect(await auditCount(owner, 'certificate.revoked', cert.id)).toBe(0);
  });

  it('approvers cannot revoke (403 FORBIDDEN) and nothing is emitted', async () => {
    const t = await team(0);
    const cert = await seedCertificate(t.org, t.issuer.userId);
    emitted.length = 0;
    expect((await t.approver.agent.post(`/api/certificates/${cert.id}/revoke`).send({ reason: 'Issued by mistake' })).status).toBe(403);
    expect(emitted).toEqual([]);
  });
});
