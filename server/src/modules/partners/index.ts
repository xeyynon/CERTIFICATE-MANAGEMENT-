// Phase 2 lane P2: partner API keys, the partner API (bulk verify, own certificates) and webhooks.
// Who may call the private routes (owner only) is decided centrally by P1's auth guard.
import { randomUUID } from 'node:crypto';
import express, { type Router } from 'express';
import { z } from 'zod';
import { HttpError, WEBHOOK_EVENTS, authOf, tenantOf, type AppModule, type ModuleContext, type Page } from '../../contracts.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { log } from '../../log.js';
import { newApiKey, newWebhookSecret } from './keys.js';
import { DEFAULT_BUCKET, createPartnerRouter, type BucketOptions } from './partner-api.js';
import { UrlNotAllowed, checkWebhookUrl, systemResolver, type Resolver } from './ssrf.js';
import { JOB_OPTIONS, deliverWebhookJob, sendWebhook } from './webhooks.js';

export { createWebhookEmitter } from './webhooks.js';

export type PartnersOptions = {
  bucket: BucketOptions;
  /** WEBHOOK_ALLOW_PRIVATE=true (dev only): http and private/loopback addresses allowed, for a local receiver. */
  allowPrivate: boolean;
  resolve: Resolver;
  /** PUBLIC_BASE_URL without a trailing slash, for verify links; null when unset. */
  publicBaseUrl: string | null;
};

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): PartnersOptions {
  const base = z.url({ protocol: /^https?$/ }).safeParse(env.PUBLIC_BASE_URL);
  // Exactly "true" turns it on; anything else (unset, "1", "TRUE ") leaves the guard on.
  const allowPrivate = env.WEBHOOK_ALLOW_PRIVATE === 'true';
  return { bucket: DEFAULT_BUCKET, allowPrivate, resolve: systemResolver, publicBaseUrl: base.success ? base.data.replace(/\/+$/, '') : null };
}

/** At most this many webhook endpoints per organisation (each emit fans out to all of them). */
export const MAX_ENDPOINTS = 10;

const IdParam = z.object({ id: z.uuid() });
function idOf(params: unknown): string {
  const p = IdParam.safeParse(params);
  if (!p.success) throw new HttpError(404, 'NOT_FOUND');
  return p.data.id;
}

const KeyBody = z.object({ name: z.string().trim().min(1).max(100) });
const Events = z
  .array(z.enum(WEBHOOK_EVENTS))
  .min(1)
  .refine((a) => new Set(a).size === a.length, 'duplicate event');
const Url = z.string().trim().min(1).max(2000);
const CreateEndpoint = z.object({ url: Url, events: Events, active: z.boolean().optional() });
const PatchEndpoint = z
  .object({ url: Url.optional(), events: Events.optional(), active: z.boolean().optional() })
  .refine((b) => b.url !== undefined || b.events !== undefined || b.active !== undefined, 'empty');
const DeliveriesQuery = z.object({ cursor: z.string().max(200).optional() });

async function audit(tx: Tx, tenantId: string, actor: string, action: string, subjectType: string, subjectId: string, detail: Record<string, unknown> = {}) {
  await tx.client.query('INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id, detail) VALUES ($1,$2,$3,$4,$5,$6)', [
    tenantId, actor, action, subjectType, subjectId, detail,
  ]);
}

async function checkedUrl(raw: string, opts: PartnersOptions): Promise<string> {
  let url: string;
  try {
    url = (await checkWebhookUrl(raw, opts.resolve, opts.allowPrivate)).toString();
  } catch (err) {
    if (err instanceof UrlNotAllowed) throw new HttpError(422, 'URL_NOT_ALLOWED', { reason: err.reason });
    throw err;
  }
  // Normalising percent-encodes non-ASCII text, which can push a short URL past the column's 2000 limit.
  if (url.length > 2000) throw new HttpError(422, 'URL_NOT_ALLOWED', { reason: 'BAD_URL' });
  return url;
}

type EndpointRow = { id: string; url: string; events: string[]; active: boolean; created_at: Date };
const endpointOut = (e: EndpointRow) => ({ id: e.id, url: e.url, events: e.events, active: e.active, createdAt: e.created_at.toISOString() });

