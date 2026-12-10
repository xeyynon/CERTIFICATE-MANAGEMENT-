// What goes into STATIC_DIR (Phase 3, lane S2). Every function reads the current database state when it
// runs (a job never carries content), so running one twice, or late, writes the latest truth.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Pool, PoolClient } from '../../db/pool.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { log } from '../../log.js';
import { didDocument, issuerDid, loadPublicKeys } from '../credentials/did.js';
import { publicJwkOf } from '../credentials/keys.js';
import { copyPage, writeAtomic } from './files.js';

export type PublishConfig = {
  /** Where the static copy lives (STATIC_DIR). */
  staticDir: string;
  /** The built static verify page (web/static-verify/dist); null or missing = data files only. */
  pageDir: string | null;
  /** PUBLIC_BASE_URL without a trailing slash: status list URLs are `${publicBaseUrl}/status/<id>`, as the status module signs them. */
  publicBaseUrl: string;
};

const here = path.dirname(fileURLToPath(import.meta.url));
/** server/src/modules/publish (tsx) and server/dist/modules/publish (build) both sit four levels below the repo root. */
const DEFAULT_PAGE_DIR = path.resolve(here, '..', '..', '..', '..', 'web', 'static-verify', 'dist');

const optionalText = z.string().trim().optional().transform((v) => v || undefined); // '' = unset
const Env = z.object({
  STATIC_DIR: optionalText,
  STATIC_PAGE_DIR: optionalText,
  PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
});

/** null when STATIC_DIR is unset (the static copy is off). Throws when it is set but PUBLIC_BASE_URL is not usable. */
export function publishConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PublishConfig | null {
  const e = Env.safeParse(env);
  if (!e.success) throw new Error('publish: STATIC_DIR, STATIC_PAGE_DIR or PUBLIC_BASE_URL is invalid. See .env.example.');
  if (!e.data.STATIC_DIR) return null;
  if (!e.data.PUBLIC_BASE_URL) throw new Error('publish: STATIC_DIR is set but PUBLIC_BASE_URL is missing or not an http(s) URL.');
  return { staticDir: e.data.STATIC_DIR, pageDir: e.data.STATIC_PAGE_DIR ?? DEFAULT_PAGE_DIR, publicBaseUrl: e.data.PUBLIC_BASE_URL.replace(/\/+$/, '') };
}

/** S1 adds public_credentials.credential_di (0014): read it only where the column exists. */
// shortcut: "present" is cached for the process lifetime (a column is never dropped); re-check if a migration ever removes it.
let diColumn = false;
async function hasDiColumn(tx: Tx): Promise<boolean> {
  if (diColumn) return true; // a column is never dropped; only "absent" is re-checked
  const r = await tx.client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'public_credentials' AND column_name = 'credential_di'",
  );
  diColumn = r.rowCount === 1;
  return diColumn;
}

type CertRow = {
  public_id: string;
  status: 'VALID' | 'REVOKED' | 'REPLACED';
  credential_jwt: string;
  issuer_name: string | null;
  issuer_kind: string | null;
  issuer_website: string | null;
  event_name: string | null;
  role: string | null;
  holder_name: string | null;
  issued_on: string | null;
  replaced_by_public_id: string | null;
  status_list_id: string;
  status_index: number;
  credential_di?: unknown;
};

/**
 * `v/<publicId>.json`: the public verify answer's facts (same names as GET /api/public/verify), the signed
 * credential and its status list entry. Never e-mail, tenant id or certificate id. The facts are the
 * unsigned row; the static page shows them only when they equal the signed credential.
 */
export function certificateFile(row: CertRow, publicBaseUrl: string): string {
  return JSON.stringify({
    publicId: row.public_id,
    status: row.status,
    issuer: { name: row.issuer_name, kind: row.issuer_kind, website: row.issuer_website },
    eventName: row.event_name,
    role: row.role,
    holderName: row.holder_name,
    issuedOn: row.issued_on,
    ...(row.status === 'REPLACED' && row.replaced_by_public_id ? { replacedByPublicId: row.replaced_by_public_id } : {}),
    statusList: { url: `${publicBaseUrl}/status/${row.status_list_id}`, index: row.status_index },
    credential_jwt: row.credential_jwt,
    ...(row.credential_di != null ? { credential_di: row.credential_di } : {}),
  });
}

const CERT_SELECT = (di: boolean) => `
  SELECT pc.public_id, pc.status, pc.credential_jwt, pc.issuer_name, pc.issuer_kind, pc.issuer_website, pc.event_name, pc.role,
         pc.holder_name, pc.issued_on::text AS issued_on, pc.replaced_by_public_id, c.status_list_id, c.status_index
         ${di ? ', pc.credential_di' : ''}
    FROM public_credentials pc JOIN certificates c ON c.id = pc.certificate_id
   WHERE pc.tenant_id = $1`;

/**
 * Writes the files of these certificates. The row lock (FOR UPDATE) is held until the caller's transaction
 * commits, after the rename: a revoke waits for an in-flight write, and its own job runs after it, so a
 * late job can never put an older state over a newer one.
 */
async function writeCertificates(tx: Tx, cfg: PublishConfig, tenantId: string, where: string, params: unknown[]): Promise<{ count: number; last: string | null }> {
  const di = await hasDiColumn(tx);
  const r = await tx.client.query<CertRow>(`${CERT_SELECT(di)} ${where} FOR UPDATE OF pc`, [tenantId, ...params]);
  for (const row of r.rows) writeAtomic(cfg.staticDir, `v/${row.public_id}.json`, certificateFile(row, cfg.publicBaseUrl));
  return { count: r.rows.length, last: r.rows.at(-1)?.public_id ?? null };
}

