// Lane 5: render cost per certificate. Logs a number; no threshold (CI machines vary).
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { TemplateLayout } from '../src/contracts.js';
import { log } from '../src/log.js';
import { createRenderer } from '../src/modules/render/index.js';

const N = 200;

describe('renderer: performance', () => {
  it(`logs ms per certificate over ${N} renders with a full-page JPEG background`, async () => {
    // A template-like 2000 x 1414 px background (A4 landscape at ~170 dpi): gradient + frame, q85.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1414"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f6f1e3"/><stop offset="1" stop-color="#dfe8f1"/></linearGradient></defs><rect width="2000" height="1414" fill="url(#g)"/><rect x="40" y="40" width="1920" height="1334" fill="none" stroke="#1d3557" stroke-width="18"/><circle cx="1000" cy="1150" r="120" fill="#a8863a" opacity="0.4"/></svg>`;
    const backgroundJpeg = await sharp(Buffer.from(svg)).jpeg({ quality: 85 }).toBuffer();
    const layout: TemplateLayout = {
      version: 1,
      showVerifyDomain: true,
      fields: [
        { key: 'programme.credential_title', kind: 'text', x: 100, y: 80, width: 642, align: 'center', fontSize: 28, color: '#1d3557', font: 'serif' },
        { key: 'recipient.full_name', kind: 'text', x: 121, y: 200, width: 600, align: 'center', fontSize: 36, color: '#000000', font: 'sans' },
        { key: 'issued_on', kind: 'text', x: 100, y: 400, width: 300, align: 'left', fontSize: 14, color: '#333333', font: 'sans' },
        { key: 'qr', kind: 'qr', x: 700, y: 420, size: 100 },
      ],
    };
    const names = ['Priya Sharma', 'श्री प्रिया क्षत्रिय', 'கார்த்திகேயன் சுப்பிரமணியம்', 'রবীন্দ্রনাথ'];
    const r = createRenderer();
    const render = (i: number) =>
      r.renderPdf({
        pageWidthPt: 842,
        pageHeightPt: 595,
        backgroundJpeg,
        layout,
        values: { 'recipient.full_name': `${names[i % names.length]} ${i}`, 'programme.credential_title': 'Certificate of Completion', issued_on: '9 December 2026' },
        verifyUrl: `https://verify.example.org/v/${String(i).padStart(22, 'A')}`,
        verifyDomain: 'verify.example.org',
      });
    await render(0); // warm-up
    let bytes = 0;
    const t0 = performance.now();
    for (let i = 1; i <= N; i++) bytes += (await render(i)).length;
    const msPerCert = (performance.now() - t0) / N;
    log('info', 'render.perf', {
      n: N,
      msPerCert: Number(msPerCert.toFixed(1)),
      kbPerCert: Number((bytes / N / 1024).toFixed(1)),
      backgroundKb: Number((backgroundJpeg.length / 1024).toFixed(1)),
      node: process.version,
    });
    expect(bytes).toBeGreaterThan(N * backgroundJpeg.length);
  });
});
