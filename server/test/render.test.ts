// Lane 5: renderer tests. No database. Golden hashes were frozen only after the outputs were
// rasterised and checked by eye (see MD/sessions/phase1/lane-05-render.md, "Tests").
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import type { RenderInput, TemplateLayout, TextField } from '../src/contracts.js';
import { FLOOR, RenderInputError, createRenderer, fitText, lineWidth, loadFonts, newDoc, splitRuns } from '../src/modules/render/index.js';

const BG = readFileSync(new URL('./fixtures/render/background.jpg', import.meta.url));
const renderer = createRenderer();
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const NAME: TextField = { key: 'recipient.full_name', kind: 'text', x: 121, y: 200, width: 600, align: 'center', fontSize: 36, color: '#000000', font: 'sans' };
const LAYOUT: TemplateLayout = {
  version: 1,
  showVerifyDomain: true,
  fields: [
    { key: 'programme.credential_title', kind: 'text', x: 100, y: 80, width: 642, align: 'center', fontSize: 28, color: '#1d3557', font: 'serif' },
    NAME,
    { key: 'issued_on', kind: 'text', x: 100, y: 400, width: 300, align: 'left', fontSize: 14, color: '#333333', font: 'sans' },
    { key: 'issuer.name', kind: 'text', x: 380, y: 400, width: 280, align: 'right', fontSize: 14, color: '#333333', font: 'serif' },
    { key: 'qr', kind: 'qr', x: 700, y: 420, size: 100 },
  ],
};
const LONG_NAME = 'Aleksandr Konstantinopolous-Venkataraghavan Subramaniam Chandrasekharan Bhattacharya Ramaswamy Iyengar Narayanaswami Raj';

function input(name: string | undefined, over: Partial<RenderInput> = {}): RenderInput {
  const values: Record<string, string> = {
    'programme.credential_title': 'Certificate of Completion',
    issued_on: '9 December 2026',
    'issuer.name': 'Example Institute of Technology',
  };
  if (name !== undefined) values['recipient.full_name'] = name;
  return {
    pageWidthPt: 842,
    pageHeightPt: 595,
    backgroundJpeg: BG,
    layout: LAYOUT,
    values,
    verifyUrl: 'https://verify.example.org/v/AbCdEfGhIjKlMnOpQrStUv',
    verifyDomain: 'verify.example.org',
    ...over,
  };
}

// ---- Small readers for the uncompressed PDF PDFKit writes (compress: false) ----
const text = (pdf: Buffer) => pdf.toString('latin1');

/** Resource name (F3) -> font name without the subset tag (NotoSans-Regular). */
function fontNames(pdf: Buffer): Map<string, string> {
  const s = text(pdf);
  const out = new Map<string, string>();
  for (const [, res, obj] of s.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const m = new RegExp(`\\n${obj} 0 obj\\n<<\\n/Type /Font\\n/Subtype /Type0\\n/BaseFont /[A-Z]{6}\\+([\\w-]+)`).exec(s);
    if (m) out.set(res!, m[1]!);
  }
  return out;
}

/** Every text-showing run: font, size, x/y of its Tm, and its glyph ids. */
function glyphRuns(pdf: Buffer): Array<{ font: string; size: number; x: number; y: number; glyphs: number[] }> {
  const names = fontNames(pdf);
  const runs = [];
  let font = '';
  let size = 0;
  let x = 0;
  let y = 0;
  for (const line of text(pdf).split('\n')) {
    let m;
    if ((m = /^\/(F\d+) ([\d.]+) Tf$/.exec(line))) [font, size] = [names.get(m[1]!) ?? m[1]!, Number(m[2])];
    else if ((m = /^1 0 0 1 ([\d.-]+) ([\d.-]+) Tm$/.exec(line))) [x, y] = [Number(m[1]), Number(m[2])];
    else if (line.endsWith(' TJ')) {
      const glyphs = [...line.matchAll(/<([0-9a-f]+)>/g)].flatMap(([, hex]) => hex!.match(/.{4}/g)!.map((g) => parseInt(g, 16)));
      runs.push({ font, size, x, y, glyphs });
    }
  }
  return runs;
}

