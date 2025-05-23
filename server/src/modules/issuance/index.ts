// W1 (was lane 7): issuance & revoke. Routes per MD/sessions/phase1/CONTRACT-v2.md; the issue job lives in worker.ts.
import express, { type Router } from 'express';
import { z } from 'zod';
import { HttpError, authOf, tenantOf, type AppModule, type ModuleContext } from '../../contracts.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { audit, batchCounts, handleIssueBatch } from './worker.js';

/** pg-boss retries beyond MAX_ATTEMPTS (worker.ts), so a crash that expires an attempt still leaves room to finish. */
const ISSUE_JOB_OPTIONS = { retryLimit: 5, retryDelay: 30, retryBackoff: true } as const;

// Module-local setting, read when a certificate is answered (as the delivery and auth modules do).
const Settings = z.object({ PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }).transform((u) => u.replace(/\/+$/u, '')) });
/** Where the public verify page lives; 503 (never a made-up link) when PUBLIC_BASE_URL is missing or invalid. */
function publicBaseUrl(): string {
  const r = Settings.safeParse(process.env);
  if (!r.success) throw new HttpError(503, 'NOT_CONFIGURED', { setting: 'PUBLIC_BASE_URL' });
  return r.data.PUBLIC_BASE_URL;
}

const Id = z.uuid();
const ListQuery = z.object({
  batchId: z.uuid().optional(),
  eventId: z.uuid().optional(),
  role: z.string().trim().min(1).max(80).optional(),
  status: z.enum(['VALID', 'REVOKED', 'REPLACED']).optional(),
  /** Part of the holder's name or e-mail, any case. Never logged. */
  q: z.string().trim().min(1).max(200).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const RevokeBody = z.object({ reason: z.string().trim().min(3).max(500) });

/** ILIKE treats %, _ and \ as patterns; the search box means them literally. */
const likeEscape = (s: string) => s.replace(/[\\%_]/gu, (c) => `\\${c}`);

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, 'BAD_REQUEST', { issues: r.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })) });
  return r.data;
}

type CertificateRow = {
  id: string;
  public_id: string;
  batch_id: string;
  event_id: string;
  event_name: string;
  role: string;
  recipient_id: string;
  external_id: string | null;
  full_name: string;
  email: string | null;
  status: string;
  issued_at: Date;
  revoked_at: Date | null;
  revoke_reason: string | null;
  replaced_by: string | null;
};

// Never selects credential_jwt or holder_token_hash: the holder gets the credential through the holder link.
// eventName is the event's current name (renaming an event shows here); the signed credential and
// public_credentials.event_name keep the name it had at issue time.
const CERT_SELECT = `SELECT c.id, c.public_id, c.batch_id, c.event_id, e.name AS event_name, c.role, c.recipient_id, r.external_id, r.full_name, r.email,
       c.status, c.issued_at, c.revoked_at, c.revoke_reason, c.replaced_by
  FROM certificates c JOIN recipients r ON r.id = c.recipient_id JOIN events e ON e.id = c.event_id`;

function toCertificate(c: CertificateRow, baseUrl: string) {
  return {
    id: c.id,
    publicId: c.public_id,
    verifyUrl: `${baseUrl}/v/${c.public_id}`,
    batchId: c.batch_id,
    eventId: c.event_id,
    eventName: c.event_name,
    role: c.role,
    recipientId: c.recipient_id,
    externalId: c.external_id,
    holderName: c.full_name,
    email: c.email,
    status: c.status,
    issuedAt: c.issued_at.toISOString(),
    revokedAt: c.revoked_at?.toISOString() ?? null,
    revokeReason: c.revoke_reason,
    replacedBy: c.replaced_by,
  };
}

async function certificateById(tx: Tx, id: string) {
  const r = await tx.client.query<CertificateRow>(`${CERT_SELECT} WHERE c.id = $1`, [id]);
  if (!r.rows[0]) throw new HttpError(404, 'NOT_FOUND');
  return toCertificate(r.rows[0], publicBaseUrl());
}

