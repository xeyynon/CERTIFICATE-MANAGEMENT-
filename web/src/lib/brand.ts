// Organisation branding (Phase 3, S3). The server decides (server/src/modules/branding/color.ts); this is the
// same rule, so Settings can show the result while a colour is being picked, before it is saved.
import { contrast } from './contrast';

export const MIN_BRAND_CONTRAST = 4.5;
export const LOGO_FORMATS = { accept: '.png,.jpg,.jpeg', words: 'PNG or JPEG' } as const;
/** Server limit (branding/logo.ts). */
export const LOGO_MAX_MB = 2;
export const isHexColor = (v: string | null | undefined): v is string => !!v && /^#[0-9a-fA-F]{6}$/.test(v);

export type InkChoice = { ink: string; ratio: number } | { ink: null; best: number };

/** Two decimals, rounded down, as the server reports them: 4.31 never shows as 4.5. */
const floor2 = (r: number) => Math.floor(r * 100) / 100;

/**
 * The better of the two text colours (`--brand-ink-light`, `--brand-ink-dark`) on `color`, or null with the
 * best ratio reached when neither gets to 4.5:1.
 */
export function inkOn(color: string, candidates: readonly [string, string]): InkChoice {
  const [a, b] = candidates.map((ink) => ({ ink, r: contrast(color, ink) })) as [{ ink: string; r: number }, { ink: string; r: number }];
  const pick = a.r >= b.r ? a : b;
  return pick.r >= MIN_BRAND_CONTRAST ? { ink: pick.ink, ratio: floor2(pick.r) } : { ink: null, best: floor2(pick.r) };
}

export const ratioWords = (r: number) => `${r.toFixed(2)}:1`;

/** A computed colour (the browser's functional red-green-blue form) to #rrggbb; null for anything else, including transparent colours. */
export function rgbToHex(rgb: string): string | null {
  const m = /^rgba?\(\s*(\d{1,3})[,\s]+(\d{1,3})[,\s]+(\d{1,3})\s*(?:[,/]\s*(1|1\.0+)\s*)?\)$/.exec(rgb.trim());
  if (!m) return null;
  const parts = [m[1], m[2], m[3]].map(Number);
  if (parts.some((v) => v > 255)) return null;
  return `#${parts.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** Plain words for the branding routes' refusals (server codes in branding/index.ts). */
export function brandErrorWords(code: string, detail: unknown): string | null {
  if (code === 'COLOR_LOW_CONTRAST') {
    const best = (detail as { best?: unknown } | undefined)?.best;
    return `Text can't be read on this colour${typeof best === 'number' ? `: the best text colour reaches ${ratioWords(best)}` : ''}, and 4.5:1 is needed. Pick a lighter or darker shade.`;
  }
  if (code === 'UNSUPPORTED_FILE_TYPE') return `This file is not a ${LOGO_FORMATS.words} image. An SVG logo has to be exported as PNG first.`;
  if (code === 'INVALID_IMAGE') return 'This image could not be read. It may be damaged; export it again as PNG.';
  if (code === 'IMAGE_TOO_LARGE') return 'This image has too many pixels. Export it smaller, for example 1000 px wide.';
  if (code === 'FILE_TOO_LARGE') return `The file is over ${LOGO_MAX_MB} MB. Export it smaller.`;
  return null;
}
