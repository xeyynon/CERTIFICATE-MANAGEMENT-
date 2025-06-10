// Shared fixtures for the S2 publish tests (cm_test_s2): real issuance worker, real signer (a key generated into a
// temp folder), real status lists, the real publisher. Webhooks, delivery, templates and renderer are fakes.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { ModuleContext, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { QUEUES, createBoss } from '../src/jobs.js';
import { createSigner } from '../src/modules/credentials/index.js';
import { generateKey } from '../src/modules/credentials/keys.js';
import { handleIssueBatch } from '../src/modules/issuance/worker.js';
import { createPublishWorker, createStaticPublisher } from '../src/modules/publish/index.js';
import type { PublishConfig } from '../src/modules/publish/publish.js';
import { createStatusLists, statusModule } from '../src/modules/status/index.js';
import { urls } from './db-urls.js';

export const BASE = 'https://certs.example.test';
process.env.PUBLIC_BASE_URL = BASE; // the status module reads it on first use

export const LONG_NAME = 'Aaravindakshan Venkataramanan Subramaniam Ramachandran Krishnamoorthy Balasubramanian Chandrasekaran Ayyar Iyengar'.padEnd(120, 'x');
export const NAMES = ['प्रिया शर्मा', 'கார்த்திகேயன் சுப்பிரமணியம்', LONG_NAME];
export const ISSUER = { name: 'Example Institute of Technology', kind: 'institute', website: 'https://iit.example.test' } as const;
export const EVENT = { name: 'Data Analytics Hackathon 2026', kind: 'hackathon', startsOn: '2026-10-06', endsOn: '2026-10-11' } as const;
export const ROLE = 'Winner';

export type Fixture = {
  owner: pg.Client;
  ownerPool: Pool;
  appPool: Pool;
  boss: PgBoss;
  ctx: ModuleContext;
  cfg: PublishConfig;
  /** The fake built page (index.html + assets/app.js). */
  pageDir: string;
  tmp: string;
  publishHandle: (data: unknown, ctx: ModuleContext) => Promise<void>;
  /** Closes the database pools and the queue (files stay). */
  close: () => Promise<void>;
  removeFiles: () => void;
};

