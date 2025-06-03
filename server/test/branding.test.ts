// Phase 3, lane S3: organisation branding. Colour contrast rule, logo re-encoding, the owner routes (roles are
// checked by auth-permissions.test.ts against the central table), the public brand answer and the logo bytes.
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { brandingModule } from '../src/modules/branding/index.js';
import { contrast, textColorFor } from '../src/modules/branding/color.js';
import { convertLogo, MAX_LOGO_BYTES } from '../src/modules/branding/logo.js';
import { urls } from './db-urls.js';

const LONG_NAME = 'Sree Venkateswara Institute of Advanced Technical Studies and Community Programmes, Tirupati Campus, Andhra '.padEnd(120, 'x');

describe('brand colour: automatic text colour or refusal', () => {
  it('puts white text on a dark colour and dark ink on a light one', () => {
    expect(textColorFor('#1f5fbf').textColor).toBe('#ffffff');
    expect(textColorFor('#ffd400').textColor).toBe('#1b1c1f');
    expect(textColorFor('#000000').textColor).toBe('#ffffff');
    expect(textColorFor('#ffffff').textColor).toBe('#1b1c1f');
  });

  it('refuses a mid tone where neither text colour reaches 4.5:1, and says how close the best one came', () => {
    expect(textColorFor('#808080')).toEqual({ textColor: null, best: 4.31 });
  });

  it('every colour it accepts gets text of at least 4.5:1 (all 4096 #rgb steps checked)', () => {
    const hex = (n: number) => (n * 17).toString(16).padStart(2, '0');
    let refused = 0;
    for (let r = 0; r < 16; r++)
      for (let g = 0; g < 16; g++)
        for (let b = 0; b < 16; b++) {
          const c = `#${hex(r)}${hex(g)}${hex(b)}`;
          const { textColor } = textColorFor(c);
          if (textColor) expect(contrast(c, textColor), c).toBeGreaterThanOrEqual(4.5);
          else refused++;
        }
    // A narrow band of mid tones only.
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(4096 * 0.1);
  });
});

/** A photo-like JPEG with EXIF (camera make + GPS-style comment) that must not survive. */
const jpegWithExif = (w = 1600, h = 900) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 30, b: 40 } } })
    .jpeg()
    .withExif({ IFD0: { Make: 'SyntheticCam', Copyright: 'secret-location-51.5N' } })
    .toBuffer();
const smallPng = (w = 120, h = 60) => sharp({ create: { width: w, height: h, channels: 4, background: { r: 10, g: 90, b: 200, alpha: 0.5 } } }).png().toBuffer();
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>');

describe('logo conversion', () => {
  it('re-encodes a JPEG to a PNG of at most 512 px with no metadata', async () => {
    const input = await jpegWithExif();
    expect((await sharp(input).metadata()).exif).toBeDefined(); // the fixture really carries EXIF
    const { png, width, height } = await convertLogo(input);
    const meta = await sharp(png).metadata();
    expect(meta.format).toBe('png');
    expect([meta.width, meta.height, width, height]).toEqual([512, 288, 512, 288]);
    expect(meta.exif).toBeUndefined();
    expect(png.includes(Buffer.from('SyntheticCam'))).toBe(false);
  });

  it('keeps a small PNG at its size (never enlarged) and keeps transparency', async () => {
    const { png } = await convertLogo(await smallPng());
    const meta = await sharp(png).metadata();
    expect([meta.width, meta.height, meta.hasAlpha]).toEqual([120, 60, true]);
  });

  it('refuses SVG and anything else that is not PNG or JPEG by its first bytes, whatever its name', async () => {
    await expect(convertLogo(SVG)).rejects.toMatchObject({ status: 422, code: 'UNSUPPORTED_FILE_TYPE' });
    await expect(convertLogo(Buffer.from('GIF89a....'))).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE_TYPE' });
  });

  it('refuses a file with PNG magic bytes that does not decode', async () => {
    const fake = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(200)]);
    await expect(convertLogo(fake)).rejects.toMatchObject({ status: 422, code: 'INVALID_IMAGE' });
  });
});

