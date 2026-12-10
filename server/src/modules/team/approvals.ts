// P1: run approvals (maker-checker). Submit → votes → APPROVED, RETURNED or REJECTED.
// Who may call each route is in auth/permissions.ts; this file enforces the per-run rules.
import type express from 'express';
import { z } from 'zod';
import { HttpError, authOf, tenantOf, type ModuleContext } from '../../contracts.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { audit, parse } from './shared.js';

const Id = z.uuid();
const ReasonBody = z.object({ reason: z.string().trim().min(3).max(500) });

type Run = { status: string; created_by: string; approvals_required: number; approval_round: number };

/** Locks the run row, so every submit and vote on one run happens one at a time. */
async function lockRun(tx: Tx, id: string): Promise<Run> {
  const r = await tx.client.query<Run>('SELECT status, created_by, approvals_required, approval_round FROM batches WHERE id = $1 FOR UPDATE', [id]);
  if (!r.rows[0]) throw new HttpError(404, 'NOT_FOUND');
  return r.rows[0];
}

type Decision = 'APPROVED' | 'RETURNED' | 'REJECTED';

/** Adds the approval routes to the team router (one flat router, so the permission test can list every route). */
export function addApprovalRoutes(router: express.Router, ctx: ModuleContext): void {
  router.post('/batches/:id/submit', async (req, res) => {
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const id = parse(Id, req.params.id);
    const body = await withTenant(ctx.pool, tenantId, async (tx) => {
      const run = await lockRun(tx, id);
      if (run.status !== 'READY' && run.status !== 'RETURNED') throw new HttpError(409, 'NOT_SUBMITTABLE', { status: run.status });
      const policy = (await tx.client.query<{ n: number }>('SELECT approvals_required AS n FROM tenants')).rows[0]!.n;
      if (policy === 0) throw new HttpError(409, 'APPROVALS_OFF');
      const round = run.approval_round + 1;
      await tx.client.query(
        `UPDATE batches SET status = 'PENDING_APPROVAL', approvals_required = $2, submitted_at = now(), submitted_by = $3, approval_round = $4
          WHERE id = $1`,
        [id, policy, userId, round],
      );
      await audit(tx, tenantId, userId, 'batch.submitted', 'batch', id, { approvalsRequired: policy, round, previousStatus: run.status });
      return { id, status: 'PENDING_APPROVAL', approvalsRequired: policy, approvals: 0, round };
    });
    res.json(body);
  });

  const vote = (decision: Decision) => async (req: express.Request, res: express.Response) => {
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const id = parse(Id, req.params.id);
    const reason = decision === 'APPROVED' ? null : parse(ReasonBody, req.body ?? {}).reason;
    const body = await withTenant(ctx.pool, tenantId, async (tx) => {
      // The lock makes concurrent votes on one run count one after another: two approvers at the same
      // instant see each other's vote, and the run advances exactly once.
      const run = await lockRun(tx, id);
      if (run.created_by === userId) throw new HttpError(403, 'OWN_RUN');
      if (run.status !== 'PENDING_APPROVAL') throw new HttpError(409, 'NOT_PENDING', { status: run.status });
      const round = run.approval_round;
      const ins = await tx.client.query(
        `INSERT INTO batch_approvals (tenant_id, batch_id, round, user_id, decision, reason) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING RETURNING batch_id`,
        [tenantId, id, round, userId, decision, reason],
      );
      if (!ins.rowCount) throw new HttpError(409, 'ALREADY_VOTED');
      const approvals = (
        await tx.client.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM batch_approvals WHERE batch_id = $1 AND round = $2 AND decision = 'APPROVED'",
          [id, round],
        )
      ).rows[0]!.n;
      // One return or reject closes the stage; approvals close it when enough distinct people agreed.
      const next = decision !== 'APPROVED' ? decision : approvals >= run.approvals_required ? 'APPROVED' : 'PENDING_APPROVAL';
      if (next !== 'PENDING_APPROVAL') await tx.client.query('UPDATE batches SET status = $2 WHERE id = $1', [id, next]);
      // The reason stays in batch_approvals (free text); the audit row carries ids and the decision only.
      await audit(tx, tenantId, userId, `batch.vote`, 'batch', id, { decision, round });
      if (next !== 'PENDING_APPROVAL') await audit(tx, tenantId, userId, `batch.${next.toLowerCase()}`, 'batch', id, { round, approvals });
      return { id, status: next, approvalsRequired: run.approvals_required, approvals, round };
    });
    res.json(body);
  };
  router.post('/batches/:id/approve', vote('APPROVED'));
  router.post('/batches/:id/return', vote('RETURNED'));
  router.post('/batches/:id/reject', vote('REJECTED'));

  router.get('/batches/:id/approvals', async (req, res) => {
    const tenantId = tenantOf(res);
    const id = parse(Id, req.params.id);
    const body = await withTenant(ctx.pool, tenantId, async (tx) => {
      const b = await tx.client.query<{ status: string; approvals_required: number; approval_round: number; submitted_at: Date | null; submitted_by: string | null }>(
        'SELECT status, approvals_required, approval_round, submitted_at, submitted_by FROM batches WHERE id = $1',
        [id],
      );
      const run = b.rows[0];
      if (!run) throw new HttpError(404, 'NOT_FOUND');
      const v = await tx.client.query<{ round: number; user_id: string; name: string | null; decision: Decision; reason: string | null; at: Date }>(
        `SELECT a.round, a.user_id, u.name, a.decision, a.reason, a.at
           FROM batch_approvals a LEFT JOIN "user" u ON u.id = a.user_id
          WHERE a.batch_id = $1 ORDER BY a.round, a.at, a.user_id`,
        [id],
      );
      return {
        status: run.status,
        approvalsRequired: run.approvals_required,
        round: run.approval_round,
        submittedAt: run.submitted_at?.toISOString() ?? null,
        submittedBy: run.submitted_by,
        votes: v.rows.map((r) => ({ round: r.round, userId: r.user_id, name: r.name, decision: r.decision, reason: r.reason, at: r.at.toISOString() })),
      };
    });
    res.json(body);
  });
}
