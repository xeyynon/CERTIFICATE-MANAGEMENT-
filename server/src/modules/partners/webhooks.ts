// Webhooks: the emitter (called inside issuance and revoke transactions), the signed HTTP send, and the delivery
// worker. webhook_deliveries is the source of truth: the worker claims a due row, sends outside any transaction,
// then records the answer and schedules the next attempt in one transaction.
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { WEBHOOK_EVENTS, type ModuleContext, type WebhookEmitter, type WebhookEvent } from '../../contracts.js';
import { withTenant } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { log, logError } from '../../log.js';
import { PUBLIC_ID } from '../../tokens.js';
import { checkUrlShape, guardedLookup, hostOf, isBlockedAddress, UrlNotAllowed, type Resolver } from './ssrf.js';
import { isIP } from 'node:net';

export const SEND_TIMEOUT_MS = 5_000;
/** First retry after 10 s, doubling, capped at 5 min; a row stops being retried 24 h after it was (re)queued. */
export const BACKOFF_BASE_SECONDS = 10;
export const BACKOFF_CAP_SECONDS = 300;
export const RETRY_WINDOW_HOURS = 24;
/** A claimed row is not picked up again for this long (covers one send of at most 5 s, with margin). */
const CLAIM_LEASE_SECONDS = 60;

/**
 * pg-boss options for one attempt's job. Its own retries only cover a crashed or expired run (the row then
 * still says PENDING and its lease has run out); HTTP failures are scheduled by the row, not by pg-boss.
 */
// shortcut: a row whose job crashed more than retryLimit times stays PENDING with no job; add a sweeper that
// re-queues due PENDING rows if that is ever seen in the logs ("webhooks: delivery job error").
export const JOB_OPTIONS = { retryLimit: 3, retryDelay: CLAIM_LEASE_SECONDS, retryBackoff: false, expireInSeconds: 60 } as const;

export type WebhookPayload = {
  id: string;
  type: string;
  occurredAt: string;
  data: { certificateId: string; publicId: string; verifyUrl: string | null } | Record<string, never>;
};

/** Same event (type + certificate) = same id, so an at-least-once caller emitting twice adds no second row. */
export function eventIdFor(type: string, certificateId: string): string {
  const h = createHash('sha256').update(`${type}:${certificateId}`).digest('hex');
  // Shaped as a version-8 (custom) UUID.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const EmitInput = z.object({
  type: z.enum(WEBHOOK_EVENTS),
  certificateId: z.uuid(),
  publicId: z.string().regex(PUBLIC_ID),
  occurredAt: z.iso.datetime({ offset: true }),
});

const BaseUrl = z.url({ protocol: /^https?$/ });
function verifyUrlFor(publicId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const base = BaseUrl.safeParse(env.PUBLIC_BASE_URL);
  return base.success ? `${base.data.replace(/\/+$/, '')}/v/${publicId}` : null;
}

export function createWebhookEmitter(boss?: PgBoss): WebhookEmitter {
  return {
    async emit(tx, tenantId, event: WebhookEvent) {
      // A bad event is a programming error in the caller: fail its transaction rather than send garbage.
      const e = EmitInput.parse(event);
      const eventId = eventIdFor(e.type, e.certificateId);
      const payload: WebhookPayload = {
        id: eventId,
        type: e.type,
        occurredAt: e.occurredAt,
        data: { certificateId: e.certificateId, publicId: e.publicId, verifyUrl: verifyUrlFor(e.publicId) },
      };
      const r = await tx.client.query<{ id: string }>(
        `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, type, payload)
         SELECT e.tenant_id, e.id, $2, $3, $4 FROM webhook_endpoints e
          WHERE e.tenant_id = $1 AND e.active AND $3 = ANY (e.events)
         ON CONFLICT (endpoint_id, event_id) DO NOTHING
         RETURNING id`,
        [tenantId, eventId, e.type, payload],
      );
      if (r.rows.length === 0) return; // no subscribed endpoint: nothing to do, and no queue needed
      if (!boss) throw new Error('webhooks: no job queue in this process');
      for (const { id } of r.rows) await boss.send(QUEUES.deliverWebhook, { tenantId, deliveryId: id }, { db: tx.jobs, ...JOB_OPTIONS });
    },
  };
}