/** `config` lets a test switch STATIC_DIR off or point it elsewhere while the fixture runs. */
export async function setup(config?: () => PublishConfig | null): Promise<Fixture> {
  const tmp = mkdtempSync(path.join(tmpdir(), 'cm-s2-'));
  const keysDir = path.join(tmp, 'keys');
  const pageDir = path.join(tmp, 'page');
  mkdirSync(keysDir);
  mkdirSync(path.join(pageDir, 'assets'), { recursive: true });
  writeFileSync(path.join(pageDir, 'index.html'), '<!doctype html><title>Certificate check</title><script type="module" src="/assets/app.js"></script>');
  writeFileSync(path.join(pageDir, 'assets', 'app.js'), 'export {};\n');

  const owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  const ownerPool = createPool(urls.owner, 'cm-test-s2-owner', 2);
  const appPool = createPool(urls.app, 'cm-test-s2-app', 10);
  const boss = createBoss(urls.app, { worker: false });
  await boss.start();
  await generateKey(ownerPool, keysDir); // the earlier test file's key becomes RETIRED: still verifies, never signs
  const cfg: PublishConfig = { staticDir: path.join(tmp, 'static'), pageDir, publicBaseUrl: BASE };
  // Only the contract's Signer methods: S1's Data Integrity proof needs migration 0014, which this lane's test DB doesn't run.
  const real = createSigner(appPool, { keysDir, publicBaseUrl: BASE });
  const services: Services = {
    signer: { issueCredential: real.issueCredential, signCredential: real.signCredential, verifyCredential: real.verifyCredential },
    status: createStatusLists(boss),
    templates: {} as never,
    renderer: {} as never,
    delivery: { enqueueCertificateEmail: async () => {} },
    webhooks: { emit: async () => {} },
    staticPublish: createStaticPublisher(boss),
  };
  const ctx: ModuleContext = { role: 'worker', pool: appPool, boss, services };
  return {
    owner, ownerPool, appPool, boss, ctx, cfg, pageDir, tmp,
    publishHandle: createPublishWorker(config ?? (() => cfg)),
    close: async () => {
      await boss.stop({ graceful: false }).catch(() => {});
      await owner.end().catch(() => {});
      await ownerPool.end().catch(() => {});
      await appPool.end().catch(() => {});
    },
    removeFiles: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

export async function newTenant(f: Fixture, name: string = ISSUER.name): Promise<string> {
  return (await f.owner.query<{ id: string }>('INSERT INTO tenants (name, kind, website) VALUES ($1, $2, $3) RETURNING id', [name, ISSUER.kind, ISSUER.website])).rows[0]!.id;
}

/** Issues one certificate per name through the real issuance worker. Returns the public ids in name order. */
export async function issue(f: Fixture, tenantId: string, names: string[]): Promise<string[]> {
  const q = <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => f.owner.query<T>(sql, params);
  const eventId = (await q<{ id: string }>('INSERT INTO events (tenant_id, name, kind, starts_on, ends_on) VALUES ($1,$2,$3,$4,$5) RETURNING id', [tenantId, EVENT.name, EVENT.kind, EVENT.startsOn, EVENT.endsOn])).rows[0]!.id;
  const templateId = (await q<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'Classic') RETURNING id", [tenantId])).rows[0]!.id;
  const versionId = (
    await q<{ id: string }>(
      "INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout) VALUES ($1,$2,1,'bg/test.jpg','00',842,595,$3) RETURNING id",
      [tenantId, templateId, JSON.stringify({ version: 1, fields: [], showVerifyDomain: true })],
    )
  ).rows[0]!.id;
  const batchId = (
    await q<{ id: string }>("INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, row_count, created_by, status) VALUES ($1,$2,$3,$4,'Dec run',$5,'user-1','ISSUING') RETURNING id", [
      tenantId, eventId, versionId, ROLE, names.length,
    ])
  ).rows[0]!.id;
  for (const [i, name] of names.entries())
    await q('INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, email, identity_key, fields) VALUES ($1,$2,$3,$4,NULL,$5,$6)', [
      tenantId, batchId, i + 2, name, `n:${batchId}:${i}`, '{}',
    ]);
  await handleIssueBatch({ tenantId, batchId }, f.ctx);
  const r = await q<{ public_id: string }>('SELECT c.public_id FROM certificates c JOIN recipients r ON r.id = c.recipient_id WHERE c.batch_id = $1 ORDER BY r.row_number', [batchId]);
  if (r.rows.length !== names.length) throw new Error('fixture: not every recipient was issued');
  return r.rows.map((x) => x.public_id);
}

/** The revoke route's transaction (issuance/index.ts), without the HTTP layer. */
export async function revoke(f: Fixture, tenantId: string, publicId: string): Promise<void> {
  await withTenant(f.appPool, tenantId, async (tx) => {
    const up = await tx.client.query<{ status_list_id: string; status_index: number }>(
      "UPDATE certificates SET status = 'REVOKED', revoked_at = now(), revoke_reason = 'Issued by mistake' WHERE public_id = $1 AND status = 'VALID' RETURNING status_list_id, status_index",
      [publicId],
    );
    const cert = up.rows[0]!;
    await f.ctx.services.status.setRevoked(tx, cert.status_list_id, cert.status_index);
    await f.ctx.services.status.schedulePublish(tx, cert.status_list_id);
    await tx.client.query("UPDATE public_credentials SET status = 'REVOKED', updated_at = now() WHERE public_id = $1", [publicId]);
    await f.ctx.services.staticPublish.scheduleCertificate(tx, tenantId, publicId);
  });
}

/**
 * Runs every queued status.publish and publish.static job (also ones pg-boss would start later: coalesced
 * status publishes wait for the next slot) until none is left. Returns how many publish.static jobs ran.
 */
export async function drain(f: Fixture): Promise<number> {
  let ran = 0;
  for (;;) {
    const jobs = await f.owner.query<{ id: string; name: string; data: unknown }>(
      "SELECT id, name, data FROM pgboss.job WHERE name = ANY($1) AND state = 'created' ORDER BY created_on, id",
      [[QUEUES.publishStatusList, QUEUES.publishStatic]],
    );
    if (jobs.rows.length === 0) return ran;
    for (const j of jobs.rows) {
      await f.owner.query("UPDATE pgboss.job SET state = 'completed' WHERE id = $1 AND name = $2", [j.id, j.name]);
      if (j.name === QUEUES.publishStatic) {
        ran++;
        await f.publishHandle(j.data, f.ctx);
      } else await statusModule.workers![0]!.handle(j.data, f.ctx);
    }
  }
}

/** Every file under `dir` as relative path -> bytes (forward slashes). */
export function tree(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = path.join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.set(path.relative(dir, full).replaceAll('\\', '/'), readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

export const payloadOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, any>;
