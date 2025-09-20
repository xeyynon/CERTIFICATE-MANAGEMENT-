import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// Port 5180 avoids other local stacks. /api goes to the server on 4100, or to VITE_API_TARGET
// (e.g. the dev mock: VITE_API_TARGET=http://127.0.0.1:4190, see dev/mock-api.mjs).
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const target = env.VITE_API_TARGET || 'http://127.0.0.1:4100';
  return {
    plugins: [react()],
    server: { port: 5180, strictPort: true, proxy: { '/api': target } },
    preview: { port: 5181, strictPort: true, proxy: { '/api': target } },
    test: { environment: 'node', include: ['src/**/*.test.ts'], css: { include: [/tokens\.css/] } },
  };
});
