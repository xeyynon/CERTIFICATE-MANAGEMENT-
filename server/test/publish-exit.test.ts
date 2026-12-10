// Phase 3 lane S2 exit test: issue, then publish, then serve STATIC_DIR with a plain node static file server
// (no app, no database) and run the static page's own check (web/static-verify/src/check.ts) against it.
//   VALID for a good certificate; REVOKED after a revoke + publish; INVALID for a tampered file; NOT_FOUND for an unknown id.
// The database and job queue are closed before the static checks run.
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BASE, EVENT, ISSUER, NAMES, ROLE, drain, issue, newTenant, revoke, setup, type Fixture } from './publish-fixtures.js';

// The browser module, loaded by path: it lives outside server/ (tsc's rootDir), so only its shape is declared here.
type Outcome = { kind: string; facts: Record<string, unknown> | null; listAsOf: string | null; reason: string };
type CheckModule = { checkCertificate: (publicId: string, env: { base: string }) => Promise<Outcome> };
const checkPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'static-verify', 'src', 'check.ts');

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.jwt': 'application/vc+jwt' };

/** A plain static file server: files only, no listing; /v/<id> falls back to index.html like a static host's SPA mode. */
function serveStatic(root: string): Promise<{ base: string; server: Server }> {
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    let file = path.resolve(root, `.${pathname}`);
    if (!file.startsWith(path.resolve(root) + path.sep) && file !== path.resolve(root)) return res.writeHead(404).end();
    let ok = false;
    try {
      ok = statSync(file).isFile();
    } catch {}
    if (!ok && (pathname === '/' || /^\/v\/[^/.]+\/?$/.test(pathname))) {
      file = path.join(root, 'index.html');
      ok = true;
    }
    if (!ok) return res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, server })));
}

let f: Fixture;
let check: CheckModule['checkCertificate'];
let ids: string[];
let revokedId: string;
let staticBase: string;
let server: Server | undefined;
let databaseClosed = false;

const verify = (id: string) => check(id, { base: staticBase });

beforeAll(async () => {
  check = ((await import(pathToFileURL(checkPath).href)) as CheckModule).checkCertificate;
  f = await setup();
  const tenantId = await newTenant(f);
  ids = await issue(f, tenantId, NAMES);
  revokedId = (await issue(f, tenantId, ['Asha Verma']))[0]!;
  expect(await drain(f)).toBeGreaterThan(0);
  ({ base: staticBase, server } = await serveStatic(f.cfg.staticDir));
});

afterAll(async () => {
  server?.close();
  if (!databaseClosed) await f?.close();
  f?.removeFiles();
});

describe('static verify exit test', () => {
  it('issue, publish, serve: VALID with the signed facts, for Devanagari, Tamil and 120-character names', async () => {
    for (const [i, id] of ids.entries()) {
      const r = await verify(id);
      expect([id, r.kind, r.reason]).toEqual([id, 'VALID', 'signature, facts and status list check out']);
      expect(r.facts).toMatchObject({ holderName: NAMES[i], role: ROLE, eventName: EVENT.name, issuerName: ISSUER.name, issuerWebsite: ISSUER.website });
      expect(r.listAsOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
    expect((await verify(revokedId)).kind).toBe('VALID');
  });

  it('revoke, publish: REVOKED from the status list and the record, then the database and queue go away', async () => {
    const tenantId = (await f.owner.query<{ tenant_id: string }>('SELECT tenant_id FROM public_credentials WHERE public_id = $1', [revokedId])).rows[0]!.tenant_id;
    await revoke(f, tenantId, revokedId);
    await drain(f);
    await f.close(); // from here on: no app, no database, no queue; only files over HTTP
    databaseClosed = true;
    const r = await verify(revokedId);
    expect(r.kind).toBe('REVOKED');
    expect(r.facts?.holderName).toBe('Asha Verma');
  });

  it('the bit alone revokes: a record file edited back to VALID still shows REVOKED', async () => {
    const file = path.join(f.cfg.staticDir, 'v', `${revokedId}.json`);
    const record = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...record, status: 'VALID', statusList: { ...record.statusList, index: 0 } }));
    expect(await verify(revokedId)).toMatchObject({ kind: 'REVOKED', reason: 'bit set' });
  });

  it('the other certificates stay VALID with the database down', async () => {
    for (const id of ids) expect((await verify(id)).kind).toBe('VALID');
  });

  it('a tampered file is INVALID: an edited fact, or one changed character in the signed credential', async () => {
    const file = path.join(f.cfg.staticDir, 'v', `${ids[0]}.json`);
    const original = readFileSync(file, 'utf8');
    const record = JSON.parse(original);
    writeFileSync(file, JSON.stringify({ ...record, holderName: 'Someone Else' }));
    expect(await verify(ids[0]!)).toMatchObject({ kind: 'INVALID', facts: null });
    const [h, p, s] = record.credential_jwt.split('.');
    const edited = Buffer.from(Buffer.from(p, 'base64url').toString('utf8').replace(BASE.slice(8), 'certs.example.tesx'), 'utf8').toString('base64url');
    writeFileSync(file, JSON.stringify({ ...record, credential_jwt: `${h}.${edited}.${s}` }));
    expect(await verify(ids[0]!)).toMatchObject({ kind: 'INVALID', facts: null, reason: 'credential: bad signature' });
    writeFileSync(file, original);
    expect((await verify(ids[0]!)).kind).toBe('VALID');
  });

  it('an unknown id is NOT_FOUND', async () => {
    expect((await verify('ZZZZZZZZZZZZZZZZZZZZZZ')).kind).toBe('NOT_FOUND');
  });

  it('the page itself is served at / and /v/<id> from the same files', async () => {
    for (const p of ['', `v/${ids[0]}`]) {
      const res = await fetch(new URL(p, staticBase));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('Certificate check');
    }
  });
});
