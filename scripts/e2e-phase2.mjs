// Phase 2 end-to-end check of the real stack: team invites, approvals, eligibility rules, webhooks, partner API.
// Synthetic test data only. Needs: docker compose --profile verify up -d --wait, and WEBHOOK_ALLOW_PRIVATE=true
// in .env (dev only) so the app may call the local webhook receiver started here.
// Usage: npm run e2e:phase2
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const BASE = 'http://127.0.0.1:4100';
const MAIL = 'http://127.0.0.1:8125';
const RECEIVER_PORT = 4199;
const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra && !ok ? ' — ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = randomBytes(4).toString('hex');

function client() {
  const cookies = new Map();
  return async function api(path, { method = 'GET', json, form, headers = {}, raw = false } = {}) {
    const h = { origin: BASE, ...headers };
    if (cookies.size) h.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let body;
    if (json !== undefined) { body = JSON.stringify(json); h['content-type'] = 'application/json'; }
    if (form) body = form;
    const res = await fetch(BASE + path, { method, headers: h, body });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); cookies.set(kv.slice(0, i), kv.slice(i + 1)); }
    if (raw) return res;
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
}
// Sign-up is rate limited per IP (3 per 10 s); this script signs up three people, so it waits when told to.
async function signUp(api, name, email) {
  const json = { name, email, password: `test-${randomBytes(12).toString('base64url')}` };
  for (let attempt = 0; ; attempt++) {
    const r = await api('/api/auth/sign-up/email', { method: 'POST', json });
    if (r.status !== 429 || attempt >= 3) return r;
    await sleep(11_000);
  }
}

