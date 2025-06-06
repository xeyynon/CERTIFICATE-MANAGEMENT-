// P1: members, the last-owner rule, invitations (route, e-mail worker, accept) and the approval policy.
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE, LONG_NAME, UUID_RE, addMember, auditCount, count, createOrg, email, signUp, type User } from './team-helpers.js';
import { createApp } from '../src/app.js';
import type { ModuleContext, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { QUEUES, createBoss } from '../src/jobs.js';
import { authModule, createAuthGuard } from '../src/modules/auth/index.js';
import { loadDeliveryConfig } from '../src/modules/delivery/config.js';
import { teamModule } from '../src/modules/team/index.js';
import { buildInviteEmail, sendInviteEmail, type InviteDeps } from '../src/modules/team/invite-email.js';
import { hashHolderToken } from '../src/tokens.js';
import { urls } from './db-urls.js';

let owner: pg.Client;
let appPool: Pool;
let verifyPool: Pool;
let boss: PgBoss;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-p1-team');
  verifyPool = createPool(urls.verify, 'cm-test-p1-team-verify');
  boss = createBoss(urls.app, { worker: false });
  await boss.start();
  app = createApp({ role: 'web', pool: appPool, modules: [authModule, teamModule], services: {} as Services, boss, authGuard: createAuthGuard({ role: 'web', pool: appPool }) });
});

afterAll(async () => {
  await boss?.stop({ graceful: false });
  await owner?.end();
  await appPool?.end();
  await verifyPool?.end();
});