/** ActualText strings (the logical text of each drawn line), decoded from PDF string syntax. */
function actualTexts(pdf: Buffer): string[] {
  const esc: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
  return [...text(pdf).matchAll(/\/ActualText \(((?:\\[\s\S]|[^\\)])*)\)/g)].map(([, raw]) => {
    const bytes = Buffer.from(raw!.replace(/\\([nrtbf()\\])/g, (_, c: string) => esc[c]!), 'latin1');
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return bytes.subarray(2).swap16().toString('utf16le');
    return bytes.toString('latin1');
  });
}

// ---- Golden PDFs ----
// sha256 of the whole file. Frozen 2026-12-09 on Windows 11, Node 24.24.0, pdfkit 0.21.0, qrcode 1.5.4,
// after rasterising each with PyMuPDF 1.28.2 and checking by eye. A change here means the output
// changed: look at the new rendering before updating (RENDER_GOLDEN_DIR=<dir> writes the PDFs).
const GOLDEN: Record<string, [string | undefined, string]> = {
  latin: ['Priya Sharma', '284ea1774008ffe3ecc344c0cbf8d91cbad556c0c2007b3eecd2d6056c88a281'],
  hindi: ['श्री प्रिया क्षत्रिय', 'b6887dc5b78bb4095fbaa8dc20a20f60bf83cb1c9576addb61fafca059fb6738'],
  tamil: ['கார்த்திகேயன்', '2d9fafc375a24fc265e79fb5af79c0492993eb37e3a2ca0beef694813a0d3bc2'],
  bengali: ['রবীন্দ্রনাথ', '129b98d9206e5da76b026909632c2c83bc065a37fe4fdf9ff90d0127d7b18ad6'],
  long120: [LONG_NAME, 'ce6af964d81a972875d0bb82d8ca7dbff58821f1eedc40a201cce72a41ea2d93'],
  empty: ['', '7d67518d905b286906bb4e4703e9644e2fb3f4e17eba62184bd9fc75b7882bb3'],
};

describe('renderer: golden output', () => {
  it('uses a 120-character name for the long case', () => {
    expect(LONG_NAME).toHaveLength(120);
  });

  for (const [label, [name, hash]] of Object.entries(GOLDEN)) {
    it(`renders the ${label} certificate to the frozen bytes`, async () => {
      const pdf = await renderer.renderPdf(input(name));
      if (process.env.RENDER_GOLDEN_DIR) writeFileSync(`${process.env.RENDER_GOLDEN_DIR}/${label}.pdf`, pdf);
      expect(sha(pdf)).toBe(hash);
    });
  }
});

describe('renderer: deterministic bytes', () => {
  it('gives the same bytes for the same input, after other renders and when run concurrently', async () => {
    const a = await renderer.renderPdf(input('श्री प्रिया क्षत्रिय'));
    await renderer.renderPdf(input('கார்த்திகேயன்'));
    const b = await createRenderer().renderPdf(input('श्री प्रिया क्षत्रिय'));
    const many = await Promise.all([1, 2, 3, 4].map(() => renderer.renderPdf(input('श्री प्रिया क्षत्रिय'))));
    for (const x of [b, ...many]) expect(x.equals(a)).toBe(true);
  });

  it('writes no creation or modification date and the page is the input size', async () => {
    const s = text(await renderer.renderPdf(input('Priya Sharma', { pageWidthPt: 595, pageHeightPt: 842 })));
    expect(s).not.toMatch(/CreationDate|ModDate/);
    expect(s).toContain('/MediaBox [0 0 595 842]');
  });
});

