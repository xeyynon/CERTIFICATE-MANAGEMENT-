// Phase 3 end-to-end check of the real stack: wallet-standard proof, branding, NAD export, and verification
// from the static copy with the app AND the database stopped. Synthetic test data only.
// Needs: docker compose --profile verify up -d --wait (built from this tree), and `npm run build -w server`
// (the Data Integrity check uses the server's verifier from server/dist).
// It stops and restarts this project's app, verify and db containers (nothing is deleted).
// Usage: npm run e2e:phase3
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { compactVerify, createLocalJWKSet, decodeProtectedHeader } from 'jose';

const BASE = 'http://127.0.0.1:4100';
const VERIFY = 'http://127.0.0.1:4101';
const STATIC = 'http://127.0.0.1:4180';
const MAIL = 'http://127.0.0.1:8125';
const COMPOSE = fileURLToPath(new URL('../docker-compose.yml', import.meta.url));
const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra && !ok ? ' — ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const compose = (...args) => execFileSync('docker', ['compose', '-f', COMPOSE, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const tag = randomBytes(4).toString('hex');
const { verifyDataIntegrity } = await import(new URL('../server/dist/modules/credentials/data-integrity.js', import.meta.url).href);

const cookies = new Map();
async function api(path, { method = 'GET', json, form, headers = {}, base = BASE, raw = false } = {}) {
  const h = { origin: BASE, ...headers };
  if (cookies.size) h.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  let body;
  if (json !== undefined) { body = JSON.stringify(json); h['content-type'] = 'application/json'; }
  if (form) body = form;
  const res = await fetch(base + path, { method, headers: h, body });
  for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); cookies.set(kv.slice(0, i), kv.slice(i + 1)); }
  if (raw) return res;
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const jpeg = () => new Blob([readFileSync(new URL('../MD/assets/arch-bench/template85.jpg', import.meta.url))], { type: 'image/jpeg' });