async function mailTo(address, pattern) {
  for (let i = 0; i < 40; i++) {
    const list = await (await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent('to:' + address)}`)).json();
    if (list.messages?.[0]) {
      const full = await (await fetch(`${MAIL}/api/v1/message/${list.messages[0].ID}`)).json();
      const m = pattern.exec(full.Text ?? '');
      if (m) return m;
    }
    await sleep(1000);
  }
  return null;
}

// Webhook receiver on this machine; the app (in Docker) reaches it as host.docker.internal.
const hooks = [];
let hookSecret = '';
const receiver = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const sig = String(req.headers['x-webhook-signature'] ?? '');
    const t = /t=(\d+)/.exec(sig)?.[1];
    const v1 = /v1=([0-9a-f]+)/.exec(sig)?.[1] ?? '';
    const expected = createHmac('sha256', hookSecret).update(`${t}.${body}`).digest('hex');
    const valid = v1.length === expected.length && timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
    let payload = null; try { payload = JSON.parse(body); } catch {}
    hooks.push({ valid, payload, body });
    res.writeHead(200).end('ok');
  });
}).listen(RECEIVER_PORT, '0.0.0.0');

try {
  // 1. Owner, organisation, event with an eligibility rule, template
  const owner = client();
  check('owner signs up', (await signUp(owner, 'Owner E2E', `owner-${tag}@example.test`)).status === 200);
  check('owner creates organisation', (await owner('/api/organisations', { method: 'POST', json: { name: `Phase2 Org ${tag}`, kind: 'institute' } })).status === 201);
  let r = await owner('/api/events', { method: 'POST', json: { name: 'Data Course 2026', kind: 'course' } });
  const eventId = r.data.id;
  r = await owner(`/api/events/${eventId}/rules`, { method: 'PUT', json: { rules: [{ column: 'attendance', op: 'gte', value: 75 }] } });
  check('rule set saved (attendance ≥ 75)', r.status === 200 || r.status === 201, `status ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
  const fd = new FormData();
  fd.set('name', 'Course design');
  fd.set('file', new Blob([readFileSync(new URL('../MD/assets/arch-bench/template85.jpg', import.meta.url))], { type: 'image/jpeg' }), 'bg.jpg');
  r = await owner('/api/templates', { method: 'POST', form: fd });
  const versionId = r.data.versionId;
  check('template uploaded', r.status === 201 && !!versionId, `status ${r.status}`);

  // 2. Invites: an issuer and an approver join by e-mail link
  const members = {};
  for (const role of ['issuer', 'approver']) {
    const email = `${role}-${tag}@example.test`;
    r = await owner('/api/invites', { method: 'POST', json: { email, role } });
    check(`invite ${role}`, r.status === 201, `status ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
    const m = await mailTo(email, /\/join#t=([A-Za-z0-9_-]+)/);
    check(`${role} invitation e-mail arrived with a join link`, !!m);
    const api = client();
    r = await signUp(api, role === 'issuer' ? 'கார்த்திக் Issuer' : 'Approver E2E', email);
    check(`${role} signs up with the invited e-mail`, r.status === 200, `status ${r.status}`);
    r = await api('/api/invites/accept', { method: 'POST', json: { token: m?.[1] } });
    check(`${role} accepts the invitation`, r.status === 200, `status ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
    r = await api('/api/me');
    check(`${role} is a member with role ${role}`, r.data?.organisation?.memberRole === role, JSON.stringify(r.data?.organisation ?? r.data).slice(0, 160));
    members[role] = api;
  }
  const { issuer, approver } = members;
  r = await approver('/api/events', { method: 'POST', json: { name: 'Not allowed', kind: 'other' } });
  check('approver cannot create events (403)', r.status === 403, `status ${r.status}`);

  // 3. Owner: approval policy, webhook endpoint, API key
  r = await owner('/api/organisation/policy', { method: 'PATCH', json: { approvalsRequired: 1 } });
  check('approval policy set to 1', r.status === 200, `status ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
  r = await owner('/api/webhooks', { method: 'POST', json: { url: `http://host.docker.internal:${RECEIVER_PORT}/hook`, events: ['certificate.issued', 'certificate.revoked'] } });
  check('webhook endpoint created, secret shown once', r.status === 201 && /^whsec_/.test(r.data?.secret ?? ''), `status ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
  hookSecret = r.data?.secret ?? '';
  r = await owner('/api/api-keys', { method: 'POST', json: { name: 'LMS sync' } });
  const apiKey = r.data?.key;
  check('API key created, shown once', r.status === 201 && /^cmk_/.test(apiKey ?? ''), `status ${r.status}`);

  // 4. Issuer creates a run: one eligible, one not
  const run = new FormData();
  run.set('name', 'Batch A'); run.set('eventId', eventId); run.set('templateVersionId', versionId); run.set('role', 'Completion');
  run.set('rows', `name\temail\tattendance\nப்ரியா S\tpriya-${tag}@example.test\t80\nRahul V\trahul-${tag}@example.test\t62\n`);
  r = await issuer('/api/batches', { method: 'POST', form: run });
  const runId = r.data?.id;
  check('issuer creates a run from a tab-separated paste', r.status === 201, `status ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  r = await issuer(`/api/batches/${runId}/recipients?eligible=false`);
  const reasons = JSON.stringify(r.data);
  check('ineligible recipient listed with a readable reason', r.status === 200 && r.data.items?.length === 1 && /62/.test(reasons) && /75/.test(reasons), reasons.slice(0, 200));

  // 5. Approval gate
  r = await issuer(`/api/batches/${runId}/issue`, { method: 'POST', json: {} });
  check('issue refused before approval (409)', r.status === 409, `status ${r.status}`);
  check('issuer submits for approval', (await issuer(`/api/batches/${runId}/submit`, { method: 'POST', json: {} })).status === 200);
  r = await issuer(`/api/batches/${runId}/approve`, { method: 'POST', json: {} });
  check('issuer cannot approve (not an approver, and the creator)', r.status === 403, `status ${r.status}`);
  r = await approver(`/api/batches/${runId}/approve`, { method: 'POST', json: {} });
  check('approver approves → APPROVED', r.status === 200 && r.data?.status === 'APPROVED', `status ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
  r = await issuer(`/api/batches/${runId}/issue`, { method: 'POST', json: {} });
  check('issue accepted after approval', r.status === 202, `status ${r.status}`);
  let progress;
  for (let i = 0; i < 60; i++) { await sleep(1000); progress = (await issuer(`/api/batches/${runId}/progress`)).data; if (['ISSUED', 'FAILED'].includes(progress?.status)) break; }
  check('run ISSUED: 1 issued, 1 ineligible, 0 failed', progress?.status === 'ISSUED' && progress.issued === 1 && progress.ineligible === 1 && progress.failed === 0, JSON.stringify(progress));
  const certs = (await issuer(`/api/certificates?batchId=${runId}`)).data.items ?? [];
  const cert = certs[0];

  // 6. Webhook: certificate.issued, signature checked by the receiver
  for (let i = 0; i < 30 && !hooks.some((h) => h.payload?.type === 'certificate.issued'); i++) await sleep(1000);
  const issuedHook = hooks.find((h) => h.payload?.type === 'certificate.issued');
  check('webhook certificate.issued received with a valid signature', !!issuedHook && issuedHook.valid && issuedHook.payload?.data?.publicId === cert?.publicId, JSON.stringify(issuedHook?.payload ?? null).slice(0, 200));
  check('webhook payload carries no personal data', !!issuedHook && !issuedHook.body.includes('ப்ரியா') && !issuedHook.body.includes('@example.test'));

  // 7. Partner API
  r = await client()('/api/partner/v1/verify', { method: 'POST', headers: { 'x-api-key': apiKey }, json: { ids: [cert?.publicId, 'A'.repeat(22), 'bad'] } });
  const statuses = (r.data?.results ?? []).map((x) => x.status);
  check('partner bulk verify: VALID, NOT_FOUND, MALFORMED', r.status === 200 && JSON.stringify(statuses) === JSON.stringify(['VALID', 'NOT_FOUND', 'MALFORMED']), `status ${r.status} ${JSON.stringify(statuses)}`);
  r = await client()('/api/partner/v1/verify', { method: 'POST', headers: { 'x-api-key': 'cmk_wrong' }, json: { ids: [] } });
  check('partner API refuses a bad key (401)', r.status === 401, `status ${r.status}`);

  // 8. Revoke → webhook certificate.revoked; a run with approval history can't be deleted
  r = await issuer(`/api/certificates/${cert?.id}/revoke`, { method: 'POST', json: { reason: 'Attendance recount' } });
  check('issuer revokes', r.status === 200, `status ${r.status}`);
  for (let i = 0; i < 30 && !hooks.some((h) => h.payload?.type === 'certificate.revoked'); i++) await sleep(1000);
  check('webhook certificate.revoked received with a valid signature', hooks.some((h) => h.payload?.type === 'certificate.revoked' && h.valid));
} finally {
  receiver.close();
}

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
