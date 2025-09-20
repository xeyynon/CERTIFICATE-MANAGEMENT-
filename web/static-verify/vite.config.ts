// The static verify page (Phase 3, lane S2): a separate Vite app, no framework, no imports from web/src.
// Build: npm run build:static-verify -w web  ->  web/static-verify/dist (copied into STATIC_DIR by the publish worker).
// Test:  npx vitest run --config web/static-verify/vite.config.ts  (node env: same WebCrypto Ed25519 as browsers)
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/** Only this origin, nothing inline: no third-party requests even if a file were tampered with. */
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'";

// In the built page only: the dev server injects inline styles that this policy would block.
const cspMeta: Plugin = {
  name: 'static-verify-csp',
  apply: 'build',
  transformIndexHtml: (html) => html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
};

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: '/',
  plugins: [cspMeta],
  build: { outDir: 'dist', emptyOutDir: true, modulePreload: false, target: 'es2022', assetsInlineLimit: 0 },
  server: { port: 5182, strictPort: true },
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
});