export function createPrivateRouter(ctx: ModuleContext, opts: PartnersOptions): Router {
  const r = express.Router();

  // ---------- API keys ----------

  r.get('/api-keys', async (_req, res) => {
    const rows = await withTenant(ctx.pool, tenantOf(res), async (tx) => {
      const q = await tx.client.query<{ id: string; name: string; prefix: string; created_by: string; created_at: Date; last_used_at: Date | null; revoked_at: Date | null }>(
        'SELECT id, name, prefix, created_by, created_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at DESC, id',
      );
      return q.rows;
    });
    res.json(
      rows.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        createdBy: k.created_by,
        createdAt: k.created_at.toISOString(),
        lastUsedAt: k.last_used_at?.toISOString() ?? null,
        revokedAt: k.revoked_at?.toISOString() ?? null,
      })),
    );
  });

  r.post('/api-keys', async (req, res) => {
    const body = KeyBody.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'BAD_REQUEST');
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const { key, prefix, hash } = newApiKey();
    const row = await withTenant(ctx.pool, tenantId, async (tx) => {
      const q = await tx.client.query<{ id: string; created_at: Date }>(
        'INSERT INTO api_keys (tenant_id, name, prefix, secret_hash, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, created_at',
        [tenantId, body.data.name, prefix, hash, userId],
      );
      const k = q.rows[0]!;
      await audit(tx, tenantId, userId, 'api_key.created', 'api_key', k.id, { prefix });
      return k;
    });
    // The only time the key is shown.
    res.status(201).json({ id: row.id, name: body.data.name, prefix, createdAt: row.created_at.toISOString(), key });
  });

  r.delete('/api-keys/:id', async (req, res) => {
    const id = idOf(req.params);
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    await withTenant(ctx.pool, tenantId, async (tx) => {
      const q = await tx.client.query<{ was_live: boolean }>(
        `WITH prev AS (SELECT id, revoked_at FROM api_keys WHERE id = $1 FOR UPDATE)
         UPDATE api_keys a SET revoked_at = coalesce(a.revoked_at, now()) FROM prev WHERE a.id = prev.id
         RETURNING prev.revoked_at IS NULL AS was_live`,
        [id],
      );
      if (q.rowCount === 0) throw new HttpError(404, 'NOT_FOUND');
      if (q.rows[0]!.was_live) await audit(tx, tenantId, userId, 'api_key.revoked', 'api_key', id);
    });
    res.status(204).end();
  });

  // ---------- Webhook endpoints ----------

  r.get('/webhooks', async (_req, res) => {
    const rows = await withTenant(ctx.pool, tenantOf(res), async (tx) => {
      const q = await tx.client.query<EndpointRow>('SELECT id, url, events, active, created_at FROM webhook_endpoints ORDER BY created_at, id');
      return q.rows;
    });
    res.json(rows.map(endpointOut));
  });

  r.post('/webhooks', async (req, res) => {
    const body = CreateEndpoint.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'BAD_REQUEST');
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const url = await checkedUrl(body.data.url, opts);
    const secret = newWebhookSecret();
    const row = await withTenant(ctx.pool, tenantId, async (tx) => {
      // One create at a time per organisation, so the cap cannot be raced past.
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`webhooks.create:${tenantId}`]);
      const n = await tx.client.query<{ n: number }>('SELECT count(*)::int AS n FROM webhook_endpoints');
      if (n.rows[0]!.n >= MAX_ENDPOINTS) throw new HttpError(409, 'TOO_MANY_ENDPOINTS', { max: MAX_ENDPOINTS });
      const q = await tx.client.query<EndpointRow>(
        'INSERT INTO webhook_endpoints (tenant_id, url, secret, events, active) VALUES ($1,$2,$3,$4,$5) RETURNING id, url, events, active, created_at',
        [tenantId, url, secret, body.data.events, body.data.active ?? true],
      );
      const e = q.rows[0]!;
      await audit(tx, tenantId, userId, 'webhook.created', 'webhook_endpoint', e.id, { events: e.events });
      return e;
    });
    // The only time the secret is shown.
    res.status(201).json({ ...endpointOut(row), secret });
  });

  r.patch('/webhooks/:id', async (req, res) => {
    const id = idOf(req.params);
    const body = PatchEndpoint.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'BAD_REQUEST');
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const url = body.data.url === undefined ? null : await checkedUrl(body.data.url, opts);
    const row = await withTenant(ctx.pool, tenantId, async (tx) => {
      const q = await tx.client.query<EndpointRow>(
        `UPDATE webhook_endpoints SET url = coalesce($2, url), events = coalesce($3, events), active = coalesce($4, active)
          WHERE id = $1 RETURNING id, url, events, active, created_at`,
        [id, url, body.data.events ?? null, body.data.active ?? null],
      );
      const e = q.rows[0];
      if (!e) throw new HttpError(404, 'NOT_FOUND');
      await audit(tx, tenantId, userId, 'webhook.updated', 'webhook_endpoint', id, { fields: Object.keys(body.data) });
      return e;
    });
    res.json(endpointOut(row));
  });

  r.delete('/webhooks/:id', async (req, res) => {
    const id = idOf(req.params);
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    await withTenant(ctx.pool, tenantId, async (tx) => {
      const q = await tx.client.query('DELETE FROM webhook_endpoints WHERE id = $1', [id]);
      if (q.rowCount === 0) throw new HttpError(404, 'NOT_FOUND');
      await audit(tx, tenantId, userId, 'webhook.deleted', 'webhook_endpoint', id);
    });
    res.status(204).end();
  });

  /** One signed test call right now (type `webhook.test`, empty data, not stored, not retried). */
  r.post('/webhooks/:id/test', async (req, res) => {
    const id = idOf(req.params);
    const endpoint = await withTenant(ctx.pool, tenantOf(res), async (tx) => {
      const q = await tx.client.query<{ url: string; secret: string }>('SELECT url, secret FROM webhook_endpoints WHERE id = $1', [id]);
      return q.rows[0];
    });
    if (!endpoint) throw new HttpError(404, 'NOT_FOUND');
    const result = await sendWebhook(
      endpoint.url,
      endpoint.secret,
      { id: randomUUID(), type: 'webhook.test', occurredAt: new Date().toISOString(), data: {} },
      { resolve: opts.resolve, allowPrivate: opts.allowPrivate },
    );
    log('info', 'webhooks: test sent', { endpointId: id, delivered: result.ok, statusCode: result.statusCode });
    res.json({ delivered: result.ok, statusCode: result.statusCode, error: result.ok ? null : result.error });
  });

  // ---------- Delivery log ----------

  r.get('/webhooks/:id/deliveries', async (req, res) => {
    const id = idOf(req.params);
    const q = DeliveriesQuery.safeParse(req.query);
    if (!q.success) throw new HttpError(400, 'BAD_REQUEST');
    const cursor = q.data.cursor === undefined ? null : decodeDeliveryCursor(q.data.cursor);
    const rows = await withTenant(ctx.pool, tenantOf(res), async (tx) => {
      const found = await tx.client.query('SELECT 1 FROM webhook_endpoints WHERE id = $1', [id]);
      if (found.rowCount === 0) throw new HttpError(404, 'NOT_FOUND');
      const d = await tx.client.query<DeliveryRow>(
        `SELECT id, event_id, type, payload, status, attempts, last_status_code, last_error, next_attempt_at, created_at,
                last_attempt_at, delivered_at, created_at::text AS cursor_at
           FROM webhook_deliveries
          WHERE endpoint_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
          ORDER BY created_at DESC, id DESC
          LIMIT $4`,
        [id, cursor?.[0] ?? null, cursor?.[1] ?? null, DELIVERY_PAGE + 1],
      );
      return d.rows;
    });
    const items = rows.slice(0, DELIVERY_PAGE);
    const last = items[items.length - 1];
    const page: Page<ReturnType<typeof deliveryOut>> = {
      items: items.map(deliveryOut),
      nextCursor: rows.length > DELIVERY_PAGE && last ? Buffer.from(JSON.stringify([last.cursor_at, last.id])).toString('base64url') : null,
    };
    res.json(page);
  });

  /** A DELIVERED or FAILED delivery goes out again, with a fresh 24 h of retries. */
  r.post('/webhook-deliveries/:id/redeliver', async (req, res) => {
    const id = idOf(req.params);
    const tenantId = tenantOf(res);
    const { userId } = authOf(res);
    const boss = ctx.boss;
    if (!boss) throw new HttpError(503, 'QUEUE_UNAVAILABLE');
    await withTenant(ctx.pool, tenantId, async (tx) => {
      const cur = await tx.client.query<{ status: string }>('SELECT status FROM webhook_deliveries WHERE id = $1 FOR UPDATE', [id]);
      const row = cur.rows[0];
      if (!row) throw new HttpError(404, 'NOT_FOUND');
      if (row.status === 'PENDING') throw new HttpError(409, 'ALREADY_PENDING');
      await tx.client.query(
        `UPDATE webhook_deliveries SET status = 'PENDING', attempts = 0, last_status_code = NULL, last_error = NULL, delivered_at = NULL,
                next_attempt_at = now(), retry_until = now() + interval '24 hours'
          WHERE id = $1`,
        [id],
      );
      await boss.send(QUEUES.deliverWebhook, { tenantId, deliveryId: id }, { db: tx.jobs, ...JOB_OPTIONS });
      await audit(tx, tenantId, userId, 'webhook.redelivered', 'webhook_delivery', id);
    });
    res.status(202).json({ id, status: 'PENDING' });
  });

  return r;
}

