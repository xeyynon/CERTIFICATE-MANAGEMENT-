// Template background conversion (lane 4): done once at upload, so every render embeds a ready JPEG
// (research/07: ~8x less render CPU than embedding a PNG per certificate; DEC-006).
import { createHash } from 'node:crypto';
import sharp, { type OutputInfo } from 'sharp';
import { HttpError } from '../../contracts.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Long side of the stored JPEG: A4 at 300 dpi. */
export const MAX_LONG_SIDE_PX = 3508;
/** Decoded-size cap (A4 at 600 dpi is 34.8 M px). Stops a small, highly compressed file decoding to a huge bitmap. */
export const MAX_INPUT_PIXELS = 40_000_000;

const A4_LONG = 842;
const A4_SHORT = 595;
/** An image within 3% of A4's aspect gets an A4 page (the background is stretched by at most 3%). */
const A4_TOLERANCE = 0.03;
/** Narrower than 1:3 is refused: the page could not hold the default fields. */
const MAX_ASPECT = 3;
const MIN_LONG_SIDE_PX = 300;

/** 'png' | 'jpeg' from the first bytes, or null. The upload's name and declared type are never trusted. */
export function sniffImage(buf: Buffer): 'png' | 'jpeg' | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  return null;
}

/**
 * Page size in PDF points for an image of w x h pixels.
 * Rule: if the aspect is within 3% of A4's (842/595), the page is A4 (842x595 landscape, 595x842 portrait,
 * by which side is longer). Otherwise the long side is 842 pt and the short side follows the image's
 * aspect, so the background is never visibly stretched. Square images give 842x842.
 */
export function pageSizeFor(w: number, h: number): { widthPt: number; heightPt: number } {
  const landscape = w >= h;
  const long = landscape ? w : h;
  const short = landscape ? h : w;
  const aspect = long / short;
  const nearA4 = Math.abs(aspect / (A4_LONG / A4_SHORT) - 1) <= A4_TOLERANCE;
  const shortPt = nearA4 ? A4_SHORT : Math.round((A4_LONG * short * 100) / long) / 100;
  return landscape ? { widthPt: A4_LONG, heightPt: shortPt } : { widthPt: shortPt, heightPt: A4_LONG };
}

export type ConvertedBackground = { jpeg: Buffer; sha256: string; widthPx: number; heightPx: number; widthPt: number; heightPt: number };

/**
 * PNG/JPEG in, normalised JPEG out: auto-oriented, metadata stripped (sharp's default output keeps none),
 * alpha flattened onto white, long side <= 3508 px, quality 85. Throws 422 with a clear code.
 */
export async function convertBackground(input: Buffer): Promise<ConvertedBackground> {
  if (!sniffImage(input)) throw new HttpError(422, 'UNSUPPORTED_FILE_TYPE', { accepted: ['image/png', 'image/jpeg'] });
  let out: { data: Buffer; info: OutputInfo };
  try {
    out = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .autoOrient()
      .flatten({ background: '#ffffff' })
      .resize({ width: MAX_LONG_SIDE_PX, height: MAX_LONG_SIDE_PX, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer({ resolveWithObject: true });
  } catch (err) {
    // sharp's own text is never passed on or logged; it can echo file content.
    const tooBig = err instanceof Error && /pixel limit/i.test(String(err.message)); // hygiene-ok: matched, never logged or returned
    throw new HttpError(422, tooBig ? 'IMAGE_TOO_LARGE' : 'INVALID_IMAGE', tooBig ? { maxPixels: MAX_INPUT_PIXELS } : undefined);
  }
  const { width, height } = out.info;
  if (Math.max(width, height) < MIN_LONG_SIDE_PX || Math.max(width, height) / Math.min(width, height) > MAX_ASPECT) {
    throw new HttpError(422, 'IMAGE_DIMENSIONS_UNSUPPORTED', { minLongSidePx: MIN_LONG_SIDE_PX, maxAspect: MAX_ASPECT });
  }
  return {
    jpeg: out.data,
    sha256: createHash('sha256').update(out.data).digest('hex'),
    widthPx: width,
    heightPx: height,
    ...pageSizeFor(width, height),
  };
}
