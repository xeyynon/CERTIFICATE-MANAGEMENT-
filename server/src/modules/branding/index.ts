// Phase 3, lane S3: organisation branding. A logo and a colour, shown on the public verify and holder pages
// and in certificate e-mails. Owner-only writes (auth/permissions.ts); a public brand answer per certificate.
import express, { type RequestHandler, type Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authOf, HttpError, tenantOf, type AppModule, type ModuleContext } from '../../contracts.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { logError } from '../../log.js';
import { PUBLIC_ID } from '../../tokens.js';
import { ipRateLimit } from '../verify/rate-limit.js';
import { textColorFor } from './color.js';
import { convertLogo, deleteLogo, getLogo, LOGO_KEY, MAX_LOGO_BYTES, newLogoKey, putLogo } from './logo.js';

export { textColorFor } from './color.js';

/** Where a stored logo is served. Relative here; e-mails prefix PUBLIC_BASE_URL. */
export const logoPath = (logoKey: string) => `/api/public/logos/${logoKey}`;

export type Brand = { name: string; color: string | null; textColor: string | null; logoUrl: string | null };

type Row = { name: string; brand_color: string | null; logo_key: string | null };

function brandOf(row: Row): Brand {
  return {
    name: row.name,
    color: row.brand_color,
    textColor: row.brand_color ? textColorFor(row.brand_color).textColor : null,
    logoUrl: row.logo_key ? logoPath(row.logo_key) : null,
  };
}

async function readBrand(tx: Tx): Promise<Brand> {
  // RLS limits `tenants` to the transaction's tenant: one row.
  const r = await tx.client.query<Row>('SELECT name, brand_color, logo_key FROM tenants');
  if (!r.rows[0]) throw new HttpError(404, 'NOT_FOUND');
  return brandOf(r.rows[0]);
}

function audit(tx: Tx, tenantId: string, actor: string, action: string, fields: string[]) {
  return tx.client.query(
    `INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id, detail) VALUES ($1, $2, $3, 'tenant', $4, $5)`,
    [tenantId, actor, action, tenantId, JSON.stringify({ fields })],
  );
}

/** Deletes a replaced or removed logo after its commit; a failure leaves an orphan file, never a broken logo. */
async function dropFile(key: string | null) {
  if (!key) return;
  await deleteLogo(key).catch((err: unknown) => logError('branding: could not delete a replaced logo', err));
}

const Color = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/)
  .transform((c) => c.toLowerCase());
/** `color: null` clears the colour, `logo: null` removes the logo; a logo is set only by upload. */
const PatchBody = z
  .strictObject({ color: Color.nullable().optional(), logo: z.null().optional() })
  .refine((b) => b.color !== undefined || b.logo !== undefined, { message: 'nothing to change' });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_LOGO_BYTES, files: 1, fields: 0, parts: 1 } }).single('file');
const receiveUpload: RequestHandler = (req, res, next) => {
  upload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return next(new HttpError(413, 'FILE_TOO_LARGE', { maxBytes: MAX_LOGO_BYTES }));
    next(new HttpError(422, 'INVALID_UPLOAD', { reason: err instanceof multer.MulterError ? err.code : 'MALFORMED_MULTIPART' }));
  });
};