let stopped = false;
try {
  // 1. Organisation with branding, event, template, a run of two people, issued
  check('sign up', (await api('/api/auth/sign-up/email', { method: 'POST', json: { name: 'Owner P3', email: `p3-${tag}@example.test`, password: `test-${randomBytes(12).toString('base64url')}` } })).status === 200);
  let r = await api('/api/organisations', { method: 'POST', json: { name: `Phase3 Club ${tag}`, kind: 'club', website: 'https://example.test' } });
  const tenantId = r.data.id;
  r = await api('/api/organisation/branding', { method: 'PATCH', json: { color: '#0b5394' } });
  check('brand colour saved', r.status === 200, `status ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
  r = await api('/api/organisation/branding', { method: 'PATCH', json: { color: '#808080' } });
  check('a colour that cannot reach 4.5:1 is refused (422)', r.status === 422, `status ${r.status}`);
  const logo = new FormData(); logo.set('file', jpeg(), 'logo.jpg');
  r = await api('/api/organisation/logo', { method: 'POST', form: logo });
  check('logo uploaded', r.status === 200 || r.status === 201, `status ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
  const eventId = (await api('/api/events', { method: 'POST', json: { name: 'Build Weekend', kind: 'hackathon', startsOn: '2026-12-05', endsOn: '2026-12-06' } })).data.id;
  const tf = new FormData(); tf.set('name', 'Design'); tf.set('file', jpeg(), 'bg.jpg');
  const versionId = (await api('/api/templates', { method: 'POST', form: tf })).data.versionId;
  const run = new FormData();
  run.set('name', 'Winners'); run.set('eventId', eventId); run.set('templateVersionId', versionId); run.set('role', 'Winner');
  run.set('rows', `name,email\nமீனா K,meena-${tag}@example.test\nArjun P,arjun-${tag}@example.test\n`);
  const runId = (await api('/api/batches', { method: 'POST', form: run })).data.id;
  check('issue accepted', (await api(`/api/batches/${runId}/issue`, { method: 'POST', json: {} })).status === 202);
  let progress;
  for (let i = 0; i < 60; i++) { await sleep(1000); progress = (await api(`/api/batches/${runId}/progress`)).data; if (['ISSUED', 'FAILED'].includes(progress?.status)) break; }
  check('run ISSUED (2)', progress?.status === 'ISSUED' && progress.issued === 2, JSON.stringify(progress));
  const certs = (await api(`/api/certificates?batchId=${runId}`)).data.items;
  const meena = certs.find((c) => c.holderName.startsWith('மீ'));
  const arjun = certs.find((c) => c.holderName === 'Arjun P');

  // 2. Wallet standards: Data Integrity proof
  r = await api(`/api/public/verify/${meena.publicId}`, { base: VERIFY });
  check('verify reports dataIntegrity VALID (verify role)', r.data?.status === 'VALID' && r.data?.dataIntegrity === 'VALID', JSON.stringify(r.data).slice(0, 200));
  let token;
  for (let i = 0; i < 40 && !token; i++) {
    const list = await (await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent('to:meena-' + tag + '@example.test')}`)).json();
    if (list.messages?.[0]) {
      const full = await (await fetch(`${MAIL}/api/v1/message/${list.messages[0].ID}`)).json();
      token = /\/h\/[A-Za-z0-9_-]{22}#t=([A-Za-z0-9_-]{43})/.exec(full.Text ?? '')?.[1];
      check('e-mail carries the brand colour', (full.HTML ?? '').toLowerCase().includes('#0b5394'));
    } else await sleep(1000);
  }
  const di = (await api(`/api/public/holder/${meena.publicId}/credential.json`, { headers: { 'x-holder-token': token } })).data;
  check('holder downloads the Data Integrity credential', di?.proof?.cryptosuite === 'eddsa-rdfc-2022' && String(di?.issuer?.id ?? di?.issuer).startsWith('did:web:'), JSON.stringify(di?.proof ?? di).slice(0, 160));
  check('credential is OB 3.0-shaped', Array.isArray(di?.type) && di.type.includes('OpenBadgeCredential') && di?.credentialSubject?.achievement?.type?.includes?.('Achievement') !== false);
  const jwks = (await api('/.well-known/jwks.json', { base: VERIFY })).data;
  const keys = jwks.keys.map((k) => ({ kid: k.kid, public_jwk: k }));
  check('Data Integrity proof verifies (@digitalbazaar/vc, local contexts only)', await verifyDataIntegrity(di, keys));
  const tampered = structuredClone(di); tampered.credentialSubject.name = 'Someone Else';
  check('a tampered Data Integrity credential fails', !(await verifyDataIntegrity(tampered, keys)));
  r = await api(`/orgs/${tenantId}/did.json`, { base: VERIFY });
  check('did:web document served', r.status === 200 && String(r.data?.id).endsWith(`:orgs:${tenantId}`), `status ${r.status}`);

  // 3. Branding on the public brand route
  r = await api(`/api/public/brand/${meena.publicId}`);
  check('public brand answer has colour and logo', r.status === 200 && r.data?.color === '#0b5394' && !!r.data?.logoUrl, JSON.stringify(r.data).slice(0, 160));
  const logoRes = r.data?.logoUrl ? await fetch(new URL(r.data.logoUrl, BASE)) : null;
  check('logo is served as PNG', logoRes?.status === 200 && logoRes.headers.get('content-type') === 'image/png', `${logoRes?.status} ${logoRes?.headers.get('content-type')}`);

  // 4. NAD export (experimental)
  const nad = await api(`/api/batches/${runId}/export/nad`, { raw: true });
  const csv = await nad.text();
  check('NAD export is a CSV with one header row and 2 data rows', nad.status === 200 && /csv/.test(nad.headers.get('content-type') ?? '') && csv.trim().split(/\r?\n/).length === 3, `${nad.status} ${nad.headers.get('content-type')}`);
  r = await api(`/api/batches/${runId}/export/nad?format=report`);
  check('NAD report explains blank columns', r.status === 200 && JSON.stringify(r.data).length > 50, `status ${r.status}`);

  // 5. Revoke Arjun, then the static copy
  check('revoke', (await api(`/api/certificates/${arjun.id}/revoke`, { method: 'POST', json: { reason: 'Duplicate entry' } })).status === 200);
  compose('--profile', 'static', 'up', '-d', 'static-verify');
  let arjunFile;
  for (let i = 0; i < 60; i++) {
    await sleep(1500);
    const res = await fetch(`${STATIC}/v/${arjun.publicId}.json`).catch(() => null);
    if (res?.status === 200) { arjunFile = await res.json(); if (arjunFile.status === 'REVOKED') break; }
  }
  check('static copy shows the revoke', arjunFile?.status === 'REVOKED', JSON.stringify(arjunFile ?? null).slice(0, 120));
  // Wait for the status list's static file to carry the bit before stopping (publish is coalesced, ~20 s).
  const listIndex = (f) => f.statusList.index;
  const staticList = async (f) => {
    const id = f.statusList.url.split('/status/')[1];
    const res = await fetch(`${STATIC}/status/${id}.jwt`);
    return res.status === 200 ? (await res.text()).trim() : null;
  };
  const bitOf = (jwt, index) => {
    const enc = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url')).credentialSubject.encodedList;
    const bits = gunzipSync(Buffer.from(enc.slice(1), 'base64url'));
    return (bits[Math.floor(index / 8)] >> (7 - (index % 8))) & 1;
  };
  let bit = 0;
  for (let i = 0; i < 40 && bit !== 1; i++) { await sleep(1500); const jwt = await staticList(arjunFile); if (jwt) bit = bitOf(jwt, listIndex(arjunFile)); }
  check('static status list carries the revoked bit', bit === 1);

  // 6. Stop the app, the verify process AND the database; verify from static files only
  compose('stop', 'app', 'verify', 'db');
  stopped = true;
  const down = await fetch(`${VERIFY}/api/health`).then((x) => x.status, () => 'refused');
  check('app and database are down', down === 'refused' || down >= 500, String(down));
  const sjwks = createLocalJWKSet(await (await fetch(`${STATIC}/.well-known/jwks.json`)).json());
  for (const [who, cert, expectedBit] of [['valid', meena, 0], ['revoked', arjun, 1]]) {
    const file = await (await fetch(`${STATIC}/v/${cert.publicId}.json`)).json();
    let sigOk = false; let payload = {};
    try { const v = await compactVerify(file.credential_jwt, sjwks); sigOk = decodeProtectedHeader(file.credential_jwt).typ === 'vc+jwt'; payload = JSON.parse(new TextDecoder().decode(v.payload)); } catch {}
    check(`static (${who}): signature verifies with the static keys, facts match the signed credential`, sigOk && payload.credentialSubject?.name === file.holderName, file.holderName);
    const listJwt = await staticList(file);
    let listOk = false;
    try { await compactVerify(listJwt, sjwks); listOk = true; } catch {}
    check(`static (${who}): status list signed, bit = ${expectedBit}`, listOk && bitOf(listJwt, listIndex(file)) === expectedBit);
  }
  const page = await fetch(`${STATIC}/v/${meena.publicId}`);
  check('static verify page served (noindex)', page.status === 200 && (await page.text()).includes('<') && (page.headers.get('x-robots-tag') ?? '').includes('noindex'));
  const didRes = await fetch(`${STATIC}/orgs/${tenantId}/did.json`);
  check('static did.json served', didRes.status === 200);
  const listing = await fetch(`${STATIC}/v/`);
  check('no directory listing of holders', listing.status !== 200 || !(await listing.text()).includes(meena.publicId), String(listing.status));
} finally {
  if (stopped) {
    compose('up', '-d', '--wait', 'db', 'app');
    compose('--profile', 'verify', 'up', '-d', '--wait', 'verify');
    console.log('(restarted db, app and verify)');
  }
}

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
