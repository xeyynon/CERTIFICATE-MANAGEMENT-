// End-to-end check of the real stack (docker compose: app :4100, verify :4101, Mailpit :8125).
// Synthetic test data only (a new test account, organisation and event each run).
// Usage: npm run e2e   (needs `docker compose --profile verify up -d --wait` first)
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const BASE = 'http://127.0.0.1:4100';
const VERIFY = 'http://127.0.0.1:4101';
const MAIL = 'http://127.0.0.1:8125';
const cookies = new Map();
const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  return { status: res.status, data, headers: res.headers };
}

const tag = randomBytes(4).toString('hex');
const email = `e2e-${tag}@example.test`;
const password = `test-${randomBytes(12).toString('base64url')}`;

// 1. Sign up, organisation
let r = await api('/api/auth/sign-up/email', { method: 'POST', json: { name: 'E2E Tester', email, password } });
check('sign up', r.status === 200, `status ${r.status}`);
r = await api('/api/me');
check('me before organisation: organisation null', r.status === 200 && r.data.organisation === null, `status ${r.status}`);
r = await api('/api/organisations', { method: 'POST', json: { name: `E2E Club ${tag}`, kind: 'club', website: 'https://example.test' } });
check('create organisation', r.status === 201, `status ${r.status}`);
r = await api('/api/me');
check('me shows active organisation', r.data?.organisation?.kind === 'club', JSON.stringify(r.data?.organisation ?? r.data).slice(0, 120));

// 2. Event, template
r = await api('/api/events', { method: 'POST', json: { name: 'Code Sprint 2026', kind: 'hackathon', startsOn: '2026-10-06', endsOn: '2026-10-11', locationKind: 'online' } });
check('create event', r.status === 201, `status ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
const eventId = r.data.id;
const fd = new FormData();
fd.set('name', 'Winner design'); fd.set('defaultRole', 'Winner');
fd.set('file', new Blob([readFileSync(process.argv[2] ?? new URL('../MD/assets/arch-bench/template85.jpg', import.meta.url))], { type: 'image/jpeg' }), 'background.jpg');
r = await api('/api/templates', { method: 'POST', form: fd });
check('upload template', r.status === 201, `status ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
const templateId = r.data.id;
r = await api(`/api/templates/${templateId}`);
const versionId = r.data?.latestVersion?.id ?? r.data?.version?.id ?? r.data?.versionId ?? r.data?.latest?.id;
check('template detail has a version id', !!versionId, JSON.stringify(Object.keys(r.data ?? {})));
r = await api(`/api/template-versions/${versionId}/preview`, { method: 'POST', json: {}, raw: true });
const previewBytes = Buffer.from(await r.arrayBuffer());
check('preview is a PDF', r.status === 200 && previewBytes.subarray(0, 5).toString() === '%PDF-', `status ${r.status}, ${previewBytes.length} bytes`);

// 3. Run with pasted rows: bad rows first (nothing saved), then good rows
const runForm = (rows) => { const f = new FormData(); f.set('name', 'Sprint winners'); f.set('eventId', eventId); f.set('templateVersionId', versionId); f.set('role', 'Winner'); f.set('rows', rows); return f; };
r = await api('/api/batches', { method: 'POST', form: runForm('name,email\n,missing@example.test\nAsha Rao,not-an-email\n') });
check('bad rows → 422 with every error', r.status === 422 && r.data?.detail?.errors?.length >= 2, `status ${r.status}, ${r.data?.detail?.errors?.length} errors`);
r = await api('/api/batches');
check('nothing saved after 422', r.status === 200 && r.data.items.length === 0, `items ${r.data?.items?.length}`);
const rows = 'name,email\nப்ரியா சுப்ரமணியம்,priya-' + tag + '@example.test\nRahul Verma,rahul-' + tag + '@example.test\n';
r = await api('/api/batches', { method: 'POST', form: runForm(rows) });
check('good rows → run created', r.status === 201, `status ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
const runId = r.data.id;

// 4. Issue and wait
r = await api(`/api/batches/${runId}/issue`, { method: 'POST', json: {} });
check('issue accepted', r.status === 202, `status ${r.status}`);
let progress;
for (let i = 0; i < 60; i++) { await sleep(1000); progress = (await api(`/api/batches/${runId}/progress`)).data; if (progress.status === 'ISSUED' || progress.status === 'FAILED') break; }
check('run ISSUED with 2 certificates', progress?.status === 'ISSUED' && progress.issued === 2, JSON.stringify(progress));
r = await api(`/api/certificates?batchId=${runId}`);
const certs = r.data.items ?? [];
check('certificate list carries event, role, verifyUrl', certs.length === 2 && certs.every((c) => c.eventName === 'Code Sprint 2026' && c.role === 'Winner' && /\/v\/[A-Za-z0-9_-]{22}$/.test(c.verifyUrl)), JSON.stringify(certs[0] ?? {}).slice(0, 220));
const priya = certs.find((c) => (c.holderName ?? '').startsWith('ப்'));
const rahul = certs.find((c) => c.holderName === 'Rahul Verma');

// 5. Public verify on the web role and on the separate read-only verify role
for (const base of [BASE, VERIFY]) {
  r = await api(`/api/public/verify/${priya.publicId}`, { base });
  check(`verify VALID with event/role/issuer (${base.endsWith('4101') ? 'verify role' : 'web role'})`, r.status === 200 && r.data.status === 'VALID' && r.data.role === 'Winner' && r.data.eventName === 'Code Sprint 2026' && r.data.issuer?.kind === 'club' && r.data.holderName === 'ப்ரியா சுப்ரமணியம்', JSON.stringify(r.data).slice(0, 220));
}
r = await api(`/api/public/verify/${'A'.repeat(22)}`);
check('unknown id → 404', r.status === 404, `status ${r.status}`);

// 6. E-mail in Mailpit → holder link → holder PDF + credential
let holderToken;
for (let i = 0; i < 40 && !holderToken; i++) {
  await sleep(1000);
  const list = await (await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent('to:priya-' + tag + '@example.test')}`)).json();
  const msg = list.messages?.[0];
  if (msg) {
    const full = await (await fetch(`${MAIL}/api/v1/message/${msg.ID}`)).json();
    const m = /\/h\/([A-Za-z0-9_-]{22})#t=([A-Za-z0-9_-]{43})/.exec(full.Text ?? '');
    check('e-mail arrived with holder + verify links', !!m && m[1] === priya.publicId && (full.Text ?? '').includes(`/v/${priya.publicId}`), `subject: ${msg.Subject}`);
    check('e-mail From shows the organisation name', (msg.From?.Name ?? '').includes(`E2E Club ${tag}`), JSON.stringify(msg.From));
    holderToken = m?.[2];
  }
}
check('holder token found', !!holderToken);
r = await api(`/api/public/holder/${priya.publicId}`, { headers: { 'x-holder-token': holderToken } });
check('holder details', r.status === 200, `status ${r.status}`);
r = await api(`/api/public/holder/${priya.publicId}`, { headers: { 'x-holder-token': 'x'.repeat(43) } });
check('wrong holder token → 404', r.status === 404, `status ${r.status}`);
r = await api(`/api/public/holder/${priya.publicId}/certificate.pdf`, { headers: { 'x-holder-token': holderToken }, raw: true });
const pdf = Buffer.from(await r.arrayBuffer());
check('holder PDF', r.status === 200 && pdf.subarray(0, 5).toString() === '%PDF-', `status ${r.status}, ${pdf.length} bytes`);

