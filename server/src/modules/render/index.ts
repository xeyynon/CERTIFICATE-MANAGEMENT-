// Lane 5: the one PDF renderer for preview and output (DEC-006). PDFKit shapes Indic text through
// fontkit; we pick a bundled Noto font per script run (server/assets/fonts, OFL, see its README).
import { readFileSync } from 'node:fs';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import type { QrField, RenderInput, Renderer, TextField } from '../../contracts.js';

/** Thrown for input the renderer cannot draw. Carries no field values (they may be personal data). */
export class RenderInputError extends Error {
  override name = 'RenderInputError';
}

type Script = 'latin' | 'deva' | 'beng' | 'taml';
type Run = { script: Script; text: string };

// Same relative path from src/modules/render and dist/modules/render.
const FONT_DIR = new URL('../../../assets/fonts/', import.meta.url);
const FONT_FILES = {
  'sans-latin': 'NotoSans-Regular.ttf',
  'serif-latin': 'NotoSerif-Regular.ttf',
  deva: 'NotoSansDevanagari-Regular.ttf',
  beng: 'NotoSansBengali-Regular.ttf',
  taml: 'NotoSansTamil-Regular.ttf',
} as const;
export type FontName = keyof typeof FONT_FILES;

/** Noto Sans ascender and line height (ascender - descender) in em. One reference for every script,
 *  so mixed-script runs share a baseline: baseline = y + ASCENT * size. */
const ASCENT = 1.069;
const LINE_HEIGHT = 1.362;
/** Shrink a line down to this share of the layout font size before wrapping to a second line. */
export const FLOOR = 0.6;
/** QR quiet zone in modules (ISO/IEC 18004 asks for 4). `size` includes it. */
const QUIET = 4;
const HEX = /^#[0-9a-fA-F]{6}$/;
// shortcut: serif applies to Latin only (no Noto Serif Indic bundled); add Noto Serif Devanagari/Tamil/Bengali if users ask.

/** Script of a code point; null = takes the script of the run it sits in (space, ZWNJ, ZWJ, dandas). */
function scriptOf(cp: number): Script | null {
  if (cp === 0x20 || cp === 0x200c || cp === 0x200d || cp === 0x964 || cp === 0x965) return null;
  if ((cp >= 0x900 && cp <= 0x97f) || (cp >= 0xa8e0 && cp <= 0xa8ff) || (cp >= 0x1cd0 && cp <= 0x1cff)) return 'deva';
  if (cp >= 0x980 && cp <= 0x9ff) return 'beng';
  if ((cp >= 0xb80 && cp <= 0xbff) || (cp >= 0x11fc0 && cp <= 0x11fff)) return 'taml';
  // Latin, Greek, Cyrillic, digits, punctuation. Other scripts (Telugu, Arabic, CJK...) have no
  // bundled font and draw as .notdef boxes: known limit, see the lane report.
  return 'latin';
}

/** Splits text into runs of one script; spaces and joiners stay inside the run they follow. */
export function splitRuns(text: string): Run[] {
  const runs: Run[] = [];
  let lead = '';
  for (const ch of text) {
    const s = scriptOf(ch.codePointAt(0)!);
    const last = runs.at(-1);
    if (s === null) {
      if (last) last.text += ch;
      else lead += ch;
    } else if (last?.script === s) last.text += ch;
    else {
      runs.push({ script: s, text: lead + ch });
      lead = '';
    }
  }
  if (lead) runs.push({ script: 'latin', text: lead });
  return runs;
}

function fontFor(script: Script, family: TextField['font']): FontName {
  if (script === 'latin') return family === 'serif' ? 'serif-latin' : 'sans-latin';
  return script;
}

/** Width of one line at `size`, each run measured with its own font. */
export function lineWidth(doc: PDFKit.PDFDocument, text: string, family: TextField['font'], size: number): number {
  let w = 0;
  for (const r of splitRuns(text)) w += doc.font(fontFor(r.script, family)).fontSize(size).widthOfString(r.text);
  return w;
}

/**
 * Fits text into `width`: full size if it fits; else shrink down to FLOOR x size; else wrap at the
 * space that best balances two lines; if that still overflows (or there is no space to wrap at), keep
 * shrinking. Never overflows, never truncates. Exported for tests.
 */
export function fitText(
  doc: PDFKit.PDFDocument,
  text: string,
  family: TextField['font'],
  size: number,
  width: number,
): { lines: string[]; size: number } {
  const w = lineWidth(doc, text, family, size);
  if (w <= width) return { lines: [text], size };
  const one = (size * width) / w;
  const spaces = [...text.matchAll(/ /g)].map((m) => m.index);
  if (one >= size * FLOOR || spaces.length === 0) return { lines: [text], size: one };
  let best = { lines: [text], widest: w };
  for (const i of spaces) {
    const lines = [text.slice(0, i), text.slice(i + 1)];
    const widest = Math.max(...lines.map((l) => lineWidth(doc, l, family, size)));
    if (widest < best.widest) best = { lines, widest };
  }
  return { lines: best.lines, size: Math.min(size, (size * width) / best.widest) };
}

