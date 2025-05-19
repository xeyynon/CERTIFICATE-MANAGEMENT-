// Organisation logos (lane S3): checked by magic bytes, re-encoded by sharp to a PNG of at most 512 px with no
// metadata, stored under STORAGE_DIR/logos/ with a server-made name (SEC-19). SVG is never accepted: it can carry script.
// shortcut: local disk under STORAGE_DIR, one host only, as template backgrounds; move both to R2 together.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { HttpError } from '../../contracts.js';
import { sniffImage } from '../templates/image.js';

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
export const MAX_LOGO_PX = 512;
/** Decoded-size cap, so a small, highly compressed file can't expand to a huge bitmap. */
export const MAX_LOGO_INPUT_PIXELS = 25_000_000;

/** `<uuid>.png`: the only names this module makes, reads or deletes. */
export const LOGO_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;

/** PNG or JPEG in (by content, never by name or declared type), a PNG of at most 512x512 out. Throws 422. */
export async function convertLogo(input: Buffer): Promise<{ png: Buffer; width: number; height: number }> {
  if (!sniffImage(input)) throw new HttpError(422, 'UNSUPPORTED_FILE_TYPE', { accepted: ['image/png', 'image/jpeg'] });
  try {
    // sharp writes no metadata unless asked (no withMetadata): EXIF, GPS and ICC text are dropped.
    const out = await sharp(input, { limitInputPixels: MAX_LOGO_INPUT_PIXELS, failOn: 'error' })
      .autoOrient()
      .resize({ width: MAX_LOGO_PX, height: MAX_LOGO_PX, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer({ resolveWithObject: true });
    return { png: out.data, width: out.info.width, height: out.info.height };
  } catch (err) {
    // sharp's own text is never passed on or logged; it can echo file content.
    const tooBig = err instanceof Error && /pixel limit/i.test(String(err.message)); // hygiene-ok: matched, never logged or returned
    throw new HttpError(422, tooBig ? 'IMAGE_TOO_LARGE' : 'INVALID_IMAGE', tooBig ? { maxPixels: MAX_LOGO_INPUT_PIXELS } : undefined);
  }
}

function fileFor(key: string): string {
  if (!LOGO_KEY.test(key)) throw new Error('logo: invalid key');
  const dir = process.env.STORAGE_DIR;
  if (!dir) throw new Error('STORAGE_DIR is not set (see .env.example, Lane 4)');
  return path.join(path.resolve(dir), 'logos', key);
}

export const newLogoKey = () => `${randomUUID()}.png`;

/** Atomic: temp file in the same folder, then rename. */
export async function putLogo(key: string, png: Buffer): Promise<void> {
  const file = fileFor(key);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, png, { flag: 'wx' });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export const getLogo = (key: string): Promise<Buffer> => readFile(fileFor(key));
export const deleteLogo = (key: string): Promise<void> => rm(fileFor(key), { force: true });