r = await api(`/api/public/holder/${priya.publicId}/credential.jwt`, { headers: { 'x-holder-token': holderToken }, raw: true });
const jwt = (await r.text()).trim();
const [h64, p64] = jwt.split('.');
const header = JSON.parse(Buffer.from(h64, 'base64url')); const payload = JSON.parse(Buffer.from(p64 ?? '', 'base64url'));
check('credential is vc+jwt EdDSA with kid', header.typ === 'vc+jwt' && header.alg === 'EdDSA' && !!header.kid, JSON.stringify(header));
check('credential names holder, role and event', payload.credentialSubject?.name === 'ப்ரியா சுப்ரமணியம்' && JSON.stringify(payload).includes('Winner') && JSON.stringify(payload).includes('Code Sprint 2026'));

// 7. Offline check with only the JWKS (no database), via jose
const { createLocalJWKSet, jwtVerify } = await import('jose');
const jwks = (await api('/.well-known/jwks.json', { base: VERIFY })).data;
try { await jwtVerify(jwt, createLocalJWKSet(jwks), { typ: 'vc+jwt' }); check('credential verifies offline with the public JWKS', true); }
catch (e) { check('credential verifies offline with the public JWKS', false, e.code); }

// 8. Revoke → verify REVOKED; status list bit set after publish
r = await api(`/api/certificates/${rahul.id}/revoke`, { method: 'POST', json: { reason: 'Issued by mistake' } });
check('revoke', r.status === 200, `status ${r.status}`);
r = await api(`/api/public/verify/${rahul.publicId}`, { base: VERIFY });
check('verify shows REVOKED', r.data?.status === 'REVOKED', JSON.stringify(r.data).slice(0, 120));
const statusUrl = payload.credentialStatus?.statusListCredential;
const rahulJwt = (await api(`/api/certificates/${rahul.id}`)).data;
let bitSet = false;
const { execFileSync } = await import('node:child_process');
const idx = Number(execFileSync('docker', ['compose', '-f', (await import('node:url')).fileURLToPath(new URL('../docker-compose.yml', import.meta.url)), 'exec', '-T', 'db', 'psql', '-U', 'cm_owner', '-d', 'certmgmt', '-tAc', `select status_index from certificates where id = '${rahul.id}'`], { encoding: 'utf8' }).trim());
for (let i = 0; i < 40 && !bitSet && statusUrl; i++) {
  await sleep(1500);
  const res = await fetch(statusUrl.replace(BASE, VERIFY));
  if (res.status !== 200) continue;
  const sl = JSON.parse(Buffer.from((await res.text()).split('.')[1], 'base64url'));
  const enc = sl.credentialSubject?.encodedList ?? '';
  const bits = (await import('node:zlib')).gunzipSync(Buffer.from(enc.slice(1), 'base64url'));
  if (Number.isFinite(idx)) bitSet = ((bits[Math.floor(idx / 8)] >> (7 - (idx % 8))) & 1) === 1;
}
check('status list publishes the revoked bit', bitSet, Number.isFinite(idx) ? `index ${idx}` : 'statusIndex not in certificate detail');

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
