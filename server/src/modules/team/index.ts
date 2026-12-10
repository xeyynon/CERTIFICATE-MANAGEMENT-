// Phase 2 lane P1: members, invitations, the approval policy and run approvals (MD/sessions/phase2/CONTRACT.md).
// Who may call each route is decided centrally in auth/permissions.ts.
import express, { type Router } from 'express';
import { z } from 'zod';
import { HttpError, MEMBER_ROLES, authOf, tenantOf, type AppModule, type MemberRole, type ModuleContext } from '../../contracts.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { hashHolderToken } from '../../tokens.js';
import { orgActivator } from '../auth/index.js';
import { addApprovalRoutes } from './approvals.js';
import { inviteWorkerDeps, sendInviteEmail } from './invite-email.js';
import { audit, parse } from './shared.js';

export const INVITE_DAYS = 7;
const INVITE_JOB_OPTIONS = { retryLimit: 5, retryDelay: 30, retryBackoff: true } as const;

const Role = z.enum(MEMBER_ROLES);
// Better Auth user ids are random base62 text.
const UserId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const Id = z.uuid();
const RoleBody = z.object({ role: Role });
const InviteBody = z.object({ email: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.email().max(254)), role: Role });
const AcceptBody = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const PolicyBody = z.object({ approvalsRequired: z.number().int().min(0).max(3) });

type MemberRow = { userId: string; name: string; email: string; role: MemberRole; joinedAt: Date };
const MEMBER_SELECT = `SELECT m.user_id AS "userId", u.name, u.email, m.role, m.created_at AS "joinedAt"
  FROM memberships m JOIN "user" u ON u.id = m.user_id`;
const toMember = (m: MemberRow) => ({ ...m, joinedAt: m.joinedAt.toISOString() });

/**
 * Serialises member changes per organisation, so two owners demoting each other at once can't both pass the
 * last-owner check. NO KEY UPDATE: inserts that reference the tenant (FOR KEY SHARE) are not blocked.
 */
async function lockMembers(tx: Tx): Promise<void> {
  await tx.client.query('SELECT 1 FROM tenants WHERE id = app_current_tenant() FOR NO KEY UPDATE');
}

/** 404 for a user who is not a member; 409 LAST_OWNER when the change would leave no owner. */
async function memberForChange(tx: Tx, userId: string, newRole: MemberRole | null): Promise<MemberRole> {
  await lockMembers(tx);
  const r = await tx.client.query<{ role: MemberRole }>('SELECT role FROM memberships WHERE user_id = $1', [userId]);
  const current = r.rows[0]?.role;
  if (!current) throw new HttpError(404, 'NOT_FOUND');
  if (current === 'owner' && newRole !== 'owner') {
    const owners = (await tx.client.query<{ n: number }>("SELECT count(*)::int AS n FROM memberships WHERE role = 'owner'")).rows[0]!.n;
    if (owners <= 1) throw new HttpError(409, 'LAST_OWNER');
  }
  return current;
}

/** accept_invite's errors (0011): unknown, used, expired or cancelled · e-mail differs · already a member. */
const ACCEPT_ERRORS: Record<string, [number, string]> = {
  CMI01: [404, 'INVITE_INVALID'],
  CMI02: [403, 'EMAIL_MISMATCH'],
  CMI03: [409, 'ALREADY_MEMBER'],
};

