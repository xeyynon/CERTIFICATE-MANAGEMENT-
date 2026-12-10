// Lane 4 unit tests: magic bytes, image conversion, page size, layout validation, storage keys.
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LAYOUT_TEXT_KEYS, type TemplateLayout } from '../src/contracts.js';
import { convertBackground, MAX_INPUT_PIXELS, pageSizeFor, sniffImage } from '../src/modules/templates/image.js';
import { defaultLayout, parseLayout } from '../src/modules/templates/layout.js';
import { getObject, newBackgroundKey, putObject } from '../src/modules/templates/storage.js';

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const solid = (width: number, height: number, alpha = 1) =>
  sharp({ create: { width, height, channels: 4, background: { r: 200, g: 30, b: 30, alpha } } });

async function errorOf(p: Promise<unknown>): Promise<{ status?: number; code?: string; detail?: unknown }> {
  try {
    await p;
  } catch (err) {
    return err as { status?: number; code?: string };
  }
  throw new Error('expected a rejection');
}

describe('magic bytes decide the file type, never the name or declared type', () => {
  it.each([
    ['PNG signature', PNG_MAGIC, 'png'],
    ['JPEG SOI marker', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), 'jpeg'],
    ['SVG text', SVG, null],
    ['PDF', PDF, null],
    ['GIF', Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'), null],
    ['WebP', Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'), null],
    ['empty', Buffer.alloc(0), null],
    ['PNG signature cut short', PNG_MAGIC.subarray(0, 7), null],
  ])('%s', (_name, bytes, expected) => {
    expect(sniffImage(bytes)).toBe(expected);
  });

  it.each([
    ['SVG', SVG],
    ['PDF', PDF],
  ])('convertBackground refuses %s with 422 UNSUPPORTED_FILE_TYPE', async (_n, bytes) => {
    expect(await errorOf(convertBackground(bytes))).toMatchObject({ status: 422, code: 'UNSUPPORTED_FILE_TYPE' });
  });

  it('convertBackground refuses a real GIF with 422 UNSUPPORTED_FILE_TYPE', async () => {
    const gif = await solid(400, 300).gif().toBuffer();
    expect(await errorOf(convertBackground(gif))).toMatchObject({ status: 422, code: 'UNSUPPORTED_FILE_TYPE' });
  });

  it('a PNG signature followed by garbage is 422 INVALID_IMAGE, not a 500', async () => {
    const bad = Buffer.concat([PNG_MAGIC, Buffer.from('not really a png at all, just bytes')]);
    expect(await errorOf(convertBackground(bad))).toMatchObject({ status: 422, code: 'INVALID_IMAGE' });
  });
});

describe('background conversion', () => {
  it('a PNG with alpha becomes a 3-channel JPEG with transparent areas flattened onto white', async () => {
    const png = await solid(1200, 848, 0).png().toBuffer();
    expect((await sharp(png).metadata()).hasAlpha).toBe(true);
    const out = await convertBackground(png);
    expect(sniffImage(out.jpeg)).toBe('jpeg');
    const meta = await sharp(out.jpeg).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', channels: 3, hasAlpha: false });
    const { data } = await sharp(out.jpeg).raw().toBuffer({ resolveWithObject: true });
    expect([data[0], data[1], data[2]].every((c) => c! >= 250)).toBe(true); // white, not black or red
  });

  it('EXIF is stripped and the orientation is applied to the pixels', async () => {
    // 1414x1000 landscape pixels tagged "rotate 90": displayed portrait.
    const jpeg = await solid(1414, 1000)
      .jpeg()
      .withMetadata({ orientation: 6, exif: { IFD0: { Artist: 'Synthetic Test Artist', Copyright: 'Synthetic' } } })
      .toBuffer();
    const before = await sharp(jpeg).metadata();
    expect(before.exif).toBeDefined();
    expect(before.orientation).toBe(6);
    const out = await convertBackground(jpeg);
    const meta = await sharp(out.jpeg).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    expect(out.jpeg.includes(Buffer.from('Synthetic Test Artist'))).toBe(false);
    expect([out.widthPx, out.heightPx]).toEqual([1000, 1414]);
    expect([meta.width, meta.height]).toEqual([1000, 1414]);
    expect([out.widthPt, out.heightPt]).toEqual([595, 842]); // portrait A4
  });

  it('the long side is reduced to 3508 px, aspect kept; small images are not enlarged', async () => {
    const big = await convertBackground(await solid(5000, 3535).png().toBuffer());
    expect([big.widthPx, big.heightPx]).toEqual([3508, 2480]);
    const small = await convertBackground(await solid(800, 566).png().toBuffer());
    expect([small.widthPx, small.heightPx]).toEqual([800, 566]);
  });

  it('records the sha256 of the stored JPEG bytes', async () => {
    const out = await convertBackground(await solid(800, 566).jpeg().toBuffer());
    const { createHash } = await import('node:crypto');
    expect(out.sha256).toBe(createHash('sha256').update(out.jpeg).digest('hex'));
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('an image that decodes to more than the pixel cap is 422 IMAGE_TOO_LARGE', async () => {
    const png = await sharp({ create: { width: 8000, height: 6000, channels: 3, background: '#ffffff' } }).png().toBuffer();
    expect(8000 * 6000).toBeGreaterThan(MAX_INPUT_PIXELS);
    expect(png.length).toBeLessThan(10 * 1024 * 1024); // small on disk, huge in memory
    expect(await errorOf(convertBackground(png))).toMatchObject({ status: 422, code: 'IMAGE_TOO_LARGE' });
  });

  it.each([
    ['too narrow (5:1)', 1500, 300],
    ['too small (long side < 300 px)', 280, 200],
  ])('%s is 422 IMAGE_DIMENSIONS_UNSUPPORTED', async (_n, w, h) => {
    const png = await solid(w, h).png().toBuffer();
    expect(await errorOf(convertBackground(png))).toMatchObject({ status: 422, code: 'IMAGE_DIMENSIONS_UNSUPPORTED' });
  });
});

describe('page size rule: A4 when within 3% of its aspect, else long side 842 pt', () => {
  it.each([
    ['A4 landscape at 300 dpi', 3508, 2480, 842, 595],
    ['A4 portrait at 300 dpi', 2480, 3508, 595, 842],
    ['1.44:1, 1.8% off A4', 1440, 1000, 842, 595],
    ['US Letter landscape (8.6% off A4)', 1100, 850, 842, 650.64],
    ['16:9 slide', 1920, 1080, 842, 473.63],
    ['square', 1000, 1000, 842, 842],
    ['portrait 2:3', 1000, 1500, 561.33, 842],
  ])('%s', (_n, w, h, wPt, hPt) => {
    expect(pageSizeFor(w, h)).toEqual({ widthPt: wPt, heightPt: hPt });
  });
});

describe('layout validation', () => {
  const page = { widthPt: 842, heightPt: 595 };
  const text = { key: 'recipient.full_name', kind: 'text', x: 100, y: 200, width: 600, align: 'center', fontSize: 32, color: '#1a1a1a', font: 'serif' };
  const qr = { key: 'qr', kind: 'qr', x: 700, y: 450, size: 90 };
  const layout = (fields: unknown[], extra: Record<string, unknown> = {}) => ({ version: 1, fields, showVerifyDomain: true, ...extra });

  it.each([
    ['one text field and a QR', layout([text, qr])],
    ['every LAYOUT_TEXT_KEYS key at once', layout(LAYOUT_TEXT_KEYS.map((key) => ({ ...text, key })))],
    ['a sheet column', layout([{ ...text, key: 'fields.Grade' }])],
    ['a sheet column with spaces and Indic letters', layout([{ ...text, key: 'fields.Roll No' }, { ...text, key: 'fields.श्रेणी' }])],
    ['fontSize 6 and 96 (edges)', layout([{ ...text, fontSize: 6 }, { ...text, fontSize: 96 }])],
    ['upper-case hex colour', layout([{ ...text, color: '#AABBCC' }])],
    ['a text box touching the page edge', layout([{ ...text, x: 0, width: 842 }])],
    ['no fields', layout([])],
    ['30 fields', layout(Array.from({ length: 30 }, () => text))],
  ])('accepts %s', (_n, input) => {
    expect(parseLayout(input, page)).toEqual(input);
  });

  it.each([
    ['fontSize 5', layout([{ ...text, fontSize: 5 }]), 'fields.0.fontSize'],
    ['fontSize 97', layout([{ ...text, fontSize: 97 }]), 'fields.0.fontSize'],
    ['colour name', layout([{ ...text, color: 'red' }]), 'fields.0.color'],
    ['short hex colour', layout([{ ...text, color: '#123' }]), 'fields.0.color'],
    ['unknown key', layout([{ ...text, key: 'recipient.email' }]), 'fields.0.key'],
    ['empty sheet column', layout([{ ...text, key: 'fields.' }]), 'fields.0.key'],
    ['sheet column with a slash', layout([{ ...text, key: 'fields.a/b' }]), 'fields.0.key'],
    ['sheet column longer than 64', layout([{ ...text, key: `fields.${'a'.repeat(65)}` }]), 'fields.0.key'],
    ['text field keyed qr', layout([{ ...text, key: 'qr' }]), 'fields.0.key'],
    ['qr field with a text key', layout([{ ...qr, key: 'recipient.full_name' }]), 'fields.0.key'],
    ['unknown kind', layout([{ ...text, kind: 'image' }]), 'fields.0.kind'],
    ['unknown property', layout([{ ...text, onClick: 'x' }]), 'fields.0'],
    ['unknown top-level property', layout([text], { extra: true }), ''],
    ['layout version 2', layout([text], { version: 2 }), 'version'],
    ['showVerifyDomain missing', { version: 1, fields: [] }, 'showVerifyDomain'],
    ['negative x', layout([{ ...text, x: -1 }]), 'fields.0.x'],
    ['NaN-like string', layout([{ ...text, y: '10' }]), 'fields.0.y'],
    ['31 fields', layout(Array.from({ length: 31 }, () => text)), 'fields'],
    ['text box past the right edge', layout([{ ...text, x: 300, width: 600 }]), 'fields.0'],
    ['text box past the bottom', layout([{ ...text, y: 580, fontSize: 20 }]), 'fields.0'],
    ['QR past the bottom', layout([{ ...qr, y: 520 }]), 'fields.0'],
    ['two QR fields', layout([qr, { ...qr, x: 10 }]), 'fields.1'],
    ['QR smaller than 36 pt', layout([{ ...qr, size: 20 }]), 'fields.0.size'],
  ])('refuses %s with 422 INVALID_LAYOUT at %s', async (_n, input, wantPath) => {
    const err = await errorOf(Promise.resolve().then(() => parseLayout(input, page)));
    expect(err).toMatchObject({ status: 422, code: 'INVALID_LAYOUT' });
    const paths = (err.detail as { issues: Array<{ path: string }> }).issues.map((i) => i.path);
    expect(paths).toContain(wantPath);
  });

  it.each(LAYOUT_TEXT_KEYS.map((k) => [k]))('allowed keys: accepts the contract key %s', (key) => {
    expect(parseLayout(layout([{ ...text, key }]), page).fields[0]!.key).toBe(key);
  });

  it.each([
    ['programme.credential_title'], // removed with programmes (CONTRACT-v2)
    ['recipient.name'], // an e-mail placeholder, not a layout key
    ['event.title'],
    ['issuer.website'],
    ['Role'],
    ['role '],
    ['fields'],
  ])('allowed keys: refuses %s', async (key) => {
    const err = await errorOf(Promise.resolve().then(() => parseLayout(layout([{ ...text, key }]), page)));
    expect(err).toMatchObject({ status: 422, code: 'INVALID_LAYOUT', detail: { issues: [{ path: 'fields.0.key' }] } });
  });

  it.each([
    [842, 595],
    [595, 842],
    [842, 842],
    [842, 280.67],
    [280.67, 842],
    [842, 473.63],
  ])('the default layout is valid on a %s x %s page and has name, role, event, date and a bottom-right QR', (w, h) => {
    const d = defaultLayout(w, h);
    expect(parseLayout(d, { widthPt: w, heightPt: h })).toEqual(d);
    expect(d.showVerifyDomain).toBe(true);
    expect(d.fields.map((f) => f.key)).toEqual(['recipient.full_name', 'role', 'event.name', 'issued_on', 'qr']);
    const name = d.fields[0] as Extract<TemplateLayout['fields'][number], { kind: 'text' }>;
    expect(name.align).toBe('center');
    expect(name.x + name.width / 2).toBeCloseTo(w / 2, 1);
    const qr = d.fields[4] as Extract<TemplateLayout['fields'][number], { kind: 'qr' }>;
    expect(qr.x).toBeGreaterThan(w / 2);
    expect(qr.y).toBeGreaterThan(h / 2);
  });
});

describe('storage', () => {
  let dir: string;
  const tenant = randomUUID();
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'cm-l4-store-'));
    process.env.STORAGE_DIR = dir;
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keys are server-made <tenant>/<uuid>.jpg and bytes round-trip, with no temp file left', async () => {
    const key = newBackgroundKey(tenant);
    expect(key).toMatch(new RegExp(`^${tenant}/[0-9a-f-]{36}\\.jpg$`));
    await putObject(key, Buffer.from('jpeg bytes'));
    expect((await getObject(key)).toString()).toBe('jpeg bytes');
    expect(await readdir(path.join(dir, tenant))).toEqual([key.split('/')[1]]);
  });

  it('writing the same key twice replaces the file whole (rename over it)', async () => {
    const key = newBackgroundKey(tenant);
    await putObject(key, Buffer.from('first'));
    await putObject(key, Buffer.from('second'));
    expect((await getObject(key)).toString()).toBe('second');
  });

  it.each([
    ['parent folder', '../secret.jpg'],
    ['parent of parent', `../../${randomUUID()}/${randomUUID()}.jpg`],
    ['traversal after a valid tenant', `${tenant}/../../etc/passwd`],
    ['backslash traversal', `..\\..\\${randomUUID()}.jpg`],
    ['absolute POSIX path', '/etc/passwd'],
    ['absolute Windows path', 'C:\\Windows\\win.ini'],
    ['valid key with a suffix', `${tenant}/${randomUUID()}.jpg/../../x`],
    ['valid key then NUL', `${tenant}/${randomUUID()}.jpg\0`],
    ['upper-case lookalike', `${tenant}/${randomUUID().toUpperCase()}.jpg`],
    ['empty', ''],
  ])('refuses a key that is a %s', async (_n, key) => {
    await expect(getObject(key)).rejects.toThrow('storage: invalid key');
    await expect(putObject(key, Buffer.from('x'))).rejects.toThrow('storage: invalid key');
  });

  it('fails clearly when STORAGE_DIR is unset', async () => {
    const saved = process.env.STORAGE_DIR;
    delete process.env.STORAGE_DIR;
    try {
      await expect(getObject(newBackgroundKey(tenant))).rejects.toThrow('STORAGE_DIR is not set');
    } finally {
      process.env.STORAGE_DIR = saved;
    }
  });
});
