// Contract tests for migrations/0002_core.sql (lead-owned).
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, type Pool } from '../src/db/pool.js';
import { urls } from './db-urls.js';

const TENANT_TABLES = ['templates', 'template_versions', 'batches', 'recipients', 'status_lists', 'certificates', 'deliveries', 'audit_log'];
let owner: pg.Client;
let app: Pool;
let verify: Pool;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  app = createPool(urls.app, 'cm-test-core');
  verify = createPool(urls.verify, 'cm-test-core-v');
});
afterAll(async () => {
  await owner?.end();
  await app?.end();
  await verify?.end();
});

describe('core schema contract', () => {
  it('every tenant table has RLS enabled and forced', async () => {
    const r = await owner.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      'SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1)',
      [TENANT_TABLES],
    );
    expect(r.rows).toHaveLength(TENANT_TABLES.length);
    for (const row of r.rows) expect([row.relname, row.relrowsecurity, row.relforcerowsecurity]).toEqual([row.relname, true, true]);
  });

  it('the app role sees no tenant rows without a tenant set', async () => {
    for (const t of TENANT_TABLES) expect((await app.query(`SELECT 1 FROM ${t}`)).rowCount).toBe(0);
  });

  it('the verify role reads only the public projections', async () => {
    for (const t of ['public_credentials', 'public_status_lists', 'public_keys']) await verify.query(`SELECT 1 FROM ${t} LIMIT 1`);
    for (const t of TENANT_TABLES) await expect(verify.query(`SELECT 1 FROM ${t}`)).rejects.toMatchObject({ code: '42501' });
  });

  it('audit_log is append-only, even for the owner', async () => {
    const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Audit tenant') RETURNING id");
    const tenantId = t.rows[0]!.id;
    await owner.query("INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id) VALUES ($1, 'test', 'x', 'y', 'z')", [tenantId]);
    await expect(owner.query("UPDATE audit_log SET action = 'changed'")).rejects.toThrow(/append-only/);
    await expect(owner.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
  });

  it('public_keys refuses a private JWK', async () => {
    await expect(
      owner.query(`INSERT INTO public_keys (kid, public_jwk) VALUES ('test-kid-0001', '{"kty":"OKP","crv":"Ed25519","x":"a","d":"secret"}')`),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