const DELIVERY_PAGE = 50;
type DeliveryRow = {
  id: string; event_id: string; type: string; payload: unknown; status: string; attempts: number; last_status_code: number | null;
  last_error: string | null; next_attempt_at: Date; created_at: Date; last_attempt_at: Date | null; delivered_at: Date | null; cursor_at: string;
};
const deliveryOut = (d: DeliveryRow) => ({
  id: d.id,
  eventId: d.event_id,
  type: d.type,
  payload: d.payload,
  status: d.status,
  attempts: d.attempts,
  lastStatusCode: d.last_status_code,
  lastError: d.last_error,
  nextAttemptAt: d.status === 'PENDING' ? d.next_attempt_at.toISOString() : null,
  createdAt: d.created_at.toISOString(),
  lastAttemptAt: d.last_attempt_at?.toISOString() ?? null,
  deliveredAt: d.delivered_at?.toISOString() ?? null,
});
const DeliveryCursor = z.tuple([z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/), z.uuid()]);
function decodeDeliveryCursor(raw: string): [string, string] {
  try {
    const p = DeliveryCursor.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    if (p.success) return p.data;
  } catch {
    // falls through to 400
  }
  throw new HttpError(400, 'BAD_CURSOR');
}

export function createPartnersModule(override?: Partial<PartnersOptions>): AppModule {
  // Read on first use, so a process that never mounts these routes needs no settings.
  let resolved: PartnersOptions | undefined;
  const opts = (): PartnersOptions => {
    if (!resolved) {
      resolved = { ...optionsFromEnv(), ...override };
      // Said once per process, in web and worker alike (the worker is the one making the calls).
      if (resolved.allowPrivate) log('warn', 'webhooks: WEBHOOK_ALLOW_PRIVATE=true, the SSRF guard is off (development only)');
    }
    return resolved;
  };
  return {
    name: 'partners',
    publicRouter: (ctx) => createPartnerRouter(ctx, { bucket: opts().bucket, publicBaseUrl: opts().publicBaseUrl }),
    privateRouter: (ctx) => createPrivateRouter(ctx, opts()),
    workers: [
      {
        queue: QUEUES.deliverWebhook,
        handle: (data, ctx) => deliverWebhookJob(data, ctx, { resolve: opts().resolve, allowPrivate: opts().allowPrivate }),
        options: { batchSize: 1, pollingIntervalSeconds: 1 },
      },
    ],
  };
}

export const partnersModule: AppModule = createPartnersModule();
