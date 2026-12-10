// Templates & storage (lane 4, wave-2 W3). Upload converts the background once (image.ts), layouts are
// validated (layout.ts), backgrounds live in storage.ts. A version used by any batch is never changed.
import { Router, type RequestHandler } from 'express';
import multer from 'multer';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { authOf, HttpError, tenantOf, type AppModule, type LAYOUT_TEXT_KEYS, type TemplateReader, type TemplateVersion } from '../../contracts.js';
import { auditLog, templates, templateVersions } from '../../db/schema.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { convertBackground, MAX_UPLOAD_BYTES } from './image.js';
import { defaultLayout, isTextKey, parseLayout } from './layout.js';
import { deleteObject, getObject, newBackgroundKey, putObject } from './storage.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A malformed id is answered like an unknown one (and never reaches Postgres as an invalid uuid). */
function idParam(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new HttpError(404, 'NOT_FOUND');
  return value;
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new HttpError(422, 'INVALID_INPUT', { issues: r.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })) });
  return r.data;
}

async function getVersion(tx: Tx, templateVersionId: string): Promise<TemplateVersion> {
  const id = idParam(templateVersionId);
  const [row] = await tx.db.select().from(templateVersions).where(eq(templateVersions.id, id));
  if (!row) throw new HttpError(404, 'NOT_FOUND');
  return {
    id: row.id,
    templateId: row.templateId,
    version: row.version,
    pageWidthPt: row.pageWidthPt,
    pageHeightPt: row.pageHeightPt,
    layout: row.layout,
    backgroundKey: row.backgroundKey,
  };
}

export function createTemplateReader(): TemplateReader {
  return { getVersion, readBackground: getObject };
}

// ---------- Upload ----------

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 4, fieldSize: 2_000, parts: 5 },
}).single('file');

/** Multer and malformed-multipart errors carry no HTTP status; give each a clear code. */
const receiveUpload: RequestHandler = (req, res, next) => {
  upload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return next(new HttpError(413, 'FILE_TOO_LARGE', { maxBytes: MAX_UPLOAD_BYTES }));
    const reason = err instanceof multer.MulterError ? err.code : 'MALFORMED_MULTIPART';
    next(new HttpError(422, 'INVALID_UPLOAD', { reason }));
  });
};

const NAME_MAX = 200;
/** Optional role tag ("Winner", "Participant", ...). A blank form field means none. */
const DefaultRole = z
  .string()
  .trim()
  .max(80)
  .optional()
  .transform((v) => v || null);
