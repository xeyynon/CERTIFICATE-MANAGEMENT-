// Field-placement maths for the template editor. All layout values are PDF points (1/72 inch),
// measured from the page's top-left corner, exactly as the server renderer reads them (DEC-006).
// The editor only draws boxes; the real look comes from the server's PDF preview.

export type Align = 'left' | 'center' | 'right';
export type TextField = {
  key: string;
  kind: 'text';
  x: number;
  y: number;
  width: number;
  align: Align;
  fontSize: number;
  color: string;
  font: 'sans' | 'serif';
};
export type QrField = { key: 'qr'; kind: 'qr'; x: number; y: number; size: number };
export type LayoutField = TextField | QrField;
export type TemplateLayout = { version: 1; fields: LayoutField[]; showVerifyDomain: boolean };
export type PageSize = { widthPt: number; heightPt: number };

/** Line box of a text field: the renderer's line height is about 1.2 x the font size. */
export const LINE_HEIGHT = 1.2;
export const FONT_SIZE_MIN = 6;
export const FONT_SIZE_MAX = 96; // the server's limit (templates/layout.ts)
export const QR_MIN = 36; // half an inch; smaller codes scan badly from paper
export const WIDTH_MIN = 20;
/** The default ink for new text fields (the token file holds UI colours; this is certificate ink). */
export const DEFAULT_INK = '#000000';

/** Pixels on screen per PDF point, for a page drawn `displayWidthPx` wide. */
export function pxPerPt(page: PageSize, displayWidthPx: number): number {
  return displayWidthPx > 0 && page.widthPt > 0 ? displayWidthPx / page.widthPt : 0;
}

export function ptToPx(pt: number, scale: number): number {
  return pt * scale;
}

/** Screen pixels back to points, rounded to 0.1 pt so saved layouts stay readable. */
export function pxToPt(px: number, scale: number): number {
  if (scale <= 0) return 0;
  return round1(px / scale);
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** The box a field occupies on the page, in points. */
export function fieldBox(f: LayoutField): { x: number; y: number; w: number; h: number } {
  if (f.kind === 'qr') return { x: f.x, y: f.y, w: f.size, h: f.size };
  return { x: f.x, y: f.y, w: f.width, h: round1(f.fontSize * LINE_HEIGHT) };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), Math.max(lo, hi));

/**
 * Keeps a field inside the page: sizes within their limits first, then the position so the whole
 * box fits. Non-finite input (an emptied number box) falls back to the field's minimum.
 */
export function clampField<F extends LayoutField>(f: F, page: PageSize): F {
  const num = (n: number, fallback: number) => (Number.isFinite(n) ? n : fallback);
  if (f.kind === 'qr') {
    const size = round1(clamp(num(f.size, QR_MIN), QR_MIN, Math.min(page.widthPt, page.heightPt)));
    return {
      ...f,
      size,
      x: round1(clamp(num(f.x, 0), 0, page.widthPt - size)),
      y: round1(clamp(num(f.y, 0), 0, page.heightPt - size)),
    };
  }
  const t = f as TextField;
  const width = round1(clamp(num(t.width, WIDTH_MIN), WIDTH_MIN, page.widthPt));
  const fontSize = round1(clamp(num(t.fontSize, FONT_SIZE_MIN), FONT_SIZE_MIN, FONT_SIZE_MAX));
  const h = fontSize * LINE_HEIGHT;
  return {
    ...f,
    width,
    fontSize,
    x: round1(clamp(num(t.x, 0), 0, page.widthPt - width)),
    y: round1(clamp(num(t.y, 0), 0, page.heightPt - h)),
  };
}

export function moveBy<F extends LayoutField>(f: F, dxPt: number, dyPt: number, page: PageSize): F {
  return clampField({ ...f, x: f.x + dxPt, y: f.y + dyPt }, page);
}

/** Keyboard step: 1 pt, or 10 pt with Shift. */
export const NUDGE_PT = 1;
export const NUDGE_SHIFT_PT = 10;

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** The moved field for an arrow key, or null when the key is not an arrow (let it through). */
export function nudge<F extends LayoutField>(f: F, key: string, shift: boolean, page: PageSize): F | null {
  const dir = ARROWS[key];
  if (!dir) return null;
  const step = shift ? NUDGE_SHIFT_PT : NUDGE_PT;
  return moveBy(f, dir[0] * step, dir[1] * step, page);
}

/** A new field centred on the page. */
export function newField(key: string, page: PageSize): LayoutField {
  if (key === 'qr') {
    const size = 72;
    return clampField({ key: 'qr', kind: 'qr', size, x: (page.widthPt - size) / 2, y: (page.heightPt - size) / 2 }, page);
  }
  const width = Math.min(360, page.widthPt);
  const fontSize = 24;
  return clampField(
    {
      key,
      kind: 'text',
      x: (page.widthPt - width) / 2,
      y: (page.heightPt - fontSize * LINE_HEIGHT) / 2,
      width,
      align: 'center',
      fontSize,
      color: DEFAULT_INK,
      font: 'sans',
    },
    page,
  );
}

/** The x where text starts inside its box, for an SVG `text-anchor` that matches the alignment. */
export function textAnchorX(f: TextField): { x: number; anchor: 'start' | 'middle' | 'end' } {
  if (f.align === 'center') return { x: round1(f.x + f.width / 2), anchor: 'middle' };
  if (f.align === 'right') return { x: round1(f.x + f.width), anchor: 'end' };
  return { x: f.x, anchor: 'start' };
}

export function isHexColour(s: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(s);
}

const NAMED_SIZES: Array<[string, number, number]> = [
  ['A4', 595.28, 841.89],
  ['A5', 419.53, 595.28],
  ['Letter', 612, 792],
];

/** "A4 landscape (842 × 595 pt)" or just "700 × 500 pt" for other sizes (2 pt tolerance). */
export function pageSizeName(page: PageSize): string {
  const dims = `${Math.round(page.widthPt)} × ${Math.round(page.heightPt)} pt`;
  const near = (a: number, b: number) => Math.abs(a - b) <= 2;
  for (const [name, w, h] of NAMED_SIZES) {
    if (near(page.widthPt, w) && near(page.heightPt, h)) return `${name} portrait (${dims})`;
    if (near(page.widthPt, h) && near(page.heightPt, w)) return `${name} landscape (${dims})`;
  }
  return dims;
}

/** Reads a typed number ("12.5", " 40 "); null when it isn't one, so the box can revert. */
export function parsePt(text: string): number | null {
  const t = text.trim().replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}