function drawText(doc: PDFKit.PDFDocument, f: TextField, raw: string): void {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return;
  const { lines, size } = fitText(doc, text, f.font, f.fontSize, f.width);
  lines.forEach((line, i) => {
    const w = lineWidth(doc, line, f.font, size);
    let x = f.align === 'left' ? f.x : f.align === 'right' ? f.x + f.width - w : f.x + (f.width - w) / 2;
    const baseline = f.y + ASCENT * size + i * LINE_HEIGHT * size;
    // ActualText keeps copy/search text in logical order (glyphs of Indic scripts are in visual order).
    doc.markContent('Span', { actual: line });
    for (const r of splitRuns(line)) {
      doc.font(fontFor(r.script, f.font)).fontSize(size).fillColor(f.color);
      doc.text(r.text, x, baseline, { lineBreak: false, baseline: 'alphabetic' });
      x += doc.widthOfString(r.text);
    }
    doc.endMarkedContent();
  });
}

function drawQr(doc: PDFKit.PDFDocument, f: QrField, url: string, domain: string | null): void {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const n = modules.size;
  const m = f.size / (n + 2 * QUIET);
  doc.rect(f.x, f.y, f.size, f.size).fill('#ffffff');
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!modules.get(r, c)) continue;
      const start = c;
      while (c + 1 < n && modules.get(r, c + 1)) c++;
      doc.rect(f.x + (QUIET + start) * m, f.y + (QUIET + r) * m, (c - start + 1) * m, m);
    }
  }
  doc.fill('#000000');
  if (domain) {
    const fontSize = Math.max(6, f.size * 0.07);
    drawText(doc, { key: 'qr', kind: 'text', x: f.x, y: f.y + f.size + 2, width: f.size, align: 'center', fontSize, color: '#000000', font: 'sans' }, domain);
  }
}

function check(input: RenderInput): void {
  const bad = (what: string) => {
    throw new RenderInputError(`render: invalid ${what}`);
  };
  const positive = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0;
  if (!positive(input.pageWidthPt) || !positive(input.pageHeightPt) || input.pageWidthPt > 14400 || input.pageHeightPt > 14400) bad('page size');
  const j = input.backgroundJpeg;
  if (!Buffer.isBuffer(j) || j.length < 4 || j[0] !== 0xff || j[1] !== 0xd8 || j[2] !== 0xff) bad('background (not a JPEG)');
  for (const f of input.layout.fields) {
    if (f.kind === 'qr') {
      if (!positive(f.size)) bad('QR size');
      if (!input.verifyUrl) bad('verify URL');
    } else {
      if (!positive(f.width) || !positive(f.fontSize)) bad('text field size');
      if (!HEX.test(f.color)) bad('colour');
    }
  }
}

/** A parsed font, as PDFKit's font factory accepts it (anything with a `layout` method). */
type ParsedFont = PDFKit.Mixins.PDFFontSource;
export type Fonts = Record<FontName, ParsedFont>;

/**
 * Reads and parses the bundled fonts once (about 1.25 MB). Passing PDFKit a Buffer makes every
 * document re-parse the font, and the first layout then parses GSUB/GPOS again: measured ~100 ms per
 * Latin or Devanagari certificate vs ~3 ms with a parsed font reused (2026-12-10, lane report).
 */
export function loadFonts(): Fonts {
  const probe = new PDFDocument();
  return Object.fromEntries(
    Object.entries(FONT_FILES).map(([name, file]) => {
      probe.font(readFileSync(new URL(file, FONT_DIR)));
      // shortcut: reads PDFKit's private `_font.font` (the fontkit font) because fontkit is not a
      // direct dependency; switch to `fontkit.create(buffer)` if the lead adds fontkit to server/package.json.
      return [name, (probe as unknown as { _font: { font: ParsedFont } })._font.font];
    }),
  ) as Fonts;
}

/** A page with the fonts registered (a font is embedded, as a subset, only when drawn). */
export function newDoc(width: number, height: number, fonts: Fonts): PDFKit.PDFDocument {
  // Deterministic bytes. PDFKit's only time input is info.CreationDate (it also seeds the file ID).
  // We fix it and make it non-enumerable, so PDFKit can still read it but leaves it out of the Info
  // dictionary: the file carries no date rather than a false one (XMP is not written at PDF 1.3).
  // compress: false because zlib output can differ between Node builds and CPUs; the JPEG is stored
  // as-is either way. Checked by test/render.test.ts (golden hashes, no /CreationDate).
  const doc = new PDFDocument({ size: [width, height], margin: 0, compress: false, info: { CreationDate: new Date(0) } });
  Object.defineProperty(doc.info, 'CreationDate', { enumerable: false });
  for (const [name, font] of Object.entries(fonts)) doc.registerFont(name, font);
  return doc;
}

export function createRenderer(): Renderer {
  const fonts = loadFonts();
  return {
    async renderPdf(input) {
      check(input);
      const doc = newDoc(input.pageWidthPt, input.pageHeightPt, fonts);
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      const done = new Promise<Buffer>((resolve, reject) => {
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
      });
      doc.image(input.backgroundJpeg, 0, 0, { width: input.pageWidthPt, height: input.pageHeightPt });
      for (const f of input.layout.fields) {
        if (f.kind === 'qr') drawQr(doc, f, input.verifyUrl, input.layout.showVerifyDomain ? input.verifyDomain : null);
        else {
          const v = input.values[f.key];
          if (typeof v === 'string') drawText(doc, f, v);
        }
      }
      doc.end();
      return done;
    },
  };
}