// ---------- Signing and sending ----------

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + '.' + body)>`. */
export function signatureHeader(secret: string, unixSeconds: number, body: string): string {
  const v1 = createHmac('sha256', secret).update(`${unixSeconds}.${body}`).digest('hex');
  return `t=${unixSeconds},v1=${v1}`;
}

export type SendResult = { ok: true; statusCode: number } | { ok: false; statusCode: number | null; error: string };
export type SendOptions = { resolve: Resolver; allowPrivate: boolean; timeoutMs?: number; now?: () => number };

/**
 * POSTs the payload once. The URL is re-checked (scheme, credentials, every resolved address) and the socket
 * connects only to an address that passed. Redirects are never followed (a 3xx is a failure); 5 s timeout overall.
 */
export async function sendWebhook(url: string, secret: string, payload: WebhookPayload, opts: SendOptions): Promise<SendResult> {
  let parsed: URL;
  try {
    parsed = checkUrlShape(url, opts.allowPrivate);
    const host = hostOf(parsed);
    // An IP literal never goes through `lookup`, so it is checked here.
    if (isIP(host) && !opts.allowPrivate && isBlockedAddress(host)) throw new UrlNotAllowed('BLOCKED_ADDRESS');
  } catch (err) {
    return { ok: false, statusCode: null, error: err instanceof UrlNotAllowed ? err.reason : 'BAD_URL' };
  }
  const body = JSON.stringify(payload);
  const t = Math.floor((opts.now ?? Date.now)() / 1000);
  const timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  const lib = parsed.protocol === 'https:' ? https : http;

  return new Promise<SendResult>((resolve) => {
    let settled = false;
    const done = (r: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const req = lib.request(
      parsed,
      {
        method: 'POST',
        agent: false, // a fresh connection each time: the pinned lookup always runs
        lookup: guardedLookup(opts.resolve, opts.allowPrivate),
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': 'CertificateManagement-Webhooks/1',
          'X-Webhook-Id': payload.id,
          'X-Webhook-Signature': signatureHeader(secret, t, body),
        },
      },
      (res) => {
        const code = res.statusCode ?? 0;
        // The answer's body is not used; drain it so the socket closes cleanly.
        res.resume();
        res.on('end', () => done(code >= 200 && code < 300 ? { ok: true, statusCode: code } : { ok: false, statusCode: code, error: 'HTTP_STATUS' }));
        res.on('error', () => done({ ok: false, statusCode: code, error: 'CONNECTION_FAILED' }));
      },
    );
    const timer = setTimeout(() => {
      done({ ok: false, statusCode: null, error: 'TIMEOUT' });
      req.destroy();
    }, timeoutMs);
    req.on('error', (err) => done({ ok: false, statusCode: null, error: err instanceof UrlNotAllowed ? err.reason : 'CONNECTION_FAILED' }));
    req.end(body);
  });
}

// ---------- Retry schedule (pure) ----------

/** Seconds to wait after the `attempts`-th failed attempt: 10, 20, 40, 80, 160, then 300 every time. */
export function backoffSeconds(attempts: number): number {
  return Math.min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * 2 ** Math.max(0, attempts - 1));
}

/** After a failure: try again later, or give up when the next try would fall past the retry window. */
export function nextAfterFailure(attempts: number, nowMs: number, retryUntilMs: number): { status: 'PENDING'; delaySeconds: number } | { status: 'FAILED' } {
  const delaySeconds = backoffSeconds(attempts);
  return nowMs + delaySeconds * 1000 > retryUntilMs ? { status: 'FAILED' } : { status: 'PENDING', delaySeconds };
}

// ---------- The worker ----------

const Job = z.object({ tenantId: z.uuid(), deliveryId: z.uuid() });

type Claimed = { attempts: number; payload: WebhookPayload; retry_until: Date; url: string; secret: string; active: boolean };

export async function deliverWebhook(data: unknown, ctx: ModuleContext, opts: SendOptions): Promise<void> {
  const job = Job.safeParse(data);
  if (!job.success) {
    log('warn', 'webhooks: job data malformed, skipped');
    return;
  }
  const { tenantId, deliveryId } = job.data;
  const boss = ctx.boss;
  if (!boss) throw new Error('webhooks: no job queue in this process');

  // Claim: only a PENDING row that is due. The lease keeps a duplicate job from sending it twice at once.
  const claimed = await withTenant(ctx.pool, tenantId, async (tx) => {
    const r = await tx.client.query<Claimed>(
      `UPDATE webhook_deliveries d
          SET attempts = d.attempts + 1, last_attempt_at = now(), next_attempt_at = now() + make_interval(secs => $2)
         FROM webhook_endpoints e
        WHERE d.id = $1 AND e.id = d.endpoint_id AND d.status = 'PENDING' AND d.next_attempt_at <= now() + interval '5 seconds'
        RETURNING d.attempts, d.payload, d.retry_until, e.url, e.secret, e.active`,
      [deliveryId, CLAIM_LEASE_SECONDS],
    );
    return r.rows[0];
  });
  if (!claimed) return; // delivered, failed, deleted, or not due yet (a duplicate job)

  if (!claimed.active) {
    await withTenant(ctx.pool, tenantId, (tx) =>
      tx.client.query(`UPDATE webhook_deliveries SET status = 'FAILED', last_error = 'ENDPOINT_DISABLED' WHERE id = $1 AND status = 'PENDING'`, [deliveryId]),
    );
    log('info', 'webhooks: endpoint disabled, delivery stopped', { deliveryId });
    return;
  }

  const result = await sendWebhook(claimed.url, claimed.secret, claimed.payload, opts);
  const nowMs = (opts.now ?? Date.now)();
  await withTenant(ctx.pool, tenantId, async (tx) => {
    if (result.ok) {
      await tx.client.query(
        `UPDATE webhook_deliveries SET status = 'DELIVERED', delivered_at = now(), last_status_code = $2, last_error = NULL WHERE id = $1 AND status = 'PENDING'`,
        [deliveryId, result.statusCode],
      );
      return;
    }
    const next = nextAfterFailure(claimed.attempts, nowMs, new Date(claimed.retry_until).getTime());
    if (next.status === 'FAILED') {
      await tx.client.query(
        `UPDATE webhook_deliveries SET status = 'FAILED', last_status_code = $2, last_error = $3 WHERE id = $1 AND status = 'PENDING'`,
        [deliveryId, result.statusCode, result.error],
      );
      return;
    }
    const u = await tx.client.query(
      `UPDATE webhook_deliveries SET last_status_code = $2, last_error = $3, next_attempt_at = now() + make_interval(secs => $4)
        WHERE id = $1 AND status = 'PENDING'`,
      [deliveryId, result.statusCode, result.error, next.delaySeconds],
    );
    if (u.rowCount) await boss.send(QUEUES.deliverWebhook, { tenantId, deliveryId }, { db: tx.jobs, startAfter: next.delaySeconds, ...JOB_OPTIONS });
  });
  // Ids and codes only: never the URL (it may carry a token) or the answer's body.
  if (result.ok) log('info', 'webhooks: delivered', { deliveryId, statusCode: result.statusCode, attempts: claimed.attempts });
  else log('warn', 'webhooks: attempt failed', { deliveryId, statusCode: result.statusCode, error: result.error, attempts: claimed.attempts });
}

/** Wraps the worker so an unexpected throw is logged without its message before pg-boss retries the job. */
export async function deliverWebhookJob(data: unknown, ctx: ModuleContext, opts: SendOptions): Promise<void> {
  try {
    await deliverWebhook(data, ctx, opts);
  } catch (err) {
    logError('webhooks: delivery job error', err);
    throw err;
  }
}
