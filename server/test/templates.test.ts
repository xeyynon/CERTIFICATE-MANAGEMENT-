// Templates route + database tests (lane 4, wave-2 W3): upload, role tag, copy, layout versions and the
// layout-save lock, background, preview, reader, tenant isolation.
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { LAYOUT_TEXT_KEYS, type AuthGuard, type RenderInput, type Services, type TemplateLayout } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { createTemplateReader, templatesModule } from '../src/modules/templates/index.js';
import { urls } from './db-urls.js';

let owner: pg.Client;
let pool: Pool;
let storageDir: string;
let tenantA: string;
let tenantB: string;
const renderCalls: RenderInput[] = [];
const FAKE_PDF = Buffer.from('%PDF-1.7 fake renderer output');

const notUsed = () => {
  throw new Error('not used by lane 4');
};
const services: Services = {
  signer: { issueCredential: notUsed, signCredential: notUsed, verifyCredential: notUsed },
  status: { allocate: notUsed, setRevoked: notUsed, schedulePublish: notUsed },
  templates: createTemplateReader(),
  renderer: {
    renderPdf: async (input) => {
      renderCalls.push(input);
      return FAKE_PDF;
    },
  },
  delivery: { enqueueCertificateEmail: notUsed },
  webhooks: { emit: async () => {} },
  staticPublish: { scheduleCertificate: async () => {}, scheduleStatusList: async () => {} },
};

// Test guard: the tenant and user come from headers (lane 1 provides the real guard).
const guard: AuthGuard = (req, res, next) => {
  res.locals.auth = { userId: req.get('x-test-user') ?? 'user-1', email: 'test@example.com', tenantId: req.get('x-test-tenant') ?? null };
  next();
};

let app: ReturnType<typeof createApp>;
const as = (tenant: string) => ({
  get: (url: string) => request(app).get(url).set('x-test-tenant', tenant),
  put: (url: string) => request(app).put(url).set('x-test-tenant', tenant),
  post: (url: string) => request(app).post(url).set('x-test-tenant', tenant),
});

const pngWithAlpha = () => sharp({ create: { width: 1200, height: 848, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();

type Created = { id: string; name: string; defaultRole: string | null; version: number; versionId: string; pageWidthPt: number; pageHeightPt: number };
async function upload(tenant: string, name = 'Workshop certificate', defaultRole?: string) {
  const req = as(tenant).post('/api/templates').field('name', name);
  if (defaultRole !== undefined) req.field('defaultRole', defaultRole);
  const res = await req.attach('file', await pngWithAlpha(), { filename: 'cert.png', contentType: 'image/png' });
  expect(res.status).toBe(201);
  return res.body as Created;
}

async function storedFiles(): Promise<string[]> {
  const out: string[] = [];
  for (const d of await readdir(storageDir)) for (const f of await readdir(path.join(storageDir, d))) out.push(`${d}/${f}`);
  return out;
}

const INSERT_EVENT = "INSERT INTO events (tenant_id, name, kind) VALUES ($1, 'Hackathon 2026', 'hackathon') RETURNING id";
const INSERT_BATCH = "INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, row_count, created_by) VALUES ($1, $2, $3, 'Winner', 'Batch', 0, 'user-1')";

async function addBatch(tenant: string, templateVersionId: string) {
  await withTenant(pool, tenant, async (tx) => {
    const e = await tx.client.query<{ id: string }>(INSERT_EVENT, [tenant]);
    await tx.client.query(INSERT_BATCH, [tenant, e.rows[0]!.id, templateVersionId]);
  });
}

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), 'cm-w3-'));
  process.env.STORAGE_DIR = storageDir;
  process.env.PUBLIC_BASE_URL = 'https://verify.example.com/';
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  pool = createPool(urls.app, 'cm-test-w3');
  const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Synthetic Institute A'), ('Synthetic Institute B') RETURNING id");
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
  app = createApp({ role: 'web', pool, modules: [templatesModule], services, authGuard: guard });
});

afterAll(async () => {
  await owner?.end();
  await pool?.end();
  await rm(storageDir, { recursive: true, force: true });
});

