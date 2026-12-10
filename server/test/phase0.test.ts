import { randomBytes } from 'node:crypto';
import { appendFile, copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { MIGRATIONS_DIR, migrate } from '../src/db/migrate.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { events } from '../src/db/schema.js';
import { withTenant } from '../src/db/tenant.js';
import { QUEUES, createBoss } from '../src/jobs.js';
import { urls } from './db-urls.js';

let owner: pg.Client;
let appPool: Pool;
let verifyPool: Pool;
let tenantA: string;
let tenantB: string;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-app');
  verifyPool = createPool(urls.verify, 'cm-test-verify');
  // Tenants are created by the owner (the app role has no INSERT on tenants).
  const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Tenant A'), ('Tenant B') RETURNING id");
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
  await owner.query('INSERT INTO events (tenant_id, name) VALUES ($1, $2), ($3, $4)', [tenantA, 'A course', tenantB, 'B course']);
});

afterAll(async () => {
  await owner?.end();
  await appPool?.end();
  await verifyPool?.end();
});

describe('Phase 0 exit tests', () => {
  it('health answers 200 after a real query, as the app role and as the verify role', async () => {
    const web = await request(createApp({ role: 'web', pool: appPool })).get('/api/health');
    expect(web.status).toBe(200);
    expect(web.body).toEqual({ status: 'ok', role: 'web' });
    const verify = await request(createApp({ role: 'verify', pool: verifyPool })).get('/api/health');
    expect(verify.status).toBe(200);
  });

  it('health answers 503 when the database is unreachable', async () => {
    const dead = createPool('postgres://cm_app:x@127.0.0.1:1/none', 'cm-test-dead', 1);
    const res = await request(createApp({ role: 'web', pool: dead })).get('/api/health');
    expect(res.status).toBe(503);
    await dead.end();
  });

  it('RLS: as tenant A the app role sees only A rows and cannot write B rows', async () => {
    const rows = await withTenant(appPool, tenantA, ({ db }) => db.select().from(events));
    expect(rows.map((r) => r.tenantId)).toEqual([tenantA]);

    await expect(
      withTenant(appPool, tenantA, ({ db }) => db.insert(events).values({ tenantId: tenantB, name: 'sneaky' })),
    ).rejects.toMatchObject({ cause: { code: '42501' } }); // new row violates row-level security policy
  });

  it('RLS: with no tenant set the app role sees 0 rows, on events and on tenants', async () => {
    expect((await appPool.query('SELECT * FROM events')).rowCount).toBe(0);
    expect((await appPool.query('SELECT * FROM tenants')).rowCount).toBe(0);
  });

  it('RLS: the tenant setting does not leak to the next user of a pooled connection', async () => {
    const single = createPool(urls.app, 'cm-test-single', 1);
    await withTenant(single, tenantA, ({ db }) => db.select().from(events));
    expect((await single.query('SELECT * FROM events')).rowCount).toBe(0);
    await single.end();
  });

  it('the app role cannot create tenants or bypass RLS', async () => {
    await expect(appPool.query("INSERT INTO tenants (name) VALUES ('x')")).rejects.toMatchObject({ code: '42501' });
    const r = await owner.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'cm_app'",
    );
    expect(r.rows[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  describe('jobs are enqueued in the same transaction as the row that causes them', () => {
    let boss: PgBoss;
    beforeAll(async () => {
      boss = createBoss(urls.app, { worker: false });
      await boss.start();
    });
    afterAll(async () => {
      await boss?.stop({ graceful: false });
    });

    it('a job sent inside a transaction that rolls back never exists', async () => {
      let jobId: string | null = null;
      await expect(
        withTenant(appPool, tenantA, async ({ db, jobs }) => {
          await db.insert(events).values({ tenantId: tenantA, name: 'rolled back' });
          jobId = await boss.send(QUEUES.ping, { n: 1 }, { db: jobs });
          throw new Error('abort');
        }),
      ).rejects.toThrow('abort');
      expect(jobId).toBeTruthy();
      expect(await boss.getJobById(QUEUES.ping, jobId!)).toBeNull();
      const leftover = await owner.query("SELECT 1 FROM events WHERE name = 'rolled back'");
      expect(leftover.rowCount).toBe(0);
    });

    it('a job sent inside a committed transaction exists with its row', async () => {
      const jobId = await withTenant(appPool, tenantA, async ({ db, jobs }) => {
        await db.insert(events).values({ tenantId: tenantA, name: 'committed' });
        return boss.send(QUEUES.ping, { n: 2 }, { db: jobs });
      });
      expect(jobId).toBeTruthy();
      const job = await boss.getJobById<{ n: number }>(QUEUES.ping, jobId!);
      expect(job?.data).toEqual({ n: 2 });
    });
  });

  describe('verify role', () => {
    it('gets a permission error on tenant tables', async () => {
      await expect(verifyPool.query('SELECT * FROM events')).rejects.toMatchObject({ code: '42501' });
      await expect(verifyPool.query('SELECT * FROM tenants')).rejects.toMatchObject({ code: '42501' });
      await expect(verifyPool.query('SELECT * FROM pgboss.job')).rejects.toMatchObject({ code: '42501' });
    });

    it('can read a public credential by its random id, and cannot write', async () => {
      const id = randomBytes(16).toString('base64url');
      expect(id).toHaveLength(22);
      await appPool.query("INSERT INTO public_credentials (public_id, status, credential_jwt) VALUES ($1, 'VALID', 'x.y.z')", [id]);
      const r = await verifyPool.query('SELECT status FROM public_credentials WHERE public_id = $1', [id]);
      expect(r.rows).toEqual([{ status: 'VALID' }]);
      await expect(verifyPool.query("UPDATE public_credentials SET status = 'REVOKED'")).rejects.toMatchObject({ code: '42501' });
    });

    it('public ids must be 22 base64url characters (128 bits), so sequential numbers are refused', async () => {
      await expect(
        appPool.query("INSERT INTO public_credentials (public_id, status, credential_jwt) VALUES ('CERT-2026-000001', 'VALID', 'x')"),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('migrate is idempotent: a second run applies nothing and succeeds', async () => {
    const applied = await migrate({ ownerUrl: urls.owner, appUrl: urls.app, verifyUrl: urls.verify });
    expect(applied).toEqual([]);
  });

  describe('migrate refuses unsafe migration sets before changing anything (DEP-27)', () => {
    const copyMigrations = async (mutate: (dir: string) => Promise<void>) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'cm-mig-'));
      for (const f of await readdir(MIGRATIONS_DIR)) await copyFile(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
      await mutate(dir);
      return dir;
    };
    const run = (migrationsDir: string) => migrate({ ownerUrl: urls.owner, appUrl: urls.app, verifyUrl: urls.verify, migrationsDir });

    it('an applied migration edited afterwards', async () => {
      const dir = await copyMigrations((d) => appendFile(path.join(d, '0001_init.sql'), '\n-- edited\n'));
      await expect(run(dir)).rejects.toThrow(/0001_init.sql was edited/);
    });

    it('a new migration that sorts before an applied one', async () => {
      const dir = await copyMigrations((d) => writeFile(path.join(d, '0000_early.sql'), 'SELECT 1;'));
      await expect(run(dir)).rejects.toThrow(/0000_early.sql is out of order/);
      const r = await owner.query("SELECT 1 FROM schema_migrations WHERE name = '0000_early.sql'");
      expect(r.rowCount).toBe(0);
    });

    it('an applied migration whose file is gone', async () => {
      const dir = await copyMigrations((d) => rm(path.join(d, '0001_init.sql')));
      await expect(run(dir)).rejects.toThrow(/0001_init.sql was applied but its file is missing/);
    });

    it('records a checksum for every applied migration', async () => {
      const r = await owner.query('SELECT count(*)::int AS n FROM schema_migrations WHERE checksum IS NULL');
      expect(r.rows[0].n).toBe(0);
    });
  });

  it('migrate refuses URLs that do not use the fixed role names', async () => {
    await expect(migrate({ ownerUrl: urls.owner, appUrl: urls.owner, verifyUrl: urls.verify })).rejects.toThrow(/cm_app/);
  });
});