const role = async (tenantId: string, userId: string) =>
  (await owner.query<{ role: string }>('SELECT role FROM memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])).rows[0]?.role ?? null;

/** An organisation with an owner, an issuer and an approver. */
async function team(): Promise<{ org: string; ownerU: User; issuer: User; approver: User }> {
  const ownerU = await signUp(app, owner, 'प्रिया शर्मा');
  const org = await createOrg(ownerU);
  const issuer = await signUp(app, owner, 'கார்த்திகேயன் சுப்பிரமணியம்');
  const approver = await signUp(app, owner, LONG_NAME);
  await addMember(owner, org, issuer.userId, 'issuer');
  await addMember(owner, org, approver.userId, 'approver');
  return { org, ownerU, issuer, approver };
}

describe('members', () => {
  it('GET /api/members lists userId, name, email, role and joinedAt, oldest first', async () => {
    const { ownerU, issuer, approver } = await team();
    const res = await ownerU.agent.get('/api/members');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { userId: ownerU.userId, name: 'प्रिया शर्मा', email: ownerU.email, role: 'owner', joinedAt: expect.any(String) },
      { userId: issuer.userId, name: 'கார்த்திகேயன் சுப்பிரமணியம்', email: issuer.email, role: 'issuer', joinedAt: expect.any(String) },
      { userId: approver.userId, name: LONG_NAME, email: approver.email, role: 'approver', joinedAt: expect.any(String) },
    ]);
  });

  it('/api/me carries the member role of the active organisation', async () => {
    const { issuer, approver, ownerU } = await team();
    expect((await ownerU.agent.get('/api/me')).body.organisation.memberRole).toBe('owner');
    expect((await issuer.agent.get('/api/me')).body.organisation.memberRole).toBe('issuer');
    expect((await approver.agent.get('/api/me')).body.organisation.memberRole).toBe('approver');
  });

  it('PATCH /api/members/:userId changes the role and audits from/to; the same role again writes no audit', async () => {
    const { org, ownerU, issuer } = await team();
    const res = await ownerU.agent.patch(`/api/members/${issuer.userId}`).send({ role: 'approver' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: issuer.userId, name: issuer.name, email: issuer.email, role: 'approver', joinedAt: expect.any(String) });
    expect(await role(org, issuer.userId)).toBe('approver');
    const a = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'member.role_changed' AND subject_id = $1", [issuer.userId]);
    expect(a.rows).toEqual([{ actor: ownerU.userId, detail: { from: 'issuer', to: 'approver' } }]);
    expect((await ownerU.agent.patch(`/api/members/${issuer.userId}`).send({ role: 'approver' })).status).toBe(200);
    expect(await auditCount(owner, 'member.role_changed', issuer.userId)).toBe(1);
    // The new role applies on the next request.
    expect((await issuer.agent.get('/api/me')).body.organisation.memberRole).toBe('approver');
  });

  it('the last owner can be neither demoted nor removed (409 LAST_OWNER), and nothing changes', async () => {
    const { org, ownerU } = await team();
    const demote = await ownerU.agent.patch(`/api/members/${ownerU.userId}`).send({ role: 'issuer' });
    expect(demote.status).toBe(409);
    expect(demote.body).toEqual({ error: 'LAST_OWNER' });
    const remove = await ownerU.agent.delete(`/api/members/${ownerU.userId}`);
    expect(remove.status).toBe(409);
    expect(remove.body).toEqual({ error: 'LAST_OWNER' });
    expect(await role(org, ownerU.userId)).toBe('owner');
    expect(await count(owner, "SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action LIKE 'member.%'", [org])).toBe(0);
  });

  it('with a second owner, one owner may step down', async () => {
    const { org, ownerU, issuer } = await team();
    expect((await ownerU.agent.patch(`/api/members/${issuer.userId}`).send({ role: 'owner' })).status).toBe(200);
    expect((await ownerU.agent.patch(`/api/members/${ownerU.userId}`).send({ role: 'approver' })).status).toBe(200);
    expect(await role(org, ownerU.userId)).toBe('approver');
  });

  // Each owner steps down at the same instant: both pass the guard (each is still an owner), so only the
  // lock in the route keeps one of them. (Demoting each other can also be stopped by the guard: 403.)
  it('two owners stepping down at the same instant leave exactly one owner (10 runs)', async () => {
    for (let i = 0; i < 10; i++) {
      const { org, ownerU, issuer } = await team();
      await owner.query("UPDATE memberships SET role = 'owner' WHERE tenant_id = $1 AND user_id = $2", [org, issuer.userId]);
      const [a, b] = await Promise.all([
        ownerU.agent.patch(`/api/members/${ownerU.userId}`).send({ role: 'issuer' }),
        issuer.agent.delete(`/api/members/${issuer.userId}`),
      ]);
      expect([a.status, b.status].filter((s) => s === 409)).toHaveLength(1);
      expect([a.status, b.status].filter((s) => s === 200 || s === 204)).toHaveLength(1);
      expect(await count(owner, "SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND role = 'owner'", [org])).toBe(1);
    }
  });

  it('DELETE /api/members/:userId removes the member (204), audits, and the removed user no longer reaches the organisation', async () => {
    const { org, ownerU, issuer } = await team();
    const res = await ownerU.agent.delete(`/api/members/${issuer.userId}`);
    expect(res.status).toBe(204);
    expect(await role(org, issuer.userId)).toBeNull();
    const a = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'member.removed' AND subject_id = $1", [issuer.userId]);
    expect(a.rows).toEqual([{ actor: ownerU.userId, detail: { role: 'issuer' } }]);
    const me = await issuer.agent.get('/api/me');
    expect(me.body.organisation).toBeNull();
    expect((await issuer.agent.post('/api/invites').send({ email: email('x'), role: 'issuer' })).body).toEqual({ error: 'NO_ORGANISATION' });
  });

  it('answers 404 for a user who is not a member (including one in another organisation) and 400 for bad input', async () => {
    const a = await team();
    const b = await team();
    expect((await a.ownerU.agent.patch(`/api/members/${b.issuer.userId}`).send({ role: 'approver' })).status).toBe(404);
    expect((await a.ownerU.agent.delete(`/api/members/${b.issuer.userId}`)).status).toBe(404);
    expect(await role(b.org, b.issuer.userId)).toBe('issuer');
    for (const body of [{}, { role: 'admin' }, { role: 'Owner' }, { role: null }]) {
      expect((await a.ownerU.agent.patch(`/api/members/${a.issuer.userId}`).send(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await a.ownerU.agent.patch('/api/members/bad%20id').send({ role: 'issuer' })).status).toBe(400);
  });

  it('issuers and approvers get 403 FORBIDDEN on members, invites and the policy', async () => {
    const { issuer, approver, ownerU } = await team();
    for (const u of [issuer, approver]) {
      expect((await u.agent.get('/api/members')).status).toBe(403);
      expect((await u.agent.patch(`/api/members/${ownerU.userId}`).send({ role: 'issuer' })).status).toBe(403);
      expect((await u.agent.post('/api/invites').send({ email: email('i'), role: 'issuer' })).status).toBe(403);
      expect((await u.agent.get('/api/invites')).status).toBe(403);
      expect((await u.agent.patch('/api/organisation/policy').send({ approvalsRequired: 0 })).status).toBe(403);
    }
  });
});

describe('invitations', () => {
  it('POST /api/invites → 201 with a 7-day expiry, queues one team.send-invite job, audits without the address', async () => {
    const { org, ownerU } = await team();
    const to = email('Invitee');
    const before = Date.now();
    const res = await ownerU.agent.post('/api/invites').send({ email: `  ${to.toUpperCase()} `, role: 'approver' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: expect.stringMatching(UUID_RE), email: to.toLowerCase(), role: 'approver', expiresAt: expect.any(String) });
    const days = (Date.parse(res.body.expiresAt) - before) / 86_400_000;
    expect(days).toBeGreaterThan(7 - 0.01);
    expect(days).toBeLessThan(7 + 0.01);
    const jobs = await owner.query("SELECT data FROM pgboss.job WHERE name = $1 AND data->>'inviteId' = $2", [QUEUES.sendInvite, res.body.id]);
    expect(jobs.rows).toEqual([{ data: { tenantId: org, inviteId: res.body.id } }]);
    const a = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'invite.created' AND subject_id = $1", [res.body.id]);
    expect(a.rows).toEqual([{ actor: ownerU.userId, detail: { role: 'approver' } }]);
    // No token exists until the e-mail is sent.
    expect((await owner.query('SELECT token_hash FROM invites WHERE id = $1', [res.body.id])).rows[0].token_hash).toBeNull();
  });

  it('refuses bad input (400), an existing member (409 ALREADY_MEMBER) and a second open invitation (409 INVITE_EXISTS)', async () => {
    const { ownerU, issuer } = await team();
    for (const body of [{}, { email: 'not-an-email', role: 'issuer' }, { email: email('r'), role: 'admin' }, { email: `${'a'.repeat(250)}@example.com`, role: 'issuer' }]) {
      expect((await ownerU.agent.post('/api/invites').send(body)).status, JSON.stringify(body)).toBe(400);
    }
    const member = await ownerU.agent.post('/api/invites').send({ email: issuer.email.toUpperCase(), role: 'approver' });
    expect(member.status).toBe(409);
    expect(member.body).toEqual({ error: 'ALREADY_MEMBER' });
    const to = email('twice');
    expect((await ownerU.agent.post('/api/invites').send({ email: to, role: 'issuer' })).status).toBe(201);
    const again = await ownerU.agent.post('/api/invites').send({ email: to, role: 'approver' });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: 'INVITE_EXISTS' });
  });

  it('an expired invitation is closed when the same address is invited again', async () => {
    const { ownerU } = await team();
    const to = email('expired');
    const first = (await ownerU.agent.post('/api/invites').send({ email: to, role: 'issuer' })).body.id as string;
    await owner.query("UPDATE invites SET expires_at = now() - interval '1 minute', created_at = now() - interval '8 days' WHERE id = $1", [first]);
    const second = await ownerU.agent.post('/api/invites').send({ email: to, role: 'issuer' });
    expect(second.status).toBe(201);
    expect((await owner.query('SELECT revoked_at FROM invites WHERE id = $1', [first])).rows[0].revoked_at).not.toBeNull();
  });

  it('GET /api/invites lists open invitations; DELETE cancels (204, audited) and a second DELETE is 404', async () => {
    const { ownerU } = await team();
    const to = email('listed');
    const id = (await ownerU.agent.post('/api/invites').send({ email: to, role: 'issuer' })).body.id as string;
    const list = await ownerU.agent.get('/api/invites');
    expect(list.body).toEqual([{ id, email: to, role: 'issuer', createdAt: expect.any(String), expiresAt: expect.any(String), sentAt: null }]);
    expect((await ownerU.agent.delete(`/api/invites/${id}`)).status).toBe(204);
    expect(await auditCount(owner, 'invite.revoked', id)).toBe(1);
    expect((await ownerU.agent.get('/api/invites')).body).toEqual([]);
    expect((await ownerU.agent.delete(`/api/invites/${id}`)).status).toBe(404);
    expect((await ownerU.agent.delete('/api/invites/not-a-uuid')).status).toBe(400);
  });

  it("an owner can't see or cancel another organisation's invitations", async () => {
    const a = await team();
    const b = await team();
    const id = (await b.ownerU.agent.post('/api/invites').send({ email: email('b'), role: 'issuer' })).body.id as string;
    expect((await a.ownerU.agent.get('/api/invites')).body).toEqual([]);
    expect((await a.ownerU.agent.delete(`/api/invites/${id}`)).status).toBe(404);
    expect((await owner.query('SELECT revoked_at FROM invites WHERE id = $1', [id])).rows[0].revoked_at).toBeNull();
  });
});

