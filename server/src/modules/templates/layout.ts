// Layout validation and the default layout (lane 4). Units are PDF points, origin top-left.
import { z } from 'zod';
import { HttpError, LAYOUT_TEXT_KEYS, type TemplateLayout } from '../../contracts.js';

export const MAX_FIELDS = 30;

/** The values a text field can bind to: exactly LAYOUT_TEXT_KEYS (contracts.ts) plus `fields.<column>`. */
/** `fields.<sheet column>`: a column name of letters, digits, space, `_`, `-`, `.` (1-64 characters). */
export const SHEET_KEY = /^fields\.[\p{L}\p{N}_][\p{L}\p{N}\p{M} _.-]{0,63}$/u;

export function isTextKey(key: string): boolean {
  return (LAYOUT_TEXT_KEYS as readonly string[]).includes(key) || SHEET_KEY.test(key);
}

const point = z.number().finite().min(0).max(14_400); // 200 in: far beyond any page we create

const TextFieldSchema = z.strictObject({
  key: z.string().max(80).refine(isTextKey, { message: 'unknown key' }),
  kind: z.literal('text'),
  x: point,
  y: point,
  width: z.number().finite().min(10).max(14_400),
  align: z.enum(['left', 'center', 'right']),
  fontSize: z.number().finite().min(6).max(96),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  font: z.enum(['sans', 'serif']),
});

const QrFieldSchema = z.strictObject({
  key: z.literal('qr'),
  kind: z.literal('qr'),
  x: point,
  y: point,
  size: z.number().finite().min(36).max(600), // 36 pt = 0.5 in, the smallest size that scans reliably when printed
});

const LayoutSchema = z.strictObject({
  version: z.literal(1),
  fields: z.array(z.discriminatedUnion('kind', [TextFieldSchema, QrFieldSchema])).max(MAX_FIELDS),
  showVerifyDomain: z.boolean(),
});

export type LayoutIssue = { path: string; code: string };

/**
 * Parses a layout for a page of the given size. Throws 422 INVALID_LAYOUT with `{ issues: [{ path, code }] }`.
 * A text field's box (x..x+width, y..y+fontSize) and a QR square must lie inside the page.
 */
export function parseLayout(input: unknown, page: { widthPt: number; heightPt: number }): TemplateLayout {
  const parsed = LayoutSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code }));
    throw new HttpError(422, 'INVALID_LAYOUT', { issues });
  }
  const layout = parsed.data;
  const issues: LayoutIssue[] = [];
  let qrCount = 0;
  layout.fields.forEach((f, i) => {
    const w = f.kind === 'qr' ? f.size : f.width;
    const h = f.kind === 'qr' ? f.size : f.fontSize;
    if (f.x + w > page.widthPt || f.y + h > page.heightPt) issues.push({ path: `fields.${i}`, code: 'outside_page' });
    if (f.kind === 'qr' && ++qrCount > 1) issues.push({ path: `fields.${i}`, code: 'more_than_one_qr' });
  });
  if (issues.length) throw new HttpError(422, 'INVALID_LAYOUT', { issues });
  return layout;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** The layout a new template starts with: name centred, then role, event, date; QR bottom-right. */
export function defaultLayout(widthPt: number, heightPt: number): TemplateLayout {
  const margin = round(widthPt * 0.1);
  const width = round(widthPt - 2 * margin);
  const text = (key: string, yFrac: number, fontSize: number, font: 'sans' | 'serif') => ({
    key,
    kind: 'text' as const,
    x: margin,
    y: round(heightPt * yFrac),
    width,
    align: 'center' as const,
    fontSize,
    color: '#1a1a1a',
    font,
  });
  const size = round(Math.max(48, Math.min(widthPt, heightPt) * 0.14));
  const edge = round(Math.min(widthPt, heightPt) * 0.05);
  return {
    version: 1,
    fields: [
      text('recipient.full_name', 0.4, 32, 'serif'),
      text('role', 0.5, 18, 'sans'),
      text('event.name', 0.56, 16, 'sans'),
      text('issued_on', 0.63, 12, 'sans'),
      // 14 pt kept free under the QR for the printed verify domain.
      { key: 'qr', kind: 'qr', x: round(widthPt - edge - size), y: round(heightPt - edge - 14 - size), size },
    ],
    showVerifyDomain: true,
  };
}