describe('POST /api/templates', () => {
  it('converts a PNG with alpha to a JPEG once, stores it under a server-made key and answers 201', async () => {
    const res = await as(tenantA)
      .post('/api/templates')
      .field('name', 'Annual award')
      .attach('file', await pngWithAlpha(), { filename: '../../../evil name.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Annual award', version: 1, pageWidthPt: 842, pageHeightPt: 595 });
    const row = await owner.query('SELECT background_key, background_sha256 FROM template_versions WHERE id = $1', [res.body.versionId]);
    const { background_key: key, background_sha256: sha } = row.rows[0];
    expect(key).toMatch(new RegExp(`^${tenantA}/[0-9a-f-]{36}\\.jpg$`));
    expect(key).not.toContain('evil');
    const bytes = await readFile(path.join(storageDir, ...key.split('/')));
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect(sha).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect((await sharp(bytes).metadata()).hasAlpha).toBe(false);
  });

  it('starts with the default layout: name centred, role, event, date, QR bottom-right, verify domain shown', async () => {
    const t = await upload(tenantA);
    const res = await as(tenantA).get(`/api/templates/${t.id}`);
    expect(res.status).toBe(200);
    const layout = res.body.latestVersion.layout as TemplateLayout;
    expect(layout.showVerifyDomain).toBe(true);
    expect(layout.fields.map((f) => f.key)).toEqual(['recipient.full_name', 'role', 'event.name', 'issued_on', 'qr']);
    expect(res.body.latestVersion).toMatchObject({ id: t.versionId, version: 1, pageWidthPt: 842, pageHeightPt: 595, usedByBatches: false });
  });

  it.each([
    ['SVG named .png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['PDF named .png', Buffer.from('%PDF-1.4\n%%EOF\n')],
    ['GIF named .png', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1')],
  ])('refuses a %s with 422 UNSUPPORTED_FILE_TYPE and saves nothing', async (_n, bytes) => {
    const before = await storedFiles();
    const count = await owner.query('SELECT count(*)::int AS n FROM templates');
    const res = await as(tenantA).post('/api/templates').field('name', 'x').attach('file', bytes, { filename: 'x.png', contentType: 'image/png' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'UNSUPPORTED_FILE_TYPE', detail: { accepted: ['image/png', 'image/jpeg'] } });
    expect(await storedFiles()).toEqual(before);
    expect((await owner.query('SELECT count(*)::int AS n FROM templates')).rows[0].n).toBe(count.rows[0].n);
  });

  it('refuses a file over 10 MB with 413 FILE_TOO_LARGE', async () => {
    const big = Buffer.alloc(10 * 1024 * 1024 + 1);
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const res = await as(tenantA).post('/api/templates').field('name', 'x').attach('file', big, { filename: 'x.png', contentType: 'image/png' });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('FILE_TOO_LARGE');
  });

  it('refuses two files with 422 INVALID_UPLOAD', async () => {
    const png = await pngWithAlpha();
    const res = await as(tenantA)
      .post('/api/templates')
      .field('name', 'x')
      .attach('file', png, { filename: 'a.png', contentType: 'image/png' })
      .attach('file', png, { filename: 'b.png', contentType: 'image/png' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'INVALID_UPLOAD', detail: { reason: 'LIMIT_FILE_COUNT' } });
  });

  it('refuses a missing file (422 FILE_REQUIRED) and a blank name (422 INVALID_INPUT)', async () => {
    const noFile = await as(tenantA).post('/api/templates').field('name', 'x');
    expect(noFile.status).toBe(422);
    expect(noFile.body.error).toBe('FILE_REQUIRED');
    const blank = await as(tenantA).post('/api/templates').field('name', '   ').attach('file', await pngWithAlpha(), 'a.png');
    expect(blank.status).toBe(422);
    expect(blank.body).toMatchObject({ error: 'INVALID_INPUT', detail: { issues: [{ path: 'name' }] } });
  });

  it('writes a template.created audit entry with ids only', async () => {
    const t = await upload(tenantA, 'प्रिया शर्मा workshop');
    const r = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'template.created' AND subject_id = $1", [t.id]);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].actor).toBe('user-1');
    expect(Object.keys(r.rows[0].detail).sort()).toEqual(['backgroundSha256', 'version', 'versionId']);
  });

  it('a user without an organisation gets 403 NO_ORGANISATION', async () => {
    const res = await request(app).get('/api/templates');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('NO_ORGANISATION');
  });
});

describe('role tag (templates.default_role)', () => {
  it('stores an optional default role and answers it on create, list and get', async () => {
    const tenant = (await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Synthetic Role Club') RETURNING id")).rows[0]!.id;
    const winner = await upload(tenant, 'Winners', '  Winner ');
    const tamil = await upload(tenant, 'Tamil role', 'வெற்றியாளர்');
    const none = await upload(tenant, 'No role');
    const blank = await upload(tenant, 'Blank role', '   ');
    expect([winner.defaultRole, tamil.defaultRole, none.defaultRole, blank.defaultRole]).toEqual(['Winner', 'வெற்றியாளர்', null, null]);
    const list = await as(tenant).get('/api/templates');
    expect(Object.fromEntries(list.body.items.map((i: { name: string; defaultRole: string | null }) => [i.name, i.defaultRole]))).toEqual({
      Winners: 'Winner',
      'Tamil role': 'வெற்றியாளர்',
      'No role': null,
      'Blank role': null,
    });
    expect((await as(tenant).get(`/api/templates/${winner.id}`)).body.defaultRole).toBe('Winner');
    expect((await as(tenant).get(`/api/templates/${none.id}`)).body.defaultRole).toBeNull();
  });

  it('refuses a default role over 80 characters with 422 INVALID_INPUT and saves nothing', async () => {
    const count = async () => (await owner.query('SELECT count(*)::int AS n FROM templates')).rows[0].n as number;
    const before = await count();
    const res = await as(tenantA).post('/api/templates').field('name', 'x').field('defaultRole', 'R'.repeat(81)).attach('file', await pngWithAlpha(), 'a.png');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'INVALID_INPUT', detail: { issues: [{ path: 'defaultRole' }] } });
    expect(await count()).toBe(before);
    expect((await upload(tenantA, 'x', 'R'.repeat(80))).defaultRole).toBe('R'.repeat(80));
  });
});

describe('POST /api/templates/:id/copy', () => {
  it('makes a new template "Copy of ..." at version 1 with the latest layout, page size, role tag and the same background file', async () => {
    const src = await upload(tenantA, 'Hackathon winners', 'Winner');
    await addBatch(tenantA, src.versionId); // v1 used, so the next save makes v2
    const layout: TemplateLayout = {
      version: 1,
      showVerifyDomain: false,
      fields: [{ key: 'event.dates', kind: 'text', x: 100, y: 300, width: 400, align: 'left', fontSize: 14, color: '#112233', font: 'sans' }],
    };
    const v2 = await as(tenantA).put(`/api/templates/${src.id}/layout`).send({ layout });
    expect(v2.body).toMatchObject({ version: 2, newVersion: true });
    const filesBefore = await storedFiles();

    const res = await as(tenantA).post(`/api/templates/${src.id}/copy`).set('x-test-user', 'user-9').send({});
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Copy of Hackathon winners', defaultRole: 'Winner', version: 1, pageWidthPt: 842, pageHeightPt: 595 });
    expect(res.body.id).not.toBe(src.id);

    const got = await as(tenantA).get(`/api/templates/${res.body.id}`);
    expect(got.body).toMatchObject({ name: 'Copy of Hackathon winners', defaultRole: 'Winner', latestVersion: { id: res.body.versionId, version: 1, layout, usedByBatches: false } });
    const rows = await owner.query('SELECT id, background_key, background_sha256 FROM template_versions WHERE id = ANY($1) ORDER BY version DESC', [[v2.body.versionId, res.body.versionId]]);
    expect(rows.rows[0].background_key).toBe(rows.rows[1].background_key);
    expect(rows.rows[0].background_sha256).toBe(rows.rows[1].background_sha256);
    expect(await storedFiles()).toEqual(filesBefore); // shared, not duplicated
    expect((await as(tenantA).get(`/api/template-versions/${res.body.versionId}/background`)).status).toBe(200);

    const audit = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'template.copied' AND subject_id = $1", [res.body.id]);
    expect(audit.rows).toEqual([{ actor: 'user-9', detail: { sourceTemplateId: src.id, sourceVersionId: v2.body.versionId, versionId: res.body.versionId } }]);
  });

  it('a layout saved on the copy leaves the source unchanged', async () => {
    const src = await upload(tenantA, 'Participants');
    const copy = (await as(tenantA).post(`/api/templates/${src.id}/copy`)).body;
    const before = (await owner.query('SELECT layout FROM template_versions WHERE id = $1', [src.versionId])).rows[0].layout;
    const save = await as(tenantA).put(`/api/templates/${copy.id}/layout`).send({ layout: { version: 1, fields: [], showVerifyDomain: true } });
    expect(save.body).toMatchObject({ templateId: copy.id, versionId: copy.versionId, newVersion: false });
    expect((await owner.query('SELECT layout FROM template_versions WHERE id = $1', [src.versionId])).rows[0].layout).toEqual(before);
  });

  it('cuts a long copy name to the 200-character limit instead of failing', async () => {
    const src = await upload(tenantA, 'ப'.repeat(200));
    const res = await as(tenantA).post(`/api/templates/${src.id}/copy`);
    expect(res.status).toBe(201);
    expect([...res.body.name]).toHaveLength(200);
    expect(res.body.name.startsWith('Copy of ப')).toBe(true);
  });

  it("answers 404 for another tenant's template or a malformed id, and 422 for unknown body fields; nothing is created", async () => {
    const src = await upload(tenantA);
    const count = async () => (await owner.query('SELECT count(*)::int AS n FROM templates')).rows[0].n as number;
    const before = await count();
    expect((await as(tenantB).post(`/api/templates/${src.id}/copy`)).status).toBe(404);
    expect((await as(tenantA).post('/api/templates/not-a-uuid/copy')).status).toBe(404);
    expect((await as(tenantA).post(`/api/templates/${src.id}/copy`).send({ backgroundKey: '../x' })).status).toBe(422);
    expect(await count()).toBe(before);
  });
});

describe('GET /api/templates (list)', () => {
  it('pages with a cursor, newest first, without repeats, and each item names its latest version', async () => {
    const tenant = (await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Synthetic Paging') RETURNING id")).rows[0]!.id;
    const made = [await upload(tenant, 'one'), await upload(tenant, 'two'), await upload(tenant, 'three')];
    const p1 = await as(tenant).get('/api/templates?limit=2');
    expect(p1.status).toBe(200);
    expect(p1.body.items.map((i: { name: string }) => i.name)).toEqual(['three', 'two']);
    expect(p1.body.items[0].latestVersion).toEqual({ id: made[2]!.versionId, version: 1 });
    const p2 = await as(tenant).get(`/api/templates?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body).toEqual({ items: [expect.objectContaining({ name: 'one' })], nextCursor: null });
  });

  it('refuses limit over 100 and a non-uuid cursor', async () => {
    expect((await as(tenantA).get('/api/templates?limit=101')).status).toBe(422);
    expect((await as(tenantA).get('/api/templates?cursor=1%20OR%201=1')).status).toBe(422);
  });
});

describe('PUT /api/templates/:id/layout', () => {
  const custom = (fontSize: number): TemplateLayout => ({
    version: 1,
    showVerifyDomain: false,
    fields: [
      { key: 'recipient.full_name', kind: 'text', x: 100, y: 250, width: 642, align: 'center', fontSize, color: '#003366', font: 'serif' },
      { key: 'fields.Grade', kind: 'text', x: 100, y: 330, width: 300, align: 'left', fontSize: 12, color: '#000000', font: 'sans' },
      { key: 'qr', kind: 'qr', x: 40, y: 480, size: 80 },
    ],
  });

  it('updates the current version in place while no batch uses it', async () => {
    const t = await upload(tenantA);
    const res = await as(tenantA).put(`/api/templates/${t.id}/layout`).send({ layout: custom(40) });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ templateId: t.id, versionId: t.versionId, version: 1, newVersion: false });
    const row = await owner.query('SELECT layout FROM template_versions WHERE id = $1', [t.versionId]);
    expect(row.rows[0].layout).toEqual(custom(40));
    const n = await owner.query('SELECT count(*)::int AS n FROM template_versions WHERE template_id = $1', [t.id]);
    expect(n.rows[0].n).toBe(1);
  });

  it('creates a new version when a batch uses the current one, and never changes the used version', async () => {
    const t = await upload(tenantA);
    await as(tenantA).put(`/api/templates/${t.id}/layout`).send({ layout: custom(40) });
    await addBatch(tenantA, t.versionId);
    const before = await owner.query('SELECT layout, background_key, background_sha256, page_width_pt, page_height_pt FROM template_versions WHERE id = $1', [t.versionId]);

    const res = await as(tenantA).put(`/api/templates/${t.id}/layout`).send({ layout: custom(48) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ templateId: t.id, version: 2, newVersion: true });
    expect(res.body.versionId).not.toBe(t.versionId);

    const after = await owner.query('SELECT layout FROM template_versions WHERE id = $1', [t.versionId]);
    expect(after.rows[0].layout).toEqual(before.rows[0].layout); // v1 untouched
    const v2 = await owner.query('SELECT version, layout, background_key, background_sha256, page_width_pt, page_height_pt FROM template_versions WHERE id = $1', [res.body.versionId]);
    expect(v2.rows[0]).toMatchObject({ ...before.rows[0], version: 2, layout: custom(48) });

    // v2 is unused, so the next save edits v2 in place.
    const again = await as(tenantA).put(`/api/templates/${t.id}/layout`).send({ layout: custom(50) });
    expect(again.body).toEqual({ templateId: t.id, versionId: res.body.versionId, version: 2, newVersion: false });
    const latest = await as(tenantA).get(`/api/templates/${t.id}`);
    expect(latest.body.latestVersion).toMatchObject({ id: res.body.versionId, version: 2, usedByBatches: false });
    expect((await owner.query('SELECT layout FROM template_versions WHERE id = $1', [t.versionId])).rows[0].layout).toEqual(before.rows[0].layout);
  });

  it('refuses an invalid layout with 422 INVALID_LAYOUT and changes nothing', async () => {
    const t = await upload(tenantA);
    const bad = custom(40);
    bad.fields[0] = { ...(bad.fields[0] as object), x: 800 } as TemplateLayout['fields'][number]; // runs off the page
    const res = await as(tenantA).put(`/api/templates/${t.id}/layout`).send({ layout: bad });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'INVALID_LAYOUT', detail: { issues: [{ path: 'fields.0', code: 'outside_page' }] } });
    const row = await owner.query('SELECT layout FROM template_versions WHERE id = $1', [t.versionId]);
    expect(row.rows[0].layout.fields[0].key).toBe('recipient.full_name');
    expect(row.rows[0].layout.showVerifyDomain).toBe(true); // still the default
    const audits = await owner.query("SELECT 1 FROM audit_log WHERE action = 'template.layout_saved' AND subject_id = $1", [t.id]);
    expect(audits.rowCount).toBe(0);
  });

  it('writes a template.layout_saved audit entry per save', async () => {
    const t = await upload(tenantA);
    await as(tenantA).put(`/api/templates/${t.id}/layout`).set('x-test-user', 'user-7').send({ layout: custom(40) });
    const r = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'template.layout_saved' AND subject_id = $1", [t.id]);
    expect(r.rows).toEqual([{ actor: 'user-7', detail: { versionId: t.versionId, version: 1, newVersion: false } }]);
  });

  // W1 (batch create) holds the version FOR SHARE while it checks the sheet's columns against the layout, then
  // inserts the batch. A layout save that starts in between must wait, then see the batch and add a version.
  it('layout save waits for a batch create holding the version FOR SHARE, then adds a new version (used version unchanged)', async () => {
    const t = await upload(tenantA);
    const before = (await owner.query('SELECT layout FROM template_versions WHERE id = $1', [t.versionId])).rows[0].layout;
    let save: Promise<request.Response> | undefined;
    // The batch-create side runs in its own tenant transaction; returning from the callback commits it.
    await withTenant(pool, tenantA, async (w1) => {
      await w1.client.query('SELECT layout FROM template_versions WHERE id = $1 FOR SHARE', [t.versionId]);
      const e = await w1.client.query<{ id: string }>(INSERT_EVENT, [tenantA]);
      await w1.client.query(INSERT_BATCH, [tenantA, e.rows[0]!.id, t.versionId]);
      save = as(tenantA).put(`/api/templates/${t.id}/layout`).send({ layout: custom(44) }).then((r) => r);
      // Wait until the save is blocked on a lock in this database (no fixed sleep).
      for (let i = 0; ; i++) {
        const w = await owner.query(
          'SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()',
        );
        if (w.rows[0].n > 0) break;
        if (i > 200) throw new Error('the layout save never waited on a lock');
        await new Promise((r) => setTimeout(r, 25));
      }
    });
    const res = await save!;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ templateId: t.id, version: 2, newVersion: true });
    expect((await owner.query('SELECT layout FROM template_versions WHERE id = $1', [t.versionId])).rows[0].layout).toEqual(before);
  });
});

describe('tenant isolation', () => {
  it('tenant B cannot list, read, change, preview or download tenant A templates', async () => {
    const t = await upload(tenantA);
    const list = await as(tenantB).get('/api/templates');
    expect(list.body.items.map((i: { id: string }) => i.id)).not.toContain(t.id);
    expect((await as(tenantB).get(`/api/templates/${t.id}`)).status).toBe(404);
    expect((await as(tenantB).get(`/api/template-versions/${t.versionId}/background`)).status).toBe(404);
    expect((await as(tenantB).post(`/api/template-versions/${t.versionId}/preview`).send({})).status).toBe(404);
    const put = await as(tenantB)
      .put(`/api/templates/${t.id}/layout`)
      .send({ layout: { version: 1, fields: [], showVerifyDomain: false } });
    expect(put.status).toBe(404);
    const row = await owner.query('SELECT layout FROM template_versions WHERE id = $1', [t.versionId]);
    expect(row.rows[0].layout.fields).toHaveLength(5);
    // Same ids work for A.
    expect((await as(tenantA).get(`/api/template-versions/${t.versionId}/background`)).status).toBe(200);
  });

  it('a malformed id is 404, not a database error', async () => {
    expect((await as(tenantA).get('/api/templates/not-a-uuid')).status).toBe(404);
    expect((await as(tenantA).get('/api/template-versions/..%2F..%2Fetc/background')).status).toBe(404);
  });
});

describe('GET /api/template-versions/:id/background', () => {
  it('answers the stored JPEG bytes', async () => {
    const t = await upload(tenantA);
    const res = await as(tenantA).get(`/api/template-versions/${t.versionId}/background`).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    const key = (await owner.query('SELECT background_key FROM template_versions WHERE id = $1', [t.versionId])).rows[0].background_key;
    expect(Buffer.compare(res.body as Buffer, await readFile(path.join(storageDir, ...key.split('/'))))).toBe(0);
  });
});

describe('POST /api/template-versions/:id/preview', () => {
  it("renders through services.renderer with the version's JPEG, page, layout and sample values incl. a Tamil name", async () => {
    const t = await upload(tenantA);
    renderCalls.length = 0;
    const res = await as(tenantA).post(`/api/template-versions/${t.versionId}/preview`).send({}).buffer(true);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(Buffer.compare(res.body as Buffer, FAKE_PDF)).toBe(0);
    expect(renderCalls).toHaveLength(1);
    const call = renderCalls[0]!;
    const key = (await owner.query('SELECT background_key FROM template_versions WHERE id = $1', [t.versionId])).rows[0].background_key;
    expect(Buffer.compare(call.backgroundJpeg, await readFile(path.join(storageDir, ...key.split('/'))))).toBe(0);
    expect(call).toMatchObject({ pageWidthPt: 842, pageHeightPt: 595, verifyUrl: 'https://verify.example.com/v/PREVIEW_NOT_A_REAL_ID0', verifyDomain: 'verify.example.com' });
    expect(call.layout.fields.map((f) => f.key)).toEqual(['recipient.full_name', 'role', 'event.name', 'issued_on', 'qr']);
    expect(call.values['recipient.full_name']).toBe('கார்த்திகேயன் சுப்பிரமணியம்');
    expect(call.values.role).toBe('Winner');
    expect(call.values['event.dates']).toBe('6–11 October 2026');
    expect(call.values['issuer.name']).toBe('Synthetic Institute A');
    expect(call.values.issued_on).toMatch(/^\d{1,2} [A-Z][a-z]+ \d{4}$/);
    // A sample for every key a layout may bind to, so no preview field is ever blank.
    for (const key of LAYOUT_TEXT_KEYS) expect(call.values[key], key).toMatch(/\S/);
  });

  it('uses values the caller sends (Tamil and a 120-character name) and fills sheet columns with a labelled sample', async () => {
    const t = await upload(tenantA);
    await as(tenantA)
      .put(`/api/templates/${t.id}/layout`)
      .send({ layout: { version: 1, showVerifyDomain: true, fields: [{ key: 'fields.Grade', kind: 'text', x: 10, y: 10, width: 200, align: 'left', fontSize: 12, color: '#000000', font: 'sans' }] } });
    const long = 'Christopher Alexander Montgomery-Venkataraman Subrahmanyam Lakshminarayanan Ramachandran Iyer the Third of Coimbatore'.padEnd(120, 'x');
    expect(long).toHaveLength(120);
    for (const name of ['கார்த்திகேயன் சுப்பிரமணியம்', long]) {
      renderCalls.length = 0;
      const res = await as(tenantA).post(`/api/template-versions/${t.versionId}/preview`).send({ values: { 'recipient.full_name': name } });
      expect(res.status).toBe(200);
      expect(renderCalls[0]!.values['recipient.full_name']).toBe(name);
      expect(renderCalls[0]!.values['fields.Grade']).toBe('[Grade]');
    }
  });

  it('refuses values for keys a layout cannot bind to', async () => {
    const t = await upload(tenantA);
    const res = await as(tenantA).post(`/api/template-versions/${t.versionId}/preview`).send({ values: { 'recipient.email': 'a@example.com' } });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('INVALID_INPUT');
  });

  it('answers 503 PUBLIC_BASE_URL_NOT_SET when the verify address is not configured', async () => {
    const t = await upload(tenantA);
    const saved = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    try {
      const res = await as(tenantA).post(`/api/template-versions/${t.versionId}/preview`).send({});
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('PUBLIC_BASE_URL_NOT_SET');
    } finally {
      process.env.PUBLIC_BASE_URL = saved;
    }
  });
});

describe('TemplateReader (used by lane 9 for holder PDFs)', () => {
  it('returns the version and its background bytes', async () => {
    const t = await upload(tenantA);
    const reader = createTemplateReader();
    const v = await withTenant(pool, tenantA, (tx) => reader.getVersion(tx, t.versionId));
    expect(v).toMatchObject({ id: t.versionId, templateId: t.id, version: 1, pageWidthPt: 842, pageHeightPt: 595 });
    expect(v.backgroundKey).toMatch(new RegExp(`^${tenantA}/`));
    expect(v.layout.fields).toHaveLength(5);
    const bytes = await reader.readBackground(v.backgroundKey);
    const sha = (await owner.query('SELECT background_sha256 FROM template_versions WHERE id = $1', [t.versionId])).rows[0].background_sha256;
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(sha);
  });

  it("refuses another tenant's version with 404 and a traversal key with an error", async () => {
    const t = await upload(tenantA);
    const reader = createTemplateReader();
    await expect(withTenant(pool, tenantB, (tx) => reader.getVersion(tx, t.versionId))).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(reader.readBackground('../../.env')).rejects.toThrow('storage: invalid key');
  });
});
