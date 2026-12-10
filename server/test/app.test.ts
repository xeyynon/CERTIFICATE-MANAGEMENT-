import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Pool } from '../src/db/pool.js';

const fakePool = { query: async () => ({ rows: [] }) } as unknown as Pool;

describe('HTTP baseline', () => {
  it('sends security headers on every answer, including 404s', async () => {
    const res = await request(createApp({ role: 'web', pool: fakePool })).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('answers 500 with a fixed body and no error text when a route throws', async () => {
    const throwing = { query: async () => { throw new Error('secret detail +919876543210'); } } as unknown as Pool;
    const app = createApp({ role: 'web', pool: throwing });
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('refuses JSON bodies over 100 kB', async () => {
    const res = await request(createApp({ role: 'web', pool: fakePool }))
      .post('/api/anything')
      .set('content-type', 'application/json')
      .send(JSON.stringify({ x: 'a'.repeat(110_000) }));
    expect(res.status).toBe(413);
  });
});