/** `status/<id>.jwt`: the signed BitstringStatusListCredential, byte for byte what GET /status/:id serves. */
async function writeStatusLists(tx: Tx, cfg: PublishConfig, where: string, params: unknown[]): Promise<number> {
  // status_lists is under RLS, so the join keeps another tenant's list out.
  const r = await tx.client.query<{ id: string; credential_jwt: string }>(
    `SELECT p.id, p.credential_jwt FROM public_status_lists p JOIN status_lists s ON s.id = p.id ${where} ORDER BY p.id FOR UPDATE OF p`,
    params,
  );
  for (const row of r.rows) writeAtomic(cfg.staticDir, `status/${row.id}.jwt`, row.credential_jwt);
  return r.rows.length;
}

/** `.well-known/jwks.json`: every key that ever signed (ACTIVE + RETIRED), public halves only, as the app serves it. */
async function writeJwks(db: Pool | PoolClient, cfg: PublishConfig): Promise<void> {
  const { rows } = await db.query<{ kid: string; public_jwk: Record<string, unknown> }>(
    "SELECT kid, public_jwk FROM public_keys WHERE status IN ('ACTIVE', 'RETIRED') ORDER BY created_at, kid",
  );
  writeAtomic(cfg.staticDir, '.well-known/jwks.json', JSON.stringify({ keys: rows.map((r) => publicJwkOf(r.public_jwk, r.kid)) }));
}

/**
 * `orgs/<tenantId>/did.json`: the organisation's did:web document, as the app serves it (lead, Phase 3
 * integration; S2 change request 6). It resolves from the static copy when the static site answers on the
 * DID's host. Written only for an organisation that has issued, like the app's route.
 */
async function writeDid(db: Pool | PoolClient, cfg: PublishConfig, tenantId: string): Promise<void> {
  const doc = await didDocument(issuerDid(cfg.publicBaseUrl, tenantId), await loadPublicKeys(db as Pool));
  writeAtomic(cfg.staticDir, `orgs/${tenantId}/did.json`, JSON.stringify(doc));
}

const pageCopiedTo = new Set<string>();
/** The page changes only with a deploy: copied once per process and folder (and by every republish). */
// shortcut: the page is copied once per worker process and folder; a new page build reaches STATIC_DIR on restart or republish. Copy on deploy if pages change without restarts.
export function ensurePage(cfg: PublishConfig, force = false): string[] {
  if (pageCopiedTo.has(cfg.staticDir) && !force) return [];
  if (!cfg.pageDir || !existsSync(path.join(cfg.pageDir, 'index.html'))) {
    pageCopiedTo.add(cfg.staticDir); // said once per process
    log('warn', 'publish: static verify page not built; data files only (run: npm run build:static-verify -w web)');
    return [];
  }
  const changed = copyPage(cfg.pageDir, cfg.staticDir);
  pageCopiedTo.add(cfg.staticDir); // only after a successful copy: a failed one (full disk) is retried by the next job
  return changed;
}

/** One certificate's file, plus the keys (a new key has no hook of its own). false = no such certificate in this tenant. */
export async function publishCertificate(pool: Pool, cfg: PublishConfig, tenantId: string, publicId: string): Promise<boolean> {
  ensurePage(cfg);
  return withTenant(pool, tenantId, async (tx) => {
    const { count } = await writeCertificates(tx, cfg, tenantId, 'AND pc.public_id = $2', [publicId]);
    await writeJwks(tx.client, cfg);
    if (count === 1) await writeDid(tx.client, cfg, tenantId);
    return count === 1;
  });
}

/** One status list's file, plus the keys. false = no such published list in this tenant. */
export async function publishStatusList(pool: Pool, cfg: PublishConfig, tenantId: string, statusListId: string): Promise<boolean> {
  ensurePage(cfg);
  return withTenant(pool, tenantId, async (tx) => {
    const n = await writeStatusLists(tx, cfg, 'WHERE p.id = $1', [statusListId]);
    await writeJwks(tx.client, cfg);
    return n === 1;
  });
}

const PAGE = 500;

/**
 * Rebuilds everything from the database: page, keys, every tenant's status lists and certificates.
 * Pages through certificates by public id (one transaction per page), so memory stays flat.
 */
export async function republishAll(pool: Pool, cfg: PublishConfig): Promise<{ tenants: number; certificates: number; statusLists: number; pageFiles: number }> {
  const pageFiles = ensurePage(cfg, true).length;
  await writeJwks(pool, cfg); // public_keys is not a tenant table
  // public_credentials has no RLS (it is the public projection); tenant ids are the only thing read from it here.
  const tenants = (await pool.query<{ tenant_id: string }>('SELECT DISTINCT tenant_id FROM public_credentials WHERE tenant_id IS NOT NULL ORDER BY tenant_id')).rows;
  let certificates = 0;
  let statusLists = 0;
  for (const { tenant_id: tenantId } of tenants) {
    await writeDid(pool, cfg, tenantId);
    statusLists += await withTenant(pool, tenantId, (tx) => writeStatusLists(tx, cfg, '', []));
    let after = '';
    for (;;) {
      const page = await withTenant(pool, tenantId, (tx) =>
        writeCertificates(tx, cfg, tenantId, `AND pc.public_id > $2 ORDER BY pc.public_id LIMIT ${PAGE}`, [after]),
      );
      certificates += page.count;
      if (page.count < PAGE || !page.last) break;
      after = page.last;
    }
  }
  return { tenants: tenants.length, certificates, statusLists, pageFiles };
}
