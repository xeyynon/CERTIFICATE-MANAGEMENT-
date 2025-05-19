// Lane 1 / W2: auth (Better Auth, email + password) and tenancy (several organisations per user, DEC-014).
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { eq } from 'drizzle-orm';
import express, { type CookieOptions, type Response } from 'express';
import { z } from 'zod';
import type { AppModule, AuthContext, AuthGuard, MemberRole, ModuleContext } from '../../contracts.js';
import { HttpError, ORGANISATION_KINDS, authOf, tenantOf } from '../../contracts.js';
import { tenants } from '../../db/schema.js';
import { withTenant } from '../../db/tenant.js';
import { CLIENT_IP_HEADER, authFor } from './auth.js';
import { loadAuthConfig } from './config.js';
import { permissionRouter } from './permissions.js';

// shortcut: only a declared Content-Length is checked (chunked bodies are not counted); upgrade by
// putting a body-size limit on the reverse proxy before the first hosted launch.
const MAX_AUTH_BODY_BYTES = 16 * 1024;

/** The active organisation. Only a preference: the guard re-checks it against memberships on every request. */
export const ORG_COOKIE = 'cm_org';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORG_COOKIE_MAX_AGE_MS = 180 * 86_400_000;

/** The cm_org value from a Cookie header, or null when it is missing or not a UUID (never reaches SQL). */
export function orgFromCookie(header: string | undefined): string | null {
  for (const part of header?.split(';') ?? []) {
    const eqAt = part.indexOf('=');
    if (eqAt > 0 && part.slice(0, eqAt).trim() === ORG_COOKIE) {
      const value = part.slice(eqAt + 1).trim();
      return UUID.test(value) ? value : null;
    }
  }
  return null;
}

/**
 * Global guard for private routes: sets res.locals.auth (AuthContext) or answers 401, then applies the
 * permission table (permissions.ts): 403 FORBIDDEN when the member's role may not call the route.
 */
export function createAuthGuard(ctx: Omit<ModuleContext, 'services'>): AuthGuard {
  const auth = authFor(ctx.pool);
  const permit = permissionRouter();
  return async (req, res, next) => {
    const { headers, response } = await auth.api.getSession({ headers: fromNodeHeaders(req.headers), returnHeaders: true });
    if (!response) throw new HttpError(401, 'UNAUTHENTICATED');
    // getSession may extend the session; pass the refreshed cookie on.
    const refreshed = headers.getSetCookie();
    if (refreshed.length) res.append('Set-Cookie', refreshed);
    // The cookie's organisation if the user is a member of it, else their oldest membership, else none;
    // with the user's role in it (0011 active_membership).
    const r = await ctx.pool.query<{ tenant_id: string; role: MemberRole }>('SELECT tenant_id, role FROM active_membership($1, $2)', [
      response.user.id,
      orgFromCookie(req.headers.cookie),
    ]);
    const m = r.rows[0];
    const authCtx: AuthContext = { userId: response.user.id, email: response.user.email, tenantId: m?.tenant_id ?? null, memberRole: m?.role ?? null };
    res.locals.auth = authCtx;
    permit(req, res, next);
  };
}

// Blank optional text from a form means "none".
const blankToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v);
// https only (0002's CHECK is the backstop); the regex also refuses "HTTPS://", which the CHECK would.
const Website = z.preprocess(blankToNull, z.url({ protocol: /^https$/ }).regex(/^https:\/\//).max(200).nullable());
const ContactEmail = z.preprocess(blankToNull, z.email().max(254).nullable());
const Name = z.string().trim().min(1).max(200);
const Kind = z.enum(ORGANISATION_KINDS);

const CreateBody = z.object({ name: Name, kind: Kind, website: Website.optional(), contactEmail: ContactEmail.optional() });
const PatchBody = z
  .object({ name: Name.optional(), kind: Kind.optional(), website: Website.optional(), contactEmail: ContactEmail.optional() })
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'nothing to change' });

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpError(400, 'BAD_REQUEST', { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })) });
  }
  return parsed.data;
}

const profileColumns = { id: tenants.id, name: tenants.name, kind: tenants.kind, website: tenants.website, contactEmail: tenants.contactEmail };

/**
 * Returns a function that makes an organisation active (cm_org). Settings are read once, when a router is
 * built. Same rule as the session cookie: Secure when the site is served over https.
 */