// ---------- the e-mail worker ----------

type Sent = { from: unknown; to: unknown; subject: string; text: string; html: string };
function fakeDeps(fail = false): InviteDeps & { sent: Sent[] } {
  const sent: Sent[] = [];
  const config = loadDeliveryConfig({ SMTP_URL: 'smtp://127.0.0.1:1025', MAIL_FROM: 'Certificates <certificates@example.org>', PUBLIC_BASE_URL: `${BASE}/` });
  return {
    sent,
    config,
    transport: {
      async sendMail(m) {
        if (fail) throw Object.assign(new Error(`550 mailbox ${String(m.to)} unavailable`), { responseCode: 550 });
        sent.push(m as Sent);
      },
    },
  };
}
const workerCtx = (): ModuleContext => ({ role: 'worker', pool: appPool, services: {} as Services });
const tokenFrom = (text: string) => /\/join#t=([A-Za-z0-9_-]{43})/.exec(text)![1]!;

async function invite(u: User, to: string, r = 'issuer'): Promise<string> {
  const res = await u.agent.post('/api/invites').send({ email: to, role: r });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe('invitation e-mail (team.send-invite)', () => {
  it('sends one message with the /join#t= link; only the token hash is stored; a second run sends nothing', async () => {
    const { org, ownerU } = await team();
    const to = email('mail');
    const id = await invite(ownerU, to, 'approver');
    const deps = fakeDeps();
    await sendInviteEmail(deps, { tenantId: org, inviteId: id }, workerCtx());
    expect(deps.sent).toHaveLength(1);
    const m = deps.sent[0]!;
    expect(m.to).toBe(to);
    expect(m.from).toBe('Certificates <certificates@example.org>');
    expect(m.text).toContain(`${BASE}/join#t=`);
    expect(m.text).toContain('प्रिया शर्मा invited you to join');
    expect(m.text).toContain('as an approver');
    const token = tokenFrom(m.text);
    const row = (await owner.query('SELECT token_hash, sent_at FROM invites WHERE id = $1', [id])).rows[0];
    expect(row.token_hash).toBe(hashHolderToken(token));
    expect(row.sent_at).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain(token);
    await sendInviteEmail(deps, { tenantId: org, inviteId: id }, workerCtx());
    expect(deps.sent).toHaveLength(1);
  });

  it('escapes the organisation name in the HTML and keeps the subject on one line', () => {
    const mail = buildInviteEmail({
      baseUrl: BASE,
      token: 'A'.repeat(43),
      organisationName: 'Robotics <script>alert(1)</script> & "Co"\r\nBcc: victim@example.com',
      inviterName: LONG_NAME,
      role: 'issuer',
      email: 'new@example.com',
      expiresAt: new Date('2026-12-17T10:00:00Z'),
    });
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('Robotics &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Co&quot; Bcc: victim@example.com');
    expect(mail.subject).toBe('Invitation to join Robotics <script>alert(1)</script> & "Co" Bcc: victim@example.com');
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.link).toBe(`${BASE}/join#t=${'A'.repeat(43)}`);
    expect(mail.text).toContain('until 17 December 2026');
    expect(mail.text).toContain(`${LONG_NAME} invited you`);
  });

  it('a cancelled or expired invitation is not sent', async () => {
    const { org, ownerU } = await team();
    const cancelled = await invite(ownerU, email('cancelled'));
    await ownerU.agent.delete(`/api/invites/${cancelled}`);
    const expired = await invite(ownerU, email('late'));
    await owner.query("UPDATE invites SET expires_at = now() - interval '1 second' WHERE id = $1", [expired]);
    const deps = fakeDeps();
    await sendInviteEmail(deps, { tenantId: org, inviteId: cancelled }, workerCtx());
    await sendInviteEmail(deps, { tenantId: org, inviteId: expired }, workerCtx());
    expect(deps.sent).toEqual([]);
  });

  it('a failed send stores no token and throws a message without the address, so pg-boss retries', async () => {
    const { org, ownerU } = await team();
    const to = email('bounce');
    const id = await invite(ownerU, to);
    const err = await sendInviteEmail(fakeDeps(true), { tenantId: org, inviteId: id }, workerCtx()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('INVITE_SEND_FAILED');
    const row = (await owner.query('SELECT token_hash, sent_at FROM invites WHERE id = $1', [id])).rows[0];
    expect(row).toEqual({ token_hash: null, sent_at: null });
    // The retry then sends.
    const deps = fakeDeps();
    await sendInviteEmail(deps, { tenantId: org, inviteId: id }, workerCtx());
    expect(deps.sent).toHaveLength(1);
  });

  it('the team module registers the worker on team.send-invite', () => {
    expect(teamModule.workers?.map((w) => w.queue)).toEqual([QUEUES.sendInvite]);
  });
});

describe('accepting an invitation', () => {
  /** Invites `to` into a fresh organisation and returns the token from the sent e-mail. */
  async function invited(to: string, r = 'issuer') {
    const t = await team();
    const id = await invite(t.ownerU, to, r);
    const deps = fakeDeps();
    await sendInviteEmail(deps, { tenantId: t.org, inviteId: id }, workerCtx());
    return { ...t, id, token: tokenFrom(deps.sent[0]!.text) };
  }

  it('the invited account joins with the invited role, the organisation becomes active, and member.joined is audited', async () => {
    const to = email('joiner');
    const { org, id, token } = await invited(to, 'approver');
    const joiner = await signUp(app, owner, 'Joiner Neha', to);
    const otherOrg = await createOrg(joiner, 'Joiner Own Club');
    const res = await joiner.agent.post('/api/invites/accept').send({ token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ organisationId: org });
    expect(await role(org, joiner.userId)).toBe('approver');
    const me = await joiner.agent.get('/api/me');
    expect(me.body.organisation.id).toBe(org);
    expect(me.body.organisation.memberRole).toBe('approver');
    expect(me.body.organisations.map((o: { id: string }) => o.id)).toEqual([otherOrg, org]);
    const a = await owner.query("SELECT actor, subject_type, detail FROM audit_log WHERE tenant_id = $1 AND action = 'member.joined'", [org]);
    expect(a.rows).toEqual([{ actor: joiner.userId, subject_type: 'user', detail: { inviteId: id, role: 'approver' } }]);
    expect((await owner.query('SELECT accepted_by FROM invites WHERE id = $1', [id])).rows[0].accepted_by).toBe(joiner.userId);
  });

  it('works once: a second accept (by anyone) is 404 INVITE_INVALID', async () => {
    const to = email('once');
    const { token } = await invited(to);
    const joiner = await signUp(app, owner, 'Once Only', to);
    expect((await joiner.agent.post('/api/invites/accept').send({ token })).status).toBe(200);
    await owner.query("DELETE FROM memberships WHERE user_id = $1", [joiner.userId]);
    const again = await joiner.agent.post('/api/invites/accept').send({ token });
    expect(again.status).toBe(404);
    expect(again.body).toEqual({ error: 'INVITE_INVALID' });
  });

  it('another account e-mail gets 403 EMAIL_MISMATCH, joins nothing, and the invitation stays usable', async () => {
    const to = email('right');
    const { org, token } = await invited(to);
    const stranger = await signUp(app, owner, 'Stranger', email('wrong'));
    const res = await stranger.agent.post('/api/invites/accept').send({ token });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'EMAIL_MISMATCH' });
    expect(await role(org, stranger.userId)).toBeNull();
    const right = await signUp(app, owner, 'Right Person', to.toUpperCase());
    expect((await right.agent.post('/api/invites/accept').send({ token })).status).toBe(200);
  });

  it('an expired, cancelled or unknown token is 404 INVITE_INVALID; a malformed one is 400', async () => {
    const to = email('stale');
    const { id, token, ownerU } = await invited(to);
    const joiner = await signUp(app, owner, 'Stale Joiner', to);
    await owner.query("UPDATE invites SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
    expect((await joiner.agent.post('/api/invites/accept').send({ token })).body).toEqual({ error: 'INVITE_INVALID' });
    await owner.query("UPDATE invites SET expires_at = now() + interval '1 day' WHERE id = $1", [id]);
    expect((await ownerU.agent.delete(`/api/invites/${id}`)).status).toBe(204);
    expect((await joiner.agent.post('/api/invites/accept').send({ token })).status).toBe(404);
    expect((await joiner.agent.post('/api/invites/accept').send({ token: 'B'.repeat(43) })).status).toBe(404);
    for (const body of [{}, { token: 'short' }, { token: `${'C'.repeat(42)}!` }]) {
      expect((await joiner.agent.post('/api/invites/accept').send(body)).status).toBe(400);
    }
  });

  it('a user who is already a member gets 409 ALREADY_MEMBER and the invitation is not used up', async () => {
    const to = email('member');
    const { org, id, token } = await invited(to);
    const joiner = await signUp(app, owner, 'Already In', to);
    await addMember(owner, org, joiner.userId, 'issuer');
    const res = await joiner.agent.post('/api/invites/accept').send({ token });
    expect(res.status).toBe(409);
    expect((await owner.query('SELECT accepted_at FROM invites WHERE id = $1', [id])).rows[0].accepted_at).toBeNull();
  });

  it("the app role sees no invitations without a tenant and none of another organisation's; the verify role none at all", async () => {
    const { org } = await invited(email('rls'));
    expect((await appPool.query('SELECT * FROM invites')).rowCount).toBe(0);
    const other = await team();
    const seen = await withTenant(appPool, other.org, (tx) => tx.client.query('SELECT * FROM invites WHERE tenant_id = $1', [org]));
    expect(seen.rowCount).toBe(0);
    await expect(verifyPool.query('SELECT * FROM invites')).rejects.toMatchObject({ code: '42501' });
  });
});