function teamRouter(ctx: ModuleContext): Router {
  const router = express.Router();
  const activateOrganisation = orgActivator();

  // ----- approval policy -----
  router.patch('/organisation/policy', async (req, res) => {
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const { approvalsRequired } = parse(PolicyBody, req.body ?? {});
    await withTenant(ctx.pool, tenantId, async (tx) => {
      const prev = await tx.client.query<{ n: number }>('SELECT approvals_required AS n FROM tenants WHERE id = $1 FOR NO KEY UPDATE', [tenantId]);
      await tx.client.query('UPDATE tenants SET approvals_required = $2 WHERE id = $1', [tenantId, approvalsRequired]);
      await audit(tx, tenantId, userId, 'organisation.policy_updated', 'tenant', tenantId, { from: prev.rows[0]!.n, to: approvalsRequired });
    });
    res.json({ approvalsRequired });
  });

  // ----- members -----
  router.get('/members', async (_req, res) => {
    const tenantId = tenantOf(res);
    const rows = await withTenant(ctx.pool, tenantId, (tx) => tx.client.query<MemberRow>(`${MEMBER_SELECT} ORDER BY m.created_at, m.user_id`));
    res.json(rows.rows.map(toMember));
  });

  router.patch('/members/:userId', async (req, res) => {
    const tenantId = tenantOf(res);
    const actor = authOf(res).userId;
    const userId = parse(UserId, req.params.userId);
    const { role } = parse(RoleBody, req.body ?? {});
    const member = await withTenant(ctx.pool, tenantId, async (tx) => {
      const current = await memberForChange(tx, userId, role);
      if (current !== role) {
        await tx.client.query('UPDATE memberships SET role = $2 WHERE user_id = $1', [userId, role]);
        await audit(tx, tenantId, actor, 'member.role_changed', 'user', userId, { from: current, to: role });
      }
      return (await tx.client.query<MemberRow>(`${MEMBER_SELECT} WHERE m.user_id = $1`, [userId])).rows[0]!;
    });
    res.json(toMember(member));
  });

  router.delete('/members/:userId', async (req, res) => {
    const tenantId = tenantOf(res);
    const actor = authOf(res).userId;
    const userId = parse(UserId, req.params.userId);
    await withTenant(ctx.pool, tenantId, async (tx) => {
      const current = await memberForChange(tx, userId, null);
      await tx.client.query('DELETE FROM memberships WHERE user_id = $1', [userId]);
      await audit(tx, tenantId, actor, 'member.removed', 'user', userId, { role: current });
    });
    res.status(204).end();
  });

  // ----- invitations -----
  router.get('/invites', async (_req, res) => {
    const tenantId = tenantOf(res);
    const r = await withTenant(ctx.pool, tenantId, (tx) =>
      tx.client.query<{ id: string; email: string; role: MemberRole; created_at: Date; expires_at: Date; sent_at: Date | null }>(
        `SELECT id, email, role, created_at, expires_at, sent_at FROM invites
          WHERE accepted_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC, id`,
      ),
    );
    // Expired invitations stay listed (with their expiresAt) until cancelled or replaced by a new one.
    res.json(
      r.rows.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        createdAt: i.created_at.toISOString(),
        expiresAt: i.expires_at.toISOString(),
        sentAt: i.sent_at?.toISOString() ?? null,
      })),
    );
  });

  router.post('/invites', async (req, res) => {
    const tenantId = tenantOf(res);
    const actor = authOf(res).userId;
    const { email, role } = parse(InviteBody, req.body ?? {});
    const boss = ctx.boss;
    if (!boss) throw new HttpError(503, 'QUEUE_UNAVAILABLE');
    const invite = await withTenant(ctx.pool, tenantId, async (tx) => {
      const member = await tx.client.query('SELECT 1 FROM memberships m JOIN "user" u ON u.id = m.user_id WHERE lower(u.email) = $1', [email]);
      if (member.rowCount) throw new HttpError(409, 'ALREADY_MEMBER');
      // An expired invitation to the same address is closed, so a new one can be sent.
      await tx.client.query(
        'UPDATE invites SET revoked_at = now() WHERE email = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at <= now()',
        [email],
      );
      const r = await tx.client.query<{ id: string; email: string; role: MemberRole; expires_at: Date }>(
        `INSERT INTO invites (tenant_id, email, role, invited_by, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))
         ON CONFLICT DO NOTHING RETURNING id, email, role, expires_at`,
        [tenantId, email, role, actor, INVITE_DAYS],
      );
      const row = r.rows[0];
      if (!row) throw new HttpError(409, 'INVITE_EXISTS');
      // Same transaction: no invitation without its e-mail job, and no job for an invitation that was rolled back.
      const jobId = await boss.send(QUEUES.sendInvite, { tenantId, inviteId: row.id }, { db: tx.jobs, ...INVITE_JOB_OPTIONS });
      if (!jobId) throw new Error('invite job not enqueued');
      // The address stays out of the audit log (personal data); the invitation id leads to it.
      await audit(tx, tenantId, actor, 'invite.created', 'invite', row.id, { role });
      return row;
    });
    res.status(201).json({ id: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expires_at.toISOString() });
  });

  router.delete('/invites/:id', async (req, res) => {
    const tenantId = tenantOf(res);
    const actor = authOf(res).userId;
    const id = parse(Id, req.params.id);
    await withTenant(ctx.pool, tenantId, async (tx) => {
      const r = await tx.client.query(
        'UPDATE invites SET revoked_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id',
        [id],
      );
      if (!r.rowCount) throw new HttpError(404, 'NOT_FOUND');
      await audit(tx, tenantId, actor, 'invite.revoked', 'invite', id);
    });
    res.status(204).end();
  });

  // Any signed-in user (they are not a member yet). The account e-mail must be the invited one; one use.
  router.post('/invites/accept', async (req, res) => {
    const { userId, email } = authOf(res);
    const { token } = parse(AcceptBody, req.body ?? {});
    let organisationId: string;
    try {
      const r = await ctx.pool.query<{ id: string }>('SELECT accept_invite($1, $2, $3) AS id', [hashHolderToken(token), userId, email]);
      organisationId = r.rows[0]!.id;
    } catch (err) {
      const mapped = ACCEPT_ERRORS[(err as { code?: string }).code ?? ''];
      throw mapped ? new HttpError(...mapped) : err;
    }
    activateOrganisation(res, organisationId);
    res.json({ organisationId });
  });

  addApprovalRoutes(router, ctx);
  return router;
}

export const teamModule: AppModule = {
  name: 'team',
  privateRouter: teamRouter,
  workers: [{ queue: QUEUES.sendInvite, handle: (data, ctx) => sendInviteEmail(inviteWorkerDeps(), data, ctx), options: { batchSize: 1 } }],
};