export function orgActivator(): (res: Response, tenantId: string) => void {
  const cookie: CookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
    secure: loadAuthConfig().PUBLIC_BASE_URL.startsWith('https:'),
    path: '/',
    maxAge: ORG_COOKIE_MAX_AGE_MS,
  };
  return (res, tenantId) => void res.cookie(ORG_COOKIE, tenantId, cookie);
}

export const authModule: AppModule = {
  name: 'auth',

  // Better Auth's handler reads the raw body, so this router sits before the JSON parser (app.ts).
  publicRouter: (ctx) => {
    const handler = toNodeHandler(authFor(ctx.pool));
    const router = express.Router();
    router.all('/api/auth/{*rest}', (req, res) => {
      if (Number(req.headers['content-length'] ?? 0) > MAX_AUTH_BODY_BYTES) throw new HttpError(413, 'TOO_LARGE');
      if (req.ip) req.headers[CLIENT_IP_HEADER] = req.ip;
      else delete req.headers[CLIENT_IP_HEADER];
      return handler(req, res);
    });
    return router;
  },

  privateRouter: (ctx) => {
    const router = express.Router();
    const activateOrganisation = orgActivator();

    router.get('/me', async (_req, res) => {
      const auth = authOf(res);
      const u = await ctx.pool.query<{ id: string; email: string; name: string }>('SELECT id, email, name FROM "user" WHERE id = $1', [auth.userId]);
      const user = u.rows[0];
      if (!user) throw new HttpError(401, 'UNAUTHENTICATED');
      const profile = auth.tenantId
        ? ((await withTenant(ctx.pool, auth.tenantId, (tx) =>
            // Raw SQL: approvals_required (0011) is not in the lead's Drizzle schema.
            tx.client.query<{ id: string; name: string; kind: string; website: string | null; contactEmail: string | null; approvalsRequired: number }>(
              'SELECT id, name, kind, website, contact_email AS "contactEmail", approvals_required AS "approvalsRequired" FROM tenants',
            ),
          )).rows[0] ?? null)
        : null;
      const organisation = profile && { ...profile, memberRole: auth.memberRole };
      const orgs = await ctx.pool.query<{ id: string; name: string; kind: string }>(
        'SELECT id, name, kind FROM user_organisations($1) ORDER BY joined_at, id',
        [auth.userId],
      );
      res.json({ user, organisation, organisations: orgs.rows });
    });

    // A user may have several organisations; the new one becomes the active one.
    router.post('/organisations', async (req, res) => {
      const auth = authOf(res);
      const b = parseBody(CreateBody, req.body);
      const r = await ctx.pool.query<{ id: string }>('SELECT create_organisation($1, $2, $3, $4, $5) AS id', [
        b.name,
        b.kind,
        b.website ?? null,
        b.contactEmail ?? null,
        auth.userId,
      ]);
      const id = r.rows[0]!.id;
      activateOrganisation(res, id);
      res.status(201).json({ id, name: b.name, kind: b.kind });
    });

    // 404 for an id the user is not a member of, malformed or not: the same answer as an unknown id.
    router.post('/organisations/:id/activate', async (req, res) => {
      const auth = authOf(res);
      const id = String(req.params.id);
      if (!UUID.test(id)) throw new HttpError(404, 'NOT_FOUND');
      const r = await ctx.pool.query<{ tenant_id: string | null }>('SELECT membership_tenant($1, $2) AS tenant_id', [auth.userId, id]);
      if (r.rows[0]?.tenant_id !== id.toLowerCase()) throw new HttpError(404, 'NOT_FOUND');
      activateOrganisation(res, r.rows[0].tenant_id);
      res.status(204).end();
    });

    // The active organisation's profile (shown on verify pages and in new credentials).
    router.patch('/organisation', async (req, res) => {
      const auth = authOf(res);
      const tenantId = tenantOf(res);
      const patch = parseBody(PatchBody, req.body);
      const changed = Object.keys(patch).filter((k) => patch[k as keyof typeof patch] !== undefined);
      const updated = await withTenant(ctx.pool, tenantId, async (tx) => {
        const [row] = await tx.db.update(tenants).set(patch).where(eq(tenants.id, tenantId)).returning(profileColumns);
        if (!row) throw new HttpError(404, 'NOT_FOUND');
        // Field names only: the values (a contact e-mail) stay out of the audit log.
        await tx.client.query(
          "INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id, detail) VALUES ($1, $2, 'organisation.updated', 'tenant', $3, $4)",
          [tenantId, auth.userId, tenantId, JSON.stringify({ fields: changed })],
        );
        return row;
      });
      res.json(updated);
    });

    return router;
  },
};