async function batchStatus(tx: Tx, batchId: string, lock = false): Promise<string> {
  const r = await tx.client.query<{ status: string }>(`SELECT status FROM batches WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [batchId]);
  if (!r.rows[0]) throw new HttpError(404, 'NOT_FOUND');
  return r.rows[0].status;
}

function issuanceRouter(ctx: ModuleContext): Router {
  const router = express.Router();

  router.post('/batches/:id/issue', async (req, res) => {
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const batchId = parse(Id, req.params.id);
    const boss = ctx.boss;
    if (!boss) throw new HttpError(503, 'QUEUE_UNAVAILABLE');
    await withTenant(ctx.pool, tenantId, async (tx) => {
      // FAILED may be issued again: the worker skips recipients already issued or withheld, so only the
      // missing ones are issued, and the failed-attempt count starts again from this issue_requested_at.
      // The row lock makes a second request wait and then see ISSUING (409).
      // Approval gate (P1): a run submitted for approval (approvals_required > 0) issues only when APPROVED,
      // or FAILED after an approved issue. A run never submitted (READY) issues only while the organisation's
      // policy is 0, so turning approvals on can't be skipped by not submitting.
      const r = await tx.client.query<{ status: string; policy: number }>(
        'SELECT b.status, t.approvals_required AS policy FROM batches b JOIN tenants t ON t.id = b.tenant_id WHERE b.id = $1 FOR UPDATE OF b',
        [batchId],
      );
      if (!r.rows[0]) throw new HttpError(404, 'NOT_FOUND');
      const { status: previous, policy } = r.rows[0];
      if (previous === 'READY' && policy > 0) throw new HttpError(409, 'APPROVAL_REQUIRED', { approvalsRequired: policy });
      if (previous !== 'READY' && previous !== 'APPROVED' && previous !== 'FAILED') throw new HttpError(409, 'NOT_READY', { status: previous });
      await tx.client.query("UPDATE batches SET status = 'ISSUING', issue_requested_at = now() WHERE id = $1", [batchId]);
      // Same transaction as the status flip: if anything below fails, the job never exists (CONTRACT: queues).
      // singletonKey only dedupes on non-standard queue policies; the flip to ISSUING is what prevents a second job.
      const jobId = await boss.send(QUEUES.issueBatch, { tenantId, batchId }, { db: tx.jobs, singletonKey: batchId, ...ISSUE_JOB_OPTIONS });
      if (!jobId) throw new Error('issue job not enqueued'); // rolls the flip back rather than leave a batch ISSUING with no job
      await audit(tx, tenantId, userId, 'batch.issue_requested', 'batch', batchId, { previousStatus: previous });
    });
    res.status(202).json({ id: batchId, status: 'ISSUING' });
  });

  router.get('/batches/:id/progress', async (req, res) => {
    const tenantId = tenantOf(res);
    const batchId = parse(Id, req.params.id);
    const body = await withTenant(ctx.pool, tenantId, async (tx) => {
      const status = await batchStatus(tx, batchId);
      const { total, issued, withheld, ineligible } = await batchCounts(tx, batchId);
      // failed = recipients left without a certificate once the batch has given up; 0 while it can still finish.
      // Ineligible recipients (P3 rules, not overridden) are never issued by design, so they are not failures.
      return { status, total, issued, withheld, ineligible, failed: status === 'FAILED' ? total - issued - withheld - ineligible : 0 };
    });
    res.json(body);
  });

  router.get('/certificates', async (req, res) => {
    const tenantId = tenantOf(res);
    const q = parse(ListQuery, req.query);
    const rows = await withTenant(ctx.pool, tenantId, async (tx) => {
      const r = await tx.client.query<CertificateRow>(
        // shortcut: q is a substring scan over the tenant's certificates; add a pg_trgm index past ~10^5 certificates per tenant.
        `${CERT_SELECT}
          WHERE ($1::uuid IS NULL OR c.batch_id = $1::uuid)
            AND ($2::uuid IS NULL OR (c.issued_at, c.id) > (SELECT issued_at, id FROM certificates WHERE id = $2::uuid))
            AND ($4::uuid IS NULL OR c.event_id = $4::uuid)
            AND ($5::text IS NULL OR c.role = $5::text)
            AND ($6::text IS NULL OR c.status = $6::text)
            AND ($7::text IS NULL OR r.full_name ILIKE '%' || $7::text || '%' OR r.email ILIKE '%' || $7::text || '%')
          ORDER BY c.issued_at, c.id LIMIT $3`,
        [q.batchId ?? null, q.cursor ?? null, q.limit + 1, q.eventId ?? null, q.role ?? null, q.status ?? null, q.q === undefined ? null : likeEscape(q.q)],
      );
      return r.rows;
    });
    const baseUrl = publicBaseUrl();
    const items = rows.slice(0, q.limit).map((c) => toCertificate(c, baseUrl));
    res.json({ items, nextCursor: rows.length > q.limit ? items[items.length - 1]!.id : null });
  });

  router.get('/certificates/:id', async (req, res) => {
    const tenantId = tenantOf(res);
    const id = parse(Id, req.params.id);
    res.json(await withTenant(ctx.pool, tenantId, (tx) => certificateById(tx, id)));
  });

  router.post('/certificates/:id/revoke', async (req, res) => {
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const id = parse(Id, req.params.id);
    const { reason } = parse(RevokeBody, req.body);
    const body = await withTenant(ctx.pool, tenantId, async (tx) => {
      // Certificate, status bit, public row and audit commit together or not at all.
      const up = await tx.client.query<{ status_list_id: string; status_index: number; public_id: string; revoked_at: Date }>(
        "UPDATE certificates SET status = 'REVOKED', revoked_at = now(), revoke_reason = $2 WHERE id = $1 AND status = 'VALID' RETURNING status_list_id, status_index, public_id, revoked_at",
        [id, reason],
      );
      const cert = up.rows[0];
      if (!cert) throw new HttpError(409, 'NOT_VALID', { status: (await certificateById(tx, id)).status });
      await ctx.services.status.setRevoked(tx, cert.status_list_id, cert.status_index);
      await ctx.services.status.schedulePublish(tx, cert.status_list_id);
      const pub = await tx.client.query("UPDATE public_credentials SET status = 'REVOKED', updated_at = now() WHERE certificate_id = $1", [id]);
      if (pub.rowCount !== 1) throw new Error('public credential row missing'); // rolls the revoke back: never half-revoked
      await audit(tx, tenantId, userId, 'certificate.revoked', 'certificate', id);
      // Partner webhooks (P2), queued in this transaction: no event for a revoke that rolls back.
      await ctx.services.webhooks.emit(tx, tenantId, {
        type: 'certificate.revoked',
        certificateId: id,
        publicId: cert.public_id,
        occurredAt: cert.revoked_at.toISOString(),
      });
      await ctx.services.staticPublish.scheduleCertificate(tx, tenantId, cert.public_id); // Phase 3 (S2): static copy
      return certificateById(tx, id);
    });
    res.json(body);
  });

  return router;
}

export const issuanceModule: AppModule = {
  name: 'issuance',
  privateRouter: issuanceRouter,
  workers: [{ queue: QUEUES.issueBatch, handle: handleIssueBatch }],
};