function privateRouter(ctx: ModuleContext): Router {
  const r = express.Router();

  // Every member may see the branding (Settings shows it read-only to issuers and approvers).
  r.get('/organisation/branding', async (_req, res) => {
    res.json(await withTenant(ctx.pool, tenantOf(res), readBrand));
  });

  r.patch('/organisation/branding', async (req, res) => {
    const tenantId = tenantOf(res);
    const parsed = PatchBody.safeParse(req.body ?? {});
    if (!parsed.success) throw new HttpError(400, 'BAD_REQUEST', { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })) });
    const b = parsed.data;
    if (b.color) {
      const { textColor, best } = textColorFor(b.color);
      // Neither white nor the dark ink reaches 4.5:1 on it: refuse rather than show unreadable text.
      if (!textColor) throw new HttpError(422, 'COLOR_LOW_CONTRAST', { best, minimum: 4.5 });
    }
    let removed: string | null = null;
    const brand = await withTenant(ctx.pool, tenantId, async (tx) => {
      const cur = await tx.client.query<{ logo_key: string | null }>('SELECT logo_key FROM tenants FOR UPDATE');
      if (b.logo === null) removed = cur.rows[0]?.logo_key ?? null;
      await tx.client.query(
        `UPDATE tenants SET brand_color = CASE WHEN $1 THEN $2 ELSE brand_color END,
                            logo_key    = CASE WHEN $3 THEN NULL ELSE logo_key END`,
        [b.color !== undefined, b.color ?? null, b.logo === null],
      );
      await audit(tx, tenantId, authOf(res).userId, 'organisation.branding_updated', Object.keys(b));
      return readBrand(tx);
    });
    await dropFile(removed);
    res.json(brand);
  });

  r.post('/organisation/logo', receiveUpload, async (req, res) => {
    const tenantId = tenantOf(res);
    const file = (req as express.Request & { file?: Express.Multer.File }).file;
    if (!file) throw new HttpError(422, 'FILE_REQUIRED', { field: 'file' });
    const { png } = await convertLogo(file.buffer);
    const key = newLogoKey();
    await putLogo(key, png);
    let replaced: string | null = null;
    try {
      const brand = await withTenant(ctx.pool, tenantId, async (tx) => {
        const cur = await tx.client.query<{ logo_key: string | null }>('SELECT logo_key FROM tenants FOR UPDATE');
        replaced = cur.rows[0]?.logo_key ?? null;
        await tx.client.query('UPDATE tenants SET logo_key = $1', [key]);
        await audit(tx, tenantId, authOf(res).userId, 'organisation.logo_uploaded', ['logo']);
        return readBrand(tx);
      });
      await dropFile(replaced);
      res.status(201).json(brand);
    } catch (err) {
      await dropFile(key);
      throw err;
    }
  });

  return r;
}

/** 20 at once, then one every 2 s per IP: one call per verify or holder page view. */
const BRAND_RATE_LIMIT = { capacity: 20, refillPerSec: 0.5, maxKeys: 10_000 };

function publicRouter(ctx: ModuleContext): Router {
  const r = express.Router();
  const limit = ipRateLimit(BRAND_RATE_LIMIT);

  // The issuing organisation's current brand for one certificate, whatever its status (the page decides).
  r.get('/api/public/brand/:publicId', limit, async (req, res) => {
    res.set('X-Robots-Tag', 'noindex');
    res.set('Cache-Control', 'no-store');
    const publicId = String(req.params.publicId);
    if (!PUBLIC_ID.test(publicId)) throw new HttpError(404, 'NOT_FOUND');
    // public_credentials is not tenant-scoped; tenants is, so the brand is read inside that tenant.
    const c = await ctx.pool.query<{ tenant_id: string | null }>('SELECT tenant_id FROM public_credentials WHERE public_id = $1', [publicId]);
    const tenantId = c.rows[0]?.tenant_id;
    if (!tenantId) throw new HttpError(404, 'NOT_FOUND');
    res.json(await withTenant(ctx.pool, tenantId, readBrand));
  });

  // Logo bytes. Names are random and a replaced logo is deleted, so a name never changes content: cache for a year.
  r.get('/api/public/logos/:file', async (req, res) => {
    const key = String(req.params.file);
    if (!LOGO_KEY.test(key)) throw new HttpError(404, 'NOT_FOUND');
    let png: Buffer;
    try {
      png = await getLogo(key);
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') throw new HttpError(404, 'NOT_FOUND');
      throw err;
    }
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.send(png);
  });

  return r;
}

export const brandingModule: AppModule = { name: 'branding', privateRouter, publicRouter };