let owner: pg.Client;
let pool: Pool;
let storageDir: string;
let app: ReturnType<typeof createApp>;
let tenantA: string;
let tenantB: string;
const publicIdA = randomBytes(16).toString('base64url');
const publicIdB = randomBytes(16).toString('base64url');

const services = {} as Services;
// Test guard: tenant and user from headers. Who may call what is the permission table's job (auth-permissions.test.ts).
const guard: AuthGuard = (req, res, next) => {
  res.locals.auth = { userId: 'owner-1', email: 'o@example.test', tenantId: req.get('x-test-tenant') ?? null, memberRole: 'owner' };
  next();
};
const as = (tenant: string) => ({
  get: (url: string) => request(app).get(url).set('x-test-tenant', tenant),
  patch: (url: string) => request(app).patch(url).set('x-test-tenant', tenant),
  post: (url: string) => request(app).post(url).set('x-test-tenant', tenant),
});
const logoFiles = async () => (await readdir(path.join(storageDir, 'logos')).catch(() => [] as string[])).filter((f) => !f.endsWith('.tmp')).sort();
const keyOf = (logoUrl: string) => logoUrl.split('/').pop()!;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), 'cm-s3-branding-'));
  process.env.STORAGE_DIR = storageDir;
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  pool = createPool(urls.app, 'cm-test-s3-branding');
  app = createApp({ role: 'web', pool, modules: [brandingModule], services, authGuard: guard });
  const t = await owner.query<{ id: string }>('INSERT INTO tenants (name) VALUES ($1), ($2) RETURNING id', [LONG_NAME, 'प्रिया शर्मा फ़ाउंडेशन']);
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
  await owner.query("INSERT INTO public_credentials (public_id, status, credential_jwt, tenant_id) VALUES ($1, 'VALID', 'jwt', $2), ($3, 'REVOKED', 'jwt', $4)", [
    publicIdA,
    tenantA,
    publicIdB,
    tenantB,
  ]);
});