describe('renderer: Indic shaping uses the matching Noto font', () => {
  const cases: Array<[string, string, string]> = [
    ['Devanagari', 'श्री प्रिया क्षत्रिय', 'NotoSansDevanagari-Regular'],
    ['Tamil', 'கார்த்திகேயன்', 'NotoSansTamil-Regular'],
    ['Bengali', 'রবীন্দ্রনাথ', 'NotoSansBengali-Regular'],
  ];
  for (const [script, name, font] of cases) {
    it(`draws the ${script} name with ${font} and no .notdef glyph`, async () => {
      const runs = glyphRuns(await renderer.renderPdf(input(name))).filter((r) => r.size === NAME.fontSize);
      expect(runs.length).toBeGreaterThan(0);
      for (const r of runs) {
        expect(r.font).toBe(font);
        expect(r.glyphs).not.toContain(0);
      }
    });
  }

  it('splits a mixed-script name into one run per script, each in its own font on one baseline', async () => {
    const runs = glyphRuns(await renderer.renderPdf(input('Priya प्रिया கார்த்தி রবীন্দ্র'))).filter((r) => r.size === NAME.fontSize);
    const fonts = [...new Set(runs.map((r) => r.font))];
    expect(fonts).toEqual(['NotoSans-Regular', 'NotoSansDevanagari-Regular', 'NotoSansTamil-Regular', 'NotoSansBengali-Regular']);
    // A run may be split further by PDFKit for mark offsets; the first Tm of each font shares the baseline.
    const firstY = fonts.map((f) => runs.find((r) => r.font === f)!.y);
    expect(new Set(firstY).size).toBe(1);
    for (const r of runs) expect(r.glyphs).not.toContain(0);
  });

  it('keeps spaces, joiners and dandas in the run they follow', () => {
    expect(splitRuns('Priya प्रिया')).toEqual([
      { script: 'latin', text: 'Priya ' },
      { script: 'deva', text: 'प्रिया' },
    ]);
    expect(splitRuns('क्\u200Dष।')).toEqual([{ script: 'deva', text: 'क्\u200Dष।' }]);
    expect(splitRuns(' কি।')).toEqual([{ script: 'beng', text: ' কি।' }]);
  });

  it('uses Noto Serif for Latin in a serif field', async () => {
    const runs = glyphRuns(await renderer.renderPdf(input('x'))).filter((r) => r.size === 28);
    expect(runs.map((r) => r.font)).toEqual(['NotoSerif-Regular']);
  });

  it('known limit: a script with no bundled font (Telugu) still renders, as .notdef boxes', async () => {
    const runs = glyphRuns(await renderer.renderPdf(input('శ్రీనివాస్'))).filter((r) => r.size <= NAME.fontSize && r.size > 20);
    expect(runs.flatMap((r) => r.glyphs)).toContain(0);
  });
});

describe('renderer: text placement', () => {
  const doc = newDoc(842, 595, loadFonts());
  const fit = (t: string, size = 36, width = 600) => fitText(doc, t, 'sans', size, width);

  it('keeps a name that fits on one line at the layout size', () => {
    expect(fit('Priya Sharma')).toEqual({ lines: ['Priya Sharma'], size: 36 });
  });

  it('shrinks a slightly long name on one line, not below the floor, and it fits', () => {
    const t = 'கார்த்திகேயன் சுப்பிரமணியம்';
    const full = lineWidth(doc, t, 'sans', 36);
    const r = fit(t, 36, full * 0.8);
    expect(r.lines).toEqual([t]);
    expect(r.size).toBeLessThan(36);
    expect(r.size).toBeGreaterThanOrEqual(36 * FLOOR);
    expect(lineWidth(doc, t, 'sans', r.size)).toBeLessThanOrEqual(full * 0.8 + 1e-6);
  });

  it('wraps the 120-character name to two lines that fit, without dropping a character', () => {
    const r = fit(LONG_NAME);
    expect(r.lines).toHaveLength(2);
    expect(r.lines.join(' ')).toBe(LONG_NAME);
    for (const l of r.lines) expect(lineWidth(doc, l, 'sans', r.size)).toBeLessThanOrEqual(600 + 1e-6);
  });

  it('shrinks below the floor rather than overflow or truncate when there is nowhere to wrap', () => {
    const t = 'A'.repeat(200);
    const r = fit(t);
    expect(r.lines).toEqual([t]);
    expect(r.size).toBeLessThan(36 * FLOOR);
    expect(lineWidth(doc, t, 'sans', r.size)).toBeLessThanOrEqual(600 + 1e-6);
  });

  it('aligns left, centre and right inside the field width', async () => {
    const w = lineWidth(doc, 'Priya Sharma', 'sans', 36);
    for (const [align, x] of [['left', 121], ['center', 121 + (600 - w) / 2], ['right', 721 - w]] as const) {
      const layout: TemplateLayout = { version: 1, showVerifyDomain: false, fields: [{ ...NAME, align }] };
      const [run] = glyphRuns(await renderer.renderPdf(input('Priya Sharma', { layout })));
      expect(run!.x).toBeCloseTo(x, 2);
      // Baseline = y + Noto Sans ascender (1.069 em); PDF y counts from the bottom of the page.
      expect(run!.y).toBeCloseTo(595 - (200 + 1.069 * 36), 2);
    }
  });

  it('paints text in the field colour', async () => {
    const layout: TemplateLayout = { version: 1, showVerifyDomain: false, fields: [{ ...NAME, color: '#ff8000' }] };
    const s = text(await renderer.renderPdf(input('Priya Sharma', { layout })));
    expect(s).toMatch(/\n1 0\.50196\d* 0 scn\n/);
  });

  it('renders nothing for a missing, empty or blank value (never "undefined")', async () => {
    const without: TemplateLayout = { ...LAYOUT, fields: LAYOUT.fields.filter((f) => f.key !== NAME.key) };
    const reference = await renderer.renderPdf(input(undefined, { layout: without }));
    for (const v of [undefined, '', '   \n ']) expect((await renderer.renderPdf(input(v))).equals(reference)).toBe(true);
    expect(actualTexts(reference).join('|')).not.toMatch(/undefined|null/);
  });

  it('stores each line as ActualText in logical order, for copy and search', async () => {
    const texts = actualTexts(await renderer.renderPdf(input('श्री प्रिया क्षत्रिय')));
    expect(texts).toContain('श्री प्रिया क्षत्रिय');
  });
});

