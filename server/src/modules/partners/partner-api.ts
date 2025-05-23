// The partner API (public router, header x-api-key): bulk verify for any certificate on the platform, and the
// key's own organisation's certificate list. Mounted at `/` before the app's body parser, so every use() here is
// scoped to /api/partner/v1 and the router brings its own JSON parser (after auth and the rate limit).
import express, { type RequestHandler, type Router } from 'express';
import { z } from 'zod';
import { HttpError, type ModuleContext } from '../../contracts.js';
import { withTenant } from '../../db/tenant.js';
import { log, logError } from '../../log.js';
import { PUBLIC_ID } from '../../tokens.js';
import { CredentialError } from '../credentials/index.js';
import { buildVerifyAnswer, credentialMatchesRow, type CredentialCheck, type PublicRow, type VerifyAnswer } from '../verify/answer.js';
import { API_KEY, hashApiKey } from './keys.js';

export const PARTNER_BASE = '/api/partner/v1';
export const MAX_VERIFY_IDS = 1000;
export const PAGE_SIZE = 100;

export type BucketOptions = { capacity: number; refillPerSec: number };
/** CONTRACT P2: 20 at once, then 10 per second, per key. */
export const DEFAULT_BUCKET: BucketOptions = { capacity: 20, refillPerSec: 10 };

export type PartnerLocals = { keyId: string; tenantId: string };
const partnerOf = (res: express.Response): PartnerLocals => res.locals.partner as PartnerLocals;

/** Checks the key and takes one token, atomically, in Postgres (shared by every process). */
export function partnerAuth(ctx: ModuleContext, bucket: BucketOptions): RequestHandler {
  return async (req, res, next) => {
    const key = req.get('x-api-key');
    // A malformed key never reaches the database.
    // shortcut: unknown well-formed keys are not rate-limited (each costs one indexed lookup); add a per-IP limit
    // in front if guessing traffic shows up.
    if (!key || !API_KEY.test(key)) throw new HttpError(401, 'INVALID_API_KEY');
    let row: { key_id: string; tenant_id: string; allowed: boolean; retry_after_seconds: number } | undefined;
    try {
      const r = await ctx.pool.query('SELECT key_id, tenant_id, allowed, retry_after_seconds FROM api_key_take($1, $2, $3)', [
        hashApiKey(key),
        bucket.capacity,
        bucket.refillPerSec,
      ]);
      row = r.rows[0];
    } catch (err) {
      logError('partner: key check failed', err);
      throw new HttpError(503, 'UNAVAILABLE');
    }
    if (!row) throw new HttpError(401, 'INVALID_API_KEY');
    if (!row.allowed) {
      res.set('Retry-After', String(row.retry_after_seconds));
      throw new HttpError(429, 'RATE_LIMITED');
    }
    res.locals.partner = { keyId: row.key_id, tenantId: row.tenant_id } satisfies PartnerLocals;
    next();
  };
}

const VerifyBody = z.object({ ids: z.array(z.string().max(64)).min(1).max(MAX_VERIFY_IDS) });

export type VerifyResult = ({ publicId: string } & VerifyAnswer) | { publicId: string; status: 'NOT_FOUND' | 'MALFORMED' };

type StoredRow = PublicRow & { credentialJwt: string; certificateId: string | null };

const ListQuery = z.object({
  eventId: z.uuid().optional(),
  status: z.enum(['VALID', 'REVOKED', 'REPLACED']).optional(),
  cursor: z.string().max(200).optional(),
});
// Cursor = base64url JSON [issued_at as Postgres text (microseconds kept), certificate id].
const CursorAt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;
const Cursor = z.tuple([z.string().regex(CursorAt), z.uuid()]);
function decodeCursor(raw: string): [string, string] {
  try {
    const parsed = Cursor.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    if (parsed.success) return parsed.data;
  } catch {
    // falls through to 400
  }
  throw new HttpError(400, 'BAD_CURSOR');
}
const encodeCursor = (at: string, id: string) => Buffer.from(JSON.stringify([at, id]), 'utf8').toString('base64url');

