import { describe, expect, it } from 'vitest';
import { clampField, DEFAULT_INK, fieldBox, moveBy, newField, nudge, pageSizeName, parsePt, ptToPx, pxPerPt, pxToPt, textAnchorX, type QrField, type TextField } from './layout';

const A4_LANDSCAPE = { widthPt: 841.89, heightPt: 595.28 };
const text = (over: Partial<TextField> = {}): TextField => ({
  key: 'recipient.full_name', kind: 'text', x: 100, y: 200, width: 300, align: 'left', fontSize: 20, color: DEFAULT_INK, font: 'sans', ...over,
});
const qr = (over: Partial<QrField> = {}): QrField => ({ key: 'qr', kind: 'qr', x: 10, y: 10, size: 72, ...over });

describe('pt <-> px', () => {
  it('scales the page width to the drawn width', () => {
    expect(pxPerPt(A4_LANDSCAPE, 841.89)).toBe(1);
    expect(pxPerPt({ widthPt: 600, heightPt: 400 }, 300)).toBe(0.5);
  });
  it('gives 0 instead of Infinity for an undrawn page', () => {
    expect(pxPerPt({ widthPt: 600, heightPt: 400 }, 0)).toBe(0);
    expect(pxPerPt({ widthPt: 0, heightPt: 400 }, 300)).toBe(0);
    expect(pxToPt(50, 0)).toBe(0);
  });
  it('round-trips a point through pixels to 0.1 pt', () => {
    const scale = pxPerPt(A4_LANDSCAPE, 390);
    expect(pxToPt(ptToPx(123.4, scale), scale)).toBe(123.4);
  });
});

describe('fieldBox', () => {
  it('uses 1.2 x font size as the text line box', () => {
    expect(fieldBox(text({ fontSize: 20 }))).toEqual({ x: 100, y: 200, w: 300, h: 24 });
  });
  it('uses the size for both sides of a QR code', () => {
    expect(fieldBox(qr({ size: 80 }))).toEqual({ x: 10, y: 10, w: 80, h: 80 });
  });
});

describe('clampField keeps every field on the page', () => {
  it('pulls a text box back inside the right and bottom edges', () => {
    const f = clampField(text({ x: 800, y: 590 }), A4_LANDSCAPE);
    expect(f.x).toBe(541.9); // 841.89 - 300, rounded to 0.1
    expect(f.y).toBe(571.3); // 595.28 - 24
  });
  it('pulls a field back from negative positions', () => {
    const f = clampField(qr({ x: -20, y: -1 }), A4_LANDSCAPE);
    expect([f.x, f.y]).toEqual([0, 0]);
  });
  it('limits font size and width before placing the box', () => {
    const f = clampField(text({ fontSize: 500, width: 5 }), A4_LANDSCAPE);
    expect(f.fontSize).toBe(96);
    expect(f.width).toBe(20);
  });
  it('treats an emptied number box (NaN) as the minimum, never NaN', () => {
    const f = clampField(text({ fontSize: Number.NaN, x: Number.NaN }), A4_LANDSCAPE);
    expect(f.fontSize).toBe(6);
    expect(f.x).toBe(0);
  });
  it('keeps a QR code at least 36 pt', () => {
    expect(clampField(qr({ size: 10 }), A4_LANDSCAPE).size).toBe(36);
  });
});

describe('nudge', () => {
  it('moves 1 pt per arrow key', () => {
    expect(nudge(text(), 'ArrowRight', false, A4_LANDSCAPE)).toMatchObject({ x: 101, y: 200 });
    expect(nudge(text(), 'ArrowUp', false, A4_LANDSCAPE)).toMatchObject({ x: 100, y: 199 });
  });
  it('moves 10 pt with Shift', () => {
    expect(nudge(text(), 'ArrowLeft', true, A4_LANDSCAPE)).toMatchObject({ x: 90 });
    expect(nudge(text(), 'ArrowDown', true, A4_LANDSCAPE)).toMatchObject({ y: 210 });
  });
  it('stops at the page edge', () => {
    expect(nudge(text({ x: 3 }), 'ArrowLeft', true, A4_LANDSCAPE)).toMatchObject({ x: 0 });
  });
  it('returns null for keys that are not arrows, so Tab and Enter keep working', () => {
    expect(nudge(text(), 'Tab', false, A4_LANDSCAPE)).toBeNull();
    expect(nudge(text(), 'Enter', true, A4_LANDSCAPE)).toBeNull();
  });
  it('moveBy clamps a drag past the edge', () => {
    expect(moveBy(qr(), 5000, 5000, A4_LANDSCAPE)).toMatchObject({ x: 769.9, y: 523.3 });
  });
});

describe('newField', () => {
  it('centres a new text field on the page', () => {
    const f = newField('issuer.name', { widthPt: 600, heightPt: 400 }) as TextField;
    expect(f).toMatchObject({ kind: 'text', x: 120, width: 360, align: 'center' });
    expect(f.y).toBe(185.6);
  });
  it('makes a QR field for the qr key', () => {
    expect(newField('qr', { widthPt: 600, heightPt: 400 })).toEqual({ key: 'qr', kind: 'qr', size: 72, x: 264, y: 164 });
  });
});

describe('textAnchorX', () => {
  it('anchors at the start, middle or end of the box', () => {
    expect(textAnchorX(text({ align: 'left' }))).toEqual({ x: 100, anchor: 'start' });
    expect(textAnchorX(text({ align: 'center' }))).toEqual({ x: 250, anchor: 'middle' });
    expect(textAnchorX(text({ align: 'right' }))).toEqual({ x: 400, anchor: 'end' });
  });
});

describe('pageSizeName', () => {
  it('names A4 and Letter in either orientation', () => {
    expect(pageSizeName(A4_LANDSCAPE)).toBe('A4 landscape (842 × 595 pt)');
    expect(pageSizeName({ widthPt: 612, heightPt: 792 })).toBe('Letter portrait (612 × 792 pt)');
  });
  it('gives just the size for anything else', () => {
    expect(pageSizeName({ widthPt: 700, heightPt: 500 })).toBe('700 × 500 pt');
  });
});

describe('parsePt', () => {
  it('reads plain and decimal numbers, with a comma as the decimal mark too', () => {
    expect(parsePt(' 12.5 ')).toBe(12.5);
    expect(parsePt('12,5')).toBe(12.5);
    expect(parsePt('40')).toBe(40);
  });
  it('gives null for anything else so the box reverts instead of saving NaN', () => {
    expect(parsePt('')).toBeNull();
    expect(parsePt('12pt')).toBeNull();
    expect(parsePt('1e3')).toBeNull();
  });
});