describe('renderer: QR code', () => {
  const QR_ONLY: TemplateLayout = { version: 1, showVerifyDomain: false, fields: [{ key: 'qr', kind: 'qr', x: 50, y: 60, size: 120 }] };

  it('draws the verify URL as QR modules (error correction M) inside a 4-module quiet zone', async () => {
    const url = 'https://verify.example.org/v/AbCdEfGhIjKlMnOpQrStUv';
    const s = text(await renderer.renderPdf(input(undefined, { layout: QR_ONLY, verifyUrl: url })));
    const rects = [...s.matchAll(/^([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re$/gm)].map((m) => m.slice(1).map(Number));
    expect(rects[0]).toEqual([50, 60, 120, 120]); // white backing square = the whole `size`
    const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
    const n = modules.size;
    const m = 120 / (n + 8);
    const drawn = new Set<string>();
    for (const [x, y, w] of rects.slice(1)) {
      const c0 = Math.round((x! - 50) / m) - 4;
      const r = Math.round((y! - 60) / m) - 4;
      for (let c = c0; c < c0 + Math.round(w! / m); c++) drawn.add(`${r},${c}`);
    }
    const expected = new Set<string>();
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (modules.get(r, c)) expected.add(`${r},${c}`);
    expect(drawn).toEqual(expected);
  });

  it('prints the verify domain under the QR only when the layout asks for it', async () => {
    const shown = await renderer.renderPdf(input(undefined, { layout: { ...QR_ONLY, showVerifyDomain: true } }));
    const hidden = await renderer.renderPdf(input(undefined, { layout: QR_ONLY }));
    expect(actualTexts(shown)).toEqual(['verify.example.org']);
    expect(actualTexts(hidden)).toEqual([]);
    const [run] = glyphRuns(shown);
    expect(run!.y).toBeLessThan(595 - (60 + 120)); // below the QR's bottom edge
  });
});

describe('renderer: rejects input it cannot draw, without echoing values', () => {
  const bad: Array<[string, Partial<RenderInput>]> = [
    ['a PNG background', { backgroundJpeg: Buffer.from('89504e470d0a1a0a0000', 'hex') }],
    ['a zero page width', { pageWidthPt: 0 }],
    ['a colour that is not #rrggbb', { layout: { ...LAYOUT, fields: [{ ...NAME, color: 'red' }] } }],
    ['a zero-width text field', { layout: { ...LAYOUT, fields: [{ ...NAME, width: 0 }] } }],
    ['a QR without a verify URL', { verifyUrl: '' }],
  ];
  for (const [what, over] of bad) {
    it(`throws RenderInputError for ${what}`, async () => {
      const err = await renderer.renderPdf(input('Priya Sharma', over)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RenderInputError);
      expect(String(err)).not.toContain('Priya');
    });
  }
});