afterAll(async () => {
  await owner?.end();
  await pool?.end();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

describe('branding routes', () => {
  it('starts with no colour and no logo, shown as nulls (never a made-up default)', async () => {
    const res = await as(tenantA).get('/api/organisation/branding');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: LONG_NAME, color: null, textColor: null, logoUrl: null });
  });

  it('saves a colour in lower case with its text colour, and audits the field names only', async () => {
    const res = await as(tenantA).patch('/api/organisation/branding').send({ color: '#1F5FBF' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ color: '#1f5fbf', textColor: '#ffffff' });
    const a = await owner.query("SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = 'organisation.branding_updated'", [tenantA]);
    expect(a.rows.map((r) => r.detail)).toEqual([{ fields: ['color'] }]);
  });

  it('refuses a colour no text can be read on (422 COLOR_LOW_CONTRAST) and keeps the old one', async () => {
    const res = await as(tenantA).patch('/api/organisation/branding').send({ color: '#808080' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'COLOR_LOW_CONTRAST', detail: { best: 4.31, minimum: 4.5 } });
    expect((await as(tenantA).get('/api/organisation/branding')).body.color).toBe('#1f5fbf');
  });

  it.each([[{ color: 'red' }], [{ color: '#12345' }], [{ color: '#1f5fbf', extra: 1 }], [{}], [{ logo: 'x' }]])('refuses a malformed body %j with 400', async (body) => {
    expect((await as(tenantA).patch('/api/organisation/branding').send(body)).status).toBe(400);
  });

  it('changes only the caller organisation (row-level security)', async () => {
    expect((await as(tenantB).get('/api/organisation/branding')).body.color).toBeNull();
  });

  it('stores an uploaded logo as a re-encoded PNG and serves it publicly, cacheable', async () => {
    const res = await as(tenantA).post('/api/organisation/logo').attach('file', await jpegWithExif(), { filename: 'logo.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.logoUrl).toMatch(/^\/api\/public\/logos\/[0-9a-f-]{36}\.png$/);
    expect(await logoFiles()).toEqual([keyOf(res.body.logoUrl)]);
    const img = await request(app).get(res.body.logoUrl).buffer(true).parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on('data', (c: Buffer) => parts.push(c));
      r.on('end', () => cb(null, Buffer.concat(parts)));
    });
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['cache-control']).toContain('immutable');
    const meta = await sharp(img.body as Buffer).metadata();
    expect([meta.format, meta.width, meta.exif]).toEqual(['png', 512, undefined]);
  });

  it('replacing the logo deletes the old file, and its old address answers 404', async () => {
    const before = (await as(tenantA).get('/api/organisation/branding')).body.logoUrl as string;
    const res = await as(tenantA).post('/api/organisation/logo').attach('file', await smallPng(), 'logo.png');
    expect(res.status).toBe(201);
    expect(res.body.logoUrl).not.toBe(before);
    expect(await logoFiles()).toEqual([keyOf(res.body.logoUrl)]);
    expect((await request(app).get(before)).status).toBe(404);
  });

  it('refuses an SVG logo (even named .png), stores nothing and keeps the current logo', async () => {
    const current = (await as(tenantA).get('/api/organisation/branding')).body.logoUrl as string;
    const res = await as(tenantA).post('/api/organisation/logo').attach('file', SVG, { filename: 'logo.png', contentType: 'image/png' });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('UNSUPPORTED_FILE_TYPE');
    expect(await logoFiles()).toEqual([keyOf(current)]);
  });

  it('refuses a logo over 2 MB (413) and a request without a file (422)', async () => {
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(MAX_LOGO_BYTES)]);
    expect((await as(tenantA).post('/api/organisation/logo').attach('file', big, 'big.jpg')).status).toBe(413);
    const none = await as(tenantA).post('/api/organisation/logo').send({});
    expect([none.status, none.body.error]).toEqual([422, 'FILE_REQUIRED']);
    const extraField = await as(tenantA).post('/api/organisation/logo').field('x', 'y');
    expect([extraField.status, extraField.body.error]).toEqual([422, 'INVALID_UPLOAD']);
  });

  it('removes the logo on { logo: null } and deletes its file; clears the colour on { color: null }', async () => {
    const current = (await as(tenantA).get('/api/organisation/branding')).body.logoUrl as string;
    const res = await as(tenantA).patch('/api/organisation/branding').send({ logo: null, color: null });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: LONG_NAME, color: null, textColor: null, logoUrl: null });
    expect(await logoFiles()).toEqual([]);
    expect((await request(app).get(current)).status).toBe(404);
  });

  it('serves only names it made: anything else under /api/public/logos is 404', async () => {
    for (const bad of ['..%2F..%2Fetc%2Fpasswd', 'logo.svg', `${'a'.repeat(36)}.png`]) expect((await request(app).get(`/api/public/logos/${bad}`)).status).toBe(404);
  });
});

describe('public brand answer', () => {
  it("answers the certificate's organisation: name, colour, text colour and logo URL, never cached or indexed", async () => {
    await as(tenantB).patch('/api/organisation/branding').send({ color: '#ffd400' });
    await as(tenantB).post('/api/organisation/logo').attach('file', await smallPng(), 'b.png');
    const res = await request(app).get(`/api/public/brand/${publicIdB}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'प्रिया शर्मा फ़ाउंडेशन', color: '#ffd400', textColor: '#1b1c1f' });
    expect(res.body.logoUrl).toMatch(/^\/api\/public\/logos\/[0-9a-f-]{36}\.png$/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toBe('noindex');
    // Another organisation's certificate gets that organisation's brand (here: none).
    expect((await request(app).get(`/api/public/brand/${publicIdA}`)).body).toEqual({ name: LONG_NAME, color: null, textColor: null, logoUrl: null });
  });

  it('answers 404 for an unknown or malformed certificate id', async () => {
    expect((await request(app).get(`/api/public/brand/${'A'.repeat(22)}`)).status).toBe(404);
    expect((await request(app).get('/api/public/brand/not-an-id')).status).toBe(404);
  });

  it('is not mounted in ROLE=verify (that role cannot read organisations or the logo files)', async () => {
    const verifyApp = createApp({ role: 'verify', pool, modules: [brandingModule], services });
    expect((await request(verifyApp).get(`/api/public/brand/${publicIdB}`)).status).toBe(404);
  });
});
