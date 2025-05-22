// Lane 8: e-mail delivery. Service for issuance, the send worker, and the resend / batch-delivery routes.
import { Router } from 'express';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { HttpError, authOf, tenantOf, type AppModule, type DeliveryQueue, type ModuleContext } from '../../contracts.js';
import { withTenant } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { loadDeliveryConfig } from './config.js';
import { createMailTransport, enqueueDelivery, initialKey, resendKey, sendCertificateEmail, type SendDeps } from './send.js';

export function createDeliveryQueue(boss?: PgBoss): DeliveryQueue {
  return {
    // No e-mail address (or already queued for this certificate): nothing to send, by design.
    async enqueueCertificateEmail(tx, tenantId, certificateId) {
      if (!boss) throw new Error('delivery: no job queue in this process');
      await enqueueDelivery(boss, tx, tenantId, certificateId, initialKey(certificateId));
    },
  };
}

/** Resends per signed-in user per hour (counted from the audit log, so it holds across processes). */
export const RESEND_LIMIT_PER_HOUR = 20;

const IdParam = z.object({ id: z.uuid() });
function idOf(params: unknown): string {
  const p = IdParam.safeParse(params);
  if (!p.success) throw new HttpError(400, 'BAD_REQUEST');
  return p.data.id;
}

function deliveryRouter(ctx: ModuleContext): Router {
  const router = Router();

  router.post('/certificates/:id/resend', async (req, res) => {
    const certificateId = idOf(req.params);
    const { userId } = authOf(res);
    const tenantId = tenantOf(res);
    const boss = ctx.boss;
    if (!boss) throw new HttpError(503, 'QUEUE_UNAVAILABLE');
    const deliveryId = await withTenant(ctx.pool, tenantId, async (tx) => {
      // One resend at a time per user, so the hourly count cannot be raced past.
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`delivery.resend:${userId}`]);
      const recent = await tx.client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_log
          WHERE actor = $1 AND action = 'certificate.resent' AND at > now() - interval '1 hour'`,
        [userId],
      );
      if (recent.rows[0]!.n >= RESEND_LIMIT_PER_HOUR) throw new HttpError(429, 'RATE_LIMITED');

      const c = await tx.client.query<{ status: string; has_email: boolean; busy: boolean }>(
        `SELECT c.status, btrim(coalesce(r.email, '')) <> '' AS has_email,
                EXISTS (SELECT 1 FROM deliveries d WHERE d.certificate_id = c.id AND d.status IN ('PENDING', 'SENDING')) AS busy
           FROM certificates c JOIN recipients r ON r.id = c.recipient_id
          WHERE c.id = $1
            FOR UPDATE OF c`,
        [certificateId],
      );
      const cert = c.rows[0];
      if (!cert) throw new HttpError(404, 'NOT_FOUND');
      if (cert.status !== 'VALID') throw new HttpError(409, 'NOT_VALID');
      if (!cert.has_email) throw new HttpError(409, 'NO_EMAIL');
      // Two live deliveries would rotate the token twice and leave one e-mail with a dead link.
      if (cert.busy) throw new HttpError(409, 'DELIVERY_IN_PROGRESS');

      const id = await enqueueDelivery(boss, tx, tenantId, certificateId, resendKey(certificateId));
      if (!id) throw new HttpError(409, 'NOT_VALID');
      await tx.client.query(
        `INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id, detail)
         VALUES ($1, $2, 'certificate.resent', 'certificate', $3, $4)`,
        [tenantId, userId, certificateId, { deliveryId: id }],
      );
      return id;
    });
    res.status(202).json({ deliveryId });
  });

  // Counts the latest delivery of each certificate in the batch (a resend replaces the earlier one).
  router.get('/batches/:id/deliveries', async (req, res) => {
    const batchId = idOf(req.params);
    const counts = await withTenant(ctx.pool, tenantOf(res), async (tx) => {
      const found = await tx.client.query('SELECT 1 FROM batches WHERE id = $1', [batchId]);
      if (found.rowCount === 0) throw new HttpError(404, 'NOT_FOUND');
      const r = await tx.client.query<{ pending: number; sent: number; failed: number }>(
        `SELECT count(*) FILTER (WHERE status IN ('PENDING', 'SENDING'))::int AS pending,
                count(*) FILTER (WHERE status = 'SENT')::int AS sent,
                count(*) FILTER (WHERE status = 'FAILED')::int AS failed
           FROM (SELECT DISTINCT ON (d.certificate_id) d.status
                   FROM deliveries d JOIN certificates c ON c.id = d.certificate_id
                  WHERE c.batch_id = $1
                  ORDER BY d.certificate_id, d.created_at DESC, d.id) latest`,
        [batchId],
      );
      return r.rows[0]!;
    });
    res.json(counts);
  });

  return router;
}

// The worker reads its settings on first use, so web and verify processes need no SMTP settings.
let defaultDeps: SendDeps | undefined;
function workerDeps(): SendDeps {
  if (!defaultDeps) {
    const config = loadDeliveryConfig();
    defaultDeps = { config, transport: createMailTransport(config) };
  }
  return defaultDeps;
}

export const deliveryModule: AppModule = {
  name: 'delivery',
  privateRouter: deliveryRouter,
  workers: [
    {
      queue: QUEUES.sendEmail,
      handle: (data, ctx) => sendCertificateEmail(workerDeps(), data, ctx),
      // One job per fetch: a failing e-mail never fails a batch of others. A poll every 0.5 s caps a worker
      // at 2 jobs/s; the exact throttle is MAIL_RATE_PER_SECOND in the SMTP pool.
      options: { batchSize: 1, pollingIntervalSeconds: 0.5 },
    },
  ],
};