export function createPartnerRouter(ctx: ModuleContext, opts: { bucket: BucketOptions; publicBaseUrl: string | null }): Router {
  const r = express.Router();
  r.use(PARTNER_BASE, (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.use(PARTNER_BASE, partnerAuth(ctx, opts.bucket), express.json({ limit: '100kb' }));

  /** Same data and fail-closed rules as public verify (W2's answer.ts): an outage is 503, never NOT_FOUND or INVALID. */
  r.post(`${PARTNER_BASE}/verify`, async (req, res) => {
    const body = VerifyBody.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'BAD_REQUEST');
    const ids = body.data.ids;
    const wanted = [...new Set(ids.filter((id) => PUBLIC_ID.test(id)))];
    let rows: StoredRow[] = [];
    if (wanted.length > 0) {
      try {
        const q = await ctx.pool.query<StoredRow>(
          `SELECT public_id AS "publicId", status, credential_jwt AS "credentialJwt", certificate_id AS "certificateId",
                  issuer_name AS "issuerName", issuer_kind AS "issuerKind", issuer_website AS "issuerWebsite", event_name AS "eventName",
                  role, holder_name AS "holderName", to_char(issued_on, 'YYYY-MM-DD') AS "issuedOn", replaced_by_public_id AS "replacedByPublicId"
             FROM public_credentials WHERE public_id = ANY ($1::text[])`,
          [wanted],
        );
        rows = q.rows;
      } catch (err) {
        logError('partner verify: cannot read public credentials', err);
        throw new HttpError(503, 'UNAVAILABLE');
      }
    }
    const answers = new Map<string, VerifyAnswer>();
    await Promise.all(
      rows.map(async (row) => {
        let check: CredentialCheck;
        try {
          const { payload } = await ctx.services.signer.verifyCredential(row.credentialJwt);
          check = credentialMatchesRow(payload, row);
        } catch (err) {
          if (!(err instanceof CredentialError)) {
            logError('partner verify: cannot check the signature', err, { certificateId: row.certificateId });
            throw new HttpError(503, 'UNAVAILABLE');
          }
          check = { ok: false, reason: `signature: ${err.code}` };
        }
        const { answer, problem } = buildVerifyAnswer(row, check);
        if (problem) log('warn', 'stored credential does not verify', { certificateId: row.certificateId, problem });
        answers.set(row.publicId, answer);
      }),
    );
    // One result per id asked, in the order asked (duplicates included).
    const results: VerifyResult[] = ids.map((publicId) => {
      if (!PUBLIC_ID.test(publicId)) return { publicId, status: 'MALFORMED' };
      const a = answers.get(publicId);
      return a ? { publicId, ...a } : { publicId, status: 'NOT_FOUND' };
    });
    res.json({ results });
  });

  /** The key's own organisation only (RLS through withTenant), newest first, 100 per page. */
  r.get(`${PARTNER_BASE}/certificates`, async (req, res) => {
    const q = ListQuery.safeParse(req.query);
    if (!q.success) throw new HttpError(400, 'BAD_REQUEST');
    const { eventId, status, cursor } = q.data;
    const [afterAt, afterId] = cursor ? decodeCursor(cursor) : [null, null];
    const rows = await withTenant(ctx.pool, partnerOf(res).tenantId, async (tx) => {
      const r2 = await tx.client.query<{
        id: string; public_id: string; event_id: string; event_name: string; role: string; status: string;
        holder_name: string; external_id: string | null; issued_at: Date; revoked_at: Date | null; cursor_at: string;
      }>(
        `SELECT c.id, c.public_id, c.event_id, e.name AS event_name, c.role, c.status, r.full_name AS holder_name, r.external_id,
                c.issued_at, c.revoked_at, c.issued_at::text AS cursor_at
           FROM certificates c JOIN recipients r ON r.id = c.recipient_id JOIN events e ON e.id = c.event_id
          WHERE ($1::uuid IS NULL OR c.event_id = $1)
            AND ($2::text IS NULL OR c.status = $2)
            AND ($3::timestamptz IS NULL OR (c.issued_at, c.id) < ($3::timestamptz, $4::uuid))
          ORDER BY c.issued_at DESC, c.id DESC
          LIMIT $5`,
        [eventId ?? null, status ?? null, afterAt, afterId, PAGE_SIZE + 1],
      );
      return r2.rows;
    });
    const page = rows.slice(0, PAGE_SIZE);
    const last = page[page.length - 1];
    res.json({
      items: page.map((c) => ({
        certificateId: c.id,
        publicId: c.public_id,
        eventId: c.event_id,
        eventName: c.event_name,
        role: c.role,
        status: c.status,
        holderName: c.holder_name,
        externalId: c.external_id,
        issuedAt: c.issued_at.toISOString(),
        revokedAt: c.revoked_at ? c.revoked_at.toISOString() : null,
        verifyUrl: opts.publicBaseUrl ? `${opts.publicBaseUrl}/v/${c.public_id}` : null,
      })),
      nextCursor: rows.length > PAGE_SIZE && last ? encodeCursor(last.cursor_at, last.id) : null,
    });
  });

  return r;
}