describe('approval policy', () => {
  it('PATCH /api/organisation/policy sets 0-3, audits from/to, and /api/me shows it', async () => {
    const { org, ownerU } = await team();
    const res = await ownerU.agent.patch('/api/organisation/policy').send({ approvalsRequired: 2 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ approvalsRequired: 2 });
    expect((await ownerU.agent.get('/api/me')).body.organisation.approvalsRequired).toBe(2);
    const a = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'organisation.policy_updated' AND subject_id = $1", [org]);
    expect(a.rows).toEqual([{ actor: ownerU.userId, detail: { from: 0, to: 2 } }]);
  });

  it('refuses 4, -1, 1.5, "1" and a missing value with 400, and keeps the policy', async () => {
    const { org, ownerU } = await team();
    for (const body of [{ approvalsRequired: 4 }, { approvalsRequired: -1 }, { approvalsRequired: 1.5 }, { approvalsRequired: '1' }, {}]) {
      expect((await ownerU.agent.patch('/api/organisation/policy').send(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await owner.query('SELECT approvals_required FROM tenants WHERE id = $1', [org])).rows[0].approvals_required).toBe(0);
  });

  it('the database refuses a policy outside 0-3 even past the route', async () => {
    const { org } = await team();
    await expect(owner.query('UPDATE tenants SET approvals_required = 4 WHERE id = $1', [org])).rejects.toMatchObject({ code: '23514' });
  });
});

it('unauthenticated requests to team routes get 401', async () => {
  expect((await request(app).get('/api/members')).status).toBe(401);
  expect((await request(app).post('/api/invites/accept').send({ token: 'A'.repeat(43) })).status).toBe(401);
});