const CreateBody = z.object({ name: z.string().trim().min(1).max(NAME_MAX), defaultRole: DefaultRole });
const CopyBody = z.strictObject({});
const ListQuery = z.object({
  cursor: z.string().regex(UUID).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const LayoutBody = z.strictObject({ layout: z.unknown() });
const PreviewBody = z.strictObject({
  values: z
    .record(z.string().max(80).refine(isTextKey), z.string().max(500))
    .refine((v) => Object.keys(v).length <= 40)
    .optional(),
});

const audit = (tx: Tx, tenantId: string, actor: string, action: string, subjectId: string, detail: Record<string, unknown>) =>
  tx.db.insert(auditLog).values({ tenantId, actor, action, subjectType: 'template', subjectId, detail });

/** `9 December 2026`, as the issued_on value is formatted (CONTRACT). */
const formatIssuedOn = (d: Date) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);

/** Preview only: 22 characters like a real public id, so a scanned preview QR answers "not found". */
const PREVIEW_PUBLIC_ID = 'PREVIEW_NOT_A_REAL_ID0';

/** Sample values for every layout key (labelled as samples in the UI); the issuer is the tenant's real name. */
function sampleValues(issuerName: string): Record<(typeof LAYOUT_TEXT_KEYS)[number], string> {
  return {
    'recipient.full_name': 'கார்த்திகேயன் சுப்பிரமணியம்',
    role: 'Winner',
    'event.name': 'Sample event name',
    'event.dates': '6–11 October 2026',
    'issuer.name': issuerName,
    issued_on: formatIssuedOn(new Date()),
    'certificate.public_id': PREVIEW_PUBLIC_ID,
  };
}

/** "Copy of <name>", cut to the name limit by code points (never half a surrogate pair). */
const copyName = (name: string) => [...`Copy of ${name}`].slice(0, NAME_MAX).join('');

function publicBase(): { url: string; host: string } {
  const raw = process.env.PUBLIC_BASE_URL;
  if (!raw || !URL.canParse(raw)) throw new HttpError(503, 'PUBLIC_BASE_URL_NOT_SET');
  return { url: raw.replace(/\/+$/, ''), host: new URL(raw).host };
}

export const templatesModule: AppModule = {
  name: 'templates',
  privateRouter: (ctx) => {
    const r = Router();
    const { pool } = ctx;

    r.get('/templates', async (req, res) => {
      const tenantId = tenantOf(res);
      const q = parse(ListQuery, req.query);
      const out = await withTenant(pool, tenantId, async (tx) => {
        const rows = await tx.db
          .select({ id: templates.id, name: templates.name, defaultRole: templates.defaultRole, createdAt: templates.createdAt })
          .from(templates)
          .where(
            and(
              isNull(templates.archivedAt),
              // Keyset on (created_at, id) read from the cursor row itself: no microseconds lost to a JS Date.
              q.cursor ? sql`(${templates.createdAt}, ${templates.id}) < (SELECT t.created_at, t.id FROM templates t WHERE t.id = ${q.cursor})` : undefined,
            ),
          )
          .orderBy(desc(templates.createdAt), desc(templates.id))
          .limit(q.limit + 1);
        const page = rows.slice(0, q.limit);
        const ids = page.map((t) => t.id);
        const versions = ids.length
          ? await tx.db
              .selectDistinctOn([templateVersions.templateId], { id: templateVersions.id, templateId: templateVersions.templateId, version: templateVersions.version })
              .from(templateVersions)
              .where(inArray(templateVersions.templateId, ids))
              .orderBy(templateVersions.templateId, desc(templateVersions.version))
          : [];
        const latest = new Map(versions.map((v) => [v.templateId, { id: v.id, version: v.version }]));
        return {
          items: page.map((t) => ({ ...t, latestVersion: latest.get(t.id) ?? null })),
          nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
        };
      });
      res.json(out);
    });

    r.post('/templates', receiveUpload, async (req, res) => {
      const tenantId = tenantOf(res);
      const { userId } = authOf(res);
      const { name, defaultRole } = parse(CreateBody, req.body ?? {});
      if (!req.file) throw new HttpError(422, 'FILE_REQUIRED');
      // Converted outside the transaction (CPU work; no connection held meanwhile).
      const bg = await convertBackground(req.file.buffer);
      const key = newBackgroundKey(tenantId);
      // File first, row second: a committed row never points at a missing file.
      await putObject(key, bg.jpeg);
      try {
        const created = await withTenant(pool, tenantId, async (tx) => {
          const [t] = await tx.db
            .insert(templates)
            .values({ tenantId, name, defaultRole })
            .returning({ id: templates.id, name: templates.name, defaultRole: templates.defaultRole });
          const [v] = await tx.db
            .insert(templateVersions)
            .values({
              tenantId,
              templateId: t!.id,
              version: 1,
              backgroundKey: key,
              backgroundSha256: bg.sha256,
              pageWidthPt: bg.widthPt,
              pageHeightPt: bg.heightPt,
              layout: defaultLayout(bg.widthPt, bg.heightPt),
            })
            .returning({ id: templateVersions.id });
          await audit(tx, tenantId, userId, 'template.created', t!.id, { versionId: v!.id, version: 1, backgroundSha256: bg.sha256 });
          return { id: t!.id, name: t!.name, defaultRole: t!.defaultRole, version: 1, versionId: v!.id, pageWidthPt: bg.widthPt, pageHeightPt: bg.heightPt };
        });
        res.status(201).json(created);
      } catch (err) {
        await deleteObject(key).catch(() => {});
        throw err;
      }
    });

    r.get('/templates/:id', async (req, res) => {
      const tenantId = tenantOf(res);
      const id = idParam(req.params.id);
      const out = await withTenant(pool, tenantId, async (tx) => {
        const [t] = await tx.db.select().from(templates).where(eq(templates.id, id));
        if (!t) throw new HttpError(404, 'NOT_FOUND');
        const [v] = await tx.db.select().from(templateVersions).where(eq(templateVersions.templateId, id)).orderBy(desc(templateVersions.version)).limit(1);
        if (!v) throw new HttpError(404, 'NOT_FOUND');
        const used = await tx.client.query<{ used: boolean }>('SELECT EXISTS (SELECT 1 FROM batches WHERE template_version_id = $1) AS used', [v.id]);
        return {
          id: t.id,
          name: t.name,
          defaultRole: t.defaultRole,
          createdAt: t.createdAt,
          latestVersion: {
            id: v.id,
            version: v.version,
            pageWidthPt: v.pageWidthPt,
            pageHeightPt: v.pageHeightPt,
            layout: v.layout,
            backgroundSha256: v.backgroundSha256,
            createdAt: v.createdAt,
            usedByBatches: used.rows[0]!.used,
          },
        };
      });
      res.json(out);
    });

    r.put('/templates/:id/layout', async (req, res) => {
      const tenantId = tenantOf(res);
      const { userId } = authOf(res);
      const id = idParam(req.params.id);
      const body = parse(LayoutBody, req.body ?? {});
      const out = await withTenant(pool, tenantId, async (tx) => {
        // Locks: the template row serialises layout saves. FOR UPDATE on the current version row, taken
        // before the "used?" check, conflicts with both the FOR SHARE a batch create holds while it checks
        // the sheet's columns against this layout and the key-share lock of its batch insert. So either the
        // batch commits first (we wait, then see it as used and add a new version) or we commit first (it
        // waits, then reads the new layout). Tested in templates.test.ts ("layout save waits ...").
        const t = await tx.client.query('SELECT id FROM templates WHERE id = $1 FOR UPDATE', [id]);
        if (!t.rowCount) throw new HttpError(404, 'NOT_FOUND');
        const v = await tx.client.query<{ id: string; version: number; background_key: string; background_sha256: string; page_width_pt: string; page_height_pt: string }>(
          'SELECT id, version, background_key, background_sha256, page_width_pt, page_height_pt FROM template_versions WHERE template_id = $1 ORDER BY version DESC LIMIT 1 FOR UPDATE',
          [id],
        );
        const cur = v.rows[0];
        if (!cur) throw new HttpError(404, 'NOT_FOUND');
        const page = { widthPt: Number(cur.page_width_pt), heightPt: Number(cur.page_height_pt) };
        const layout = parseLayout(body.layout, page);
        const used = await tx.client.query<{ used: boolean }>('SELECT EXISTS (SELECT 1 FROM batches WHERE template_version_id = $1) AS used', [cur.id]);
        let versionId = cur.id;
        let version = cur.version;
        const newVersion = used.rows[0]!.used;
        if (newVersion) {
          version = cur.version + 1;
          const [nv] = await tx.db
            .insert(templateVersions)
            .values({
              tenantId,
              templateId: id,
              version,
              backgroundKey: cur.background_key,
              backgroundSha256: cur.background_sha256,
              pageWidthPt: page.widthPt,
              pageHeightPt: page.heightPt,
              layout,
            })
            .returning({ id: templateVersions.id });
          versionId = nv!.id;
        } else {
          await tx.db.update(templateVersions).set({ layout }).where(eq(templateVersions.id, cur.id));
        }
        await audit(tx, tenantId, userId, 'template.layout_saved', id, { versionId, version, newVersion });
        return { templateId: id, versionId, version, newVersion };
      });
      res.json(out);
    });

    // Copy: a new template (version 1) with the source's latest layout, page size and role tag. The
    // background file is shared, not copied: a version's background key is immutable and nothing deletes
    // committed backgrounds, so both templates can point at one file (no second 1-2 MB file, no file write
    // outside the transaction). shortcut: shared background keys; a future delete must check that no other
    // template_versions row uses the key before removing the file.
    r.post('/templates/:id/copy', async (req, res) => {
      const tenantId = tenantOf(res);
      const { userId } = authOf(res);
      const id = idParam(req.params.id);
      parse(CopyBody, req.body ?? {});
      const out = await withTenant(pool, tenantId, async (tx) => {
        const [t] = await tx.db.select().from(templates).where(eq(templates.id, id));
        if (!t) throw new HttpError(404, 'NOT_FOUND');
        const [v] = await tx.db.select().from(templateVersions).where(eq(templateVersions.templateId, id)).orderBy(desc(templateVersions.version)).limit(1);
        if (!v) throw new HttpError(404, 'NOT_FOUND');
        const [c] = await tx.db
          .insert(templates)
          .values({ tenantId, name: copyName(t.name), defaultRole: t.defaultRole })
          .returning({ id: templates.id, name: templates.name, defaultRole: templates.defaultRole });
        const [cv] = await tx.db
          .insert(templateVersions)
          .values({
            tenantId,
            templateId: c!.id,
            version: 1,
            backgroundKey: v.backgroundKey,
            backgroundSha256: v.backgroundSha256,
            pageWidthPt: v.pageWidthPt,
            pageHeightPt: v.pageHeightPt,
            layout: v.layout,
          })
          .returning({ id: templateVersions.id });
        await audit(tx, tenantId, userId, 'template.copied', c!.id, { sourceTemplateId: t.id, sourceVersionId: v.id, versionId: cv!.id });
        return { id: c!.id, name: c!.name, defaultRole: c!.defaultRole, version: 1, versionId: cv!.id, pageWidthPt: v.pageWidthPt, pageHeightPt: v.pageHeightPt };
      });
      res.status(201).json(out);
    });

    r.get('/template-versions/:id/background', async (req, res) => {
      const tenantId = tenantOf(res);
      const v = await withTenant(pool, tenantId, (tx) => getVersion(tx, String(req.params.id)));
      const jpeg = await getObject(v.backgroundKey);
      // A version's background never changes (new background = new key), so the browser may keep it.
      res.set('Cache-Control', 'private, max-age=86400').type('image/jpeg').send(jpeg);
    });

    r.post('/template-versions/:id/preview', async (req, res) => {
      const tenantId = tenantOf(res);
      const body = parse(PreviewBody, req.body ?? {});
      const base = publicBase();
      const { v, issuerName } = await withTenant(pool, tenantId, async (tx) => {
        const version = await getVersion(tx, String(req.params.id));
        const t = await tx.client.query<{ name: string }>('SELECT name FROM tenants WHERE id = app_current_tenant()');
        return { v: version, issuerName: t.rows[0]?.name ?? '' };
      });
      // Sample values (labelled as such in the UI); any value the caller sends replaces its sample.
      const values: Record<string, string> = sampleValues(issuerName);
      for (const f of v.layout.fields) if (f.key.startsWith('fields.')) values[f.key] = `[${f.key.slice('fields.'.length)}]`;
      Object.assign(values, body.values);
      // Rendered outside the transaction: no connection held during CPU work.
      const pdf = await ctx.services.renderer.renderPdf({
        pageWidthPt: v.pageWidthPt,
        pageHeightPt: v.pageHeightPt,
        backgroundJpeg: await getObject(v.backgroundKey),
        layout: v.layout,
        values,
        verifyUrl: `${base.url}/v/${PREVIEW_PUBLIC_ID}`,
        verifyDomain: base.host,
      });
      res.set('Cache-Control', 'no-store').type('application/pdf').send(pdf);
    });

    return r;
  },
};
