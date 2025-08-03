// Dev-only mock of the API (Phase 1 CONTRACT-v2 + Phase 2 CONTRACT.md shapes), for browser checks while
// the real server is being built. Plain node:http, no dependencies, in-memory state. Never used in
// production or tests. Phase 2 shapes follow what P1-P3 built (their reports' "Routes / exports", read
// 2026-12-10); what is still missing on the server is listed in MD/sessions/phase2/p4-web.md.
//
//   node web/dev/mock-api.mjs            → http://127.0.0.1:4190
//   VITE_API_TARGET=http://127.0.0.1:4190 npm run dev -w web
//
// Control (GET):
//   /__mock/reset?mode=full|empty|noorg|signedout&as=u1|u2|u3&policy=0..3
//       full = seeded data; empty = organisations, no events/templates/runs. u1 owner, u2 issuer, u3 approver.
//   /__mock/as?user=u1|u2|u3                    sign in as that seeded user
//   /__mock/invite-token?email=a@b.example       the newest unaccepted invitation token for that address
//   /__mock/fail?path=/api/batches&status=503    the next matching request only
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';

const PORT = Number(process.env.MOCK_PORT ?? 4190);
const LONG_NAME = 'Venkataraghavan Subramaniam Ramaswamy Iyer Krishnamoorthy Balasubramanian Chandrasekharan Thiruvengadam Rajagopalan';
const NAME_120 = (LONG_NAME + ' Narayanaswamy').slice(0, 120);

let state;
let failNext = null; // { path, status }

const now = () => new Date().toISOString();
const later = (ms) => new Date(Date.now() + ms).toISOString();
const pid = () => randomUUID().replaceAll('-', '').slice(0, 22);
const b64 = (n) => randomBytes(n).toString('base64url');

// ---------- the static presets (P3 batches/presets.ts shape) ----------
const PRESETS = [
  { id: 'college', label: 'College course or semester', eventKind: 'course', roles: ['Completion', 'Merit'], requiredColumns: ['id'], suggestedRules: [{ column: 'attendance', op: 'gte', value: 75 }], suggestedApprovals: 1 },
  { id: 'hackathon', label: 'Hackathon', eventKind: 'hackathon', roles: ['Winner', 'Runner-up', 'Participant', 'Coordinator', 'Mentor', 'Judge'], requiredColumns: [], suggestedRules: [], suggestedApprovals: 0 },
  { id: 'webinar', label: 'Webinar', eventKind: 'webinar', roles: ['Participant', 'Speaker'], requiredColumns: [], suggestedRules: [], suggestedApprovals: 0 },
  { id: 'corporate', label: 'Corporate training', eventKind: 'workshop', roles: ['Completion', 'Member'], requiredColumns: [], suggestedRules: [], suggestedApprovals: 1 },
  { id: 'membership', label: 'Membership', eventKind: 'membership', roles: ['Member'], requiredColumns: [], suggestedRules: [], suggestedApprovals: 0 },
];

// ---------- rules (mirrors server/src/modules/batches/rules.ts, P3) ----------
const NUM = /^-?\d{1,9}(\.\d{1,2})?$/;
const q = (x) => `"${x}"`;
/** { reason } when the row fails the rule, { error } when the cell is not a number under a number rule. */
function judge(rule, raw) {
  const v = (raw ?? '').trim();
  const c = rule.column;
  if (v === '') return { reason: `${c} is empty` };
  if (rule.op === 'not_empty') return {};
  if (['gte', 'gt', 'lte', 'lt'].includes(rule.op)) {
    if (!NUM.test(v)) return { error: { column: c, code: 'NOT_A_NUMBER', message: 'must be a number with at most 2 decimals, without a % sign' } };
    const n = Number(v);
    const x = rule.value;
    const pass = rule.op === 'gte' ? n >= x : rule.op === 'gt' ? n > x : rule.op === 'lte' ? n <= x : n < x;
    return pass ? {} : { reason: `${c} ${v} ${{ gte: 'is below', gt: 'is not above', lte: 'is above', lt: 'is not below' }[rule.op]} ${x}` };
  }
  const same = (a, b) => a.toLowerCase() === String(b).toLowerCase();
  if (rule.op === 'eq') return same(v, rule.value) ? {} : { reason: `${c} ${q(v)} is not ${q(rule.value)}` };
  if (rule.op === 'neq') return same(v, rule.value) ? { reason: `${c} is ${q(v)}, which is excluded` } : {};
  if (rule.op === 'one_of') return rule.value.some((x) => same(v, x)) ? {} : { reason: `${c} ${q(v)} is not one of ${rule.value.map(q).join(', ')}` };
  return {};
}

// ---------- seed ----------
function recipientsFor(batchId, n) {
  const names = ['प्रिया शर्मा', 'கார்த்திகேயன் சுப்பிரமணியம்', NAME_120, 'Aisha Khan', 'Rahul Verma', 'Meera Nair', 'Arjun Reddy', 'ঋতুপর্ণা বন্দ্যোপাধ্যায়'];
  return Array.from({ length: n }, (_, i) => ({
    id: randomUUID(),
    batchId,
    rowNumber: i + 2,
    externalId: i % 3 === 2 ? null : `STU-${String(1001 + i)}`,
    fullName: names[i % names.length],
    email: i % 5 === 3 ? null : `student${i + 1}@college.example`,
    fields: { grade: ['A', 'B+', 'A+'][i % 3], attendance: String([92, 81, 62, 77.5, 70, 88, 95, 40][i % 8]) },
    eligible: true, ineligibleReasons: null, overrideReason: null, overriddenBy: null, overriddenAt: null,
  }));
}

function certFor(b, r, status = 'VALID') {
  return {
    id: randomUUID(), publicId: pid(), batchId: b.id, eventId: b.eventId, role: b.role, eventName: state.events.find((e) => e.id === b.eventId)?.name ?? null, recipientId: r.id, externalId: r.externalId,
    holderName: r.fullName, email: r.email, status, issuedAt: now(),
    revokedAt: status === 'REVOKED' ? now() : null, revokeReason: status === 'REVOKED' ? 'Issued with the wrong name' : null, replacedBy: null,
  };
}

function reset(mode = 'full', as = 'u1', policy = 1) {
  state = {
    signedIn: mode !== 'signedout',
    userId: as,
    users: [
      { id: 'u1', email: 'organiser@club.example', name: 'Organiser' },
      { id: 'u2', email: 'priya@club.example', name: 'प्रिया शर्मा' },
      { id: 'u3', email: 'karthik@club.example', name: 'கார்த்திகேயன் சுப்பிரமணியம்' },
    ],
    memberships: [], activeByUser: {}, invites: [],
    orgs: [], events: [], templates: [], versions: [], batches: [], recipients: [], certificates: [], votes: [], ruleSets: [],
    apiKeys: [], webhooks: [], deliveries: [],
  };
  if (mode === 'noorg' || mode === 'signedout') return;
  state.orgs.push(
    { id: 'o1', name: 'Coimbatore Coding Club', kind: 'club', website: 'https://club.example', contactEmail: 'hello@club.example', approvalsRequired: policy },
    { id: 'o2', name: 'Sri Ramakrishna Institute of Technology', kind: 'institute', website: null, contactEmail: null, approvalsRequired: 0 },
  );
  const join = (orgId, userId, role, daysAgo) => state.memberships.push({ orgId, userId, role, joinedAt: new Date(Date.now() - daysAgo * 864e5).toISOString() });
  join('o1', 'u1', 'owner', 40);
  join('o1', 'u2', 'issuer', 20);
  join('o1', 'u3', 'approver', 10);
  join('o2', 'u1', 'owner', 5);
  for (const u of ['u1', 'u2', 'u3']) state.activeByUser[u] = 'o1';
  state.invites.push({ id: randomUUID(), orgId: 'o1', email: 'meera@club.example', role: 'issuer', token: b64(32), expiresAt: later(6 * 864e5), createdAt: now(), acceptedAt: null });
  if (mode === 'empty') return;

  const ev = (name, kind, startsOn, endsOn, locationKind, location, about) => {
    const e = { id: randomUUID(), orgId: 'o1', name, kind, startsOn, endsOn, locationKind, location, about, archivedAt: null, createdAt: now() };
    state.events.push(e);
    return e;
  };
  const hack = ev('Hack Coimbatore 2026', 'hackathon', '2026-10-06', '2026-10-07', 'in_person', 'PSG Tech, Coimbatore', '24-hour student hackathon.');
  ev('Intro to Rust webinar', 'webinar', '2026-11-20', null, 'online', null, null);
  state.ruleSets.push(
    { id: randomUUID(), eventId: hack.id, version: 1, rules: [{ column: 'attendance', op: 'gte', value: 60 }], createdBy: 'u1', createdAt: new Date(Date.now() - 3 * 864e5).toISOString() },
    { id: randomUUID(), eventId: hack.id, version: 2, rules: [{ column: 'attendance', op: 'gte', value: 75 }, { column: 'email', op: 'not_empty', value: null }], createdBy: 'u1', createdAt: new Date(Date.now() - 864e5).toISOString() },
  );
  const t = { id: randomUUID(), orgId: 'o1', name: 'Hackathon certificate', defaultRole: 'Participant', createdAt: now() };
  const v = {
    id: randomUUID(), templateId: t.id, version: 1, pageWidthPt: 841.89, pageHeightPt: 595.28, usedByBatches: true, createdAt: now(),
    layout: { version: 1, showVerifyDomain: true, fields: [
      { key: 'recipient.full_name', kind: 'text', x: 120.9, y: 250, width: 600, align: 'center', fontSize: 32, color: '#1a1a1a', font: 'serif' },
      { key: 'role', kind: 'text', x: 120.9, y: 300, width: 600, align: 'center', fontSize: 18, color: '#333333', font: 'sans' },
      { key: 'event.name', kind: 'text', x: 120.9, y: 330, width: 600, align: 'center', fontSize: 18, color: '#333333', font: 'sans' },
      { key: 'event.dates', kind: 'text', x: 80, y: 500, width: 260, align: 'left', fontSize: 12, color: '#333333', font: 'sans' },
      { key: 'qr', kind: 'qr', x: 690, y: 440, size: 90 },
    ] },
  };
  state.templates.push(t, { id: randomUUID(), orgId: 'o1', name: 'Winner certificate', defaultRole: 'Winner', createdAt: now() });
  state.versions.push(v, { ...v, id: randomUUID(), templateId: state.templates[1].id, usedByBatches: false });
  const rs2 = state.ruleSets[1];
  const mk = (name, role, status, n, createdBy, extra = {}) => {
    const b = {
      id: randomUUID(), orgId: 'o1', name, eventId: hack.id, role, templateVersionId: v.id, source: 'upload', emailSubject: null, emailBody: null, status, rowCount: n,
      createdAt: now(), createdBy, issueRequestedAt: null, issuedAt: status === 'ISSUED' ? now() : null, ruleSetId: null,
      approvalsRequired: 0, submittedAt: null, submittedBy: null, ...extra,
    };
    state.batches.push(b);
    const rs = recipientsFor(b.id, n);
    if (b.ruleSetId === rs2.id) for (const r of rs) applyRules(r, rs2.rules, { email: r.email ?? '', ...r.fields });
    state.recipients.push(...rs);
    return { b, rs };
  };
  mk('Hack Coimbatore 2026 · Participant', 'Participant', 'READY', 8, 'u2', { ruleSetId: rs2.id });
  mk('Hack Coimbatore 2026 · Mentor', 'Mentor', 'PENDING_APPROVAL', 4, 'u2', { approvalsRequired: 1, submittedAt: now(), submittedBy: 'u2', round: 1 });
  // created by the owner: the owner can't approve it (OWN_RUN), the approver can
  mk('Hack Coimbatore 2026 · Coordinator', 'Coordinator', 'PENDING_APPROVAL', 2, 'u1', { approvalsRequired: 1, submittedAt: now(), submittedBy: 'u1', round: 1 });
  const returned = mk('Hack Coimbatore 2026 · Judge', 'Judge', 'RETURNED', 3, 'u2', { approvalsRequired: 1, submittedAt: now(), submittedBy: 'u2', round: 1 });
  state.votes.push({ batchId: returned.b.id, round: 1, userId: 'u3', decision: 'RETURN', reason: 'Two judges are missing from the list; add them and submit again.', at: now() });
  const rejected = mk('Hack Coimbatore 2026 · Volunteer', 'Volunteer', 'REJECTED', 2, 'u2', { approvalsRequired: 1, submittedAt: now(), submittedBy: 'u2', round: 1 });
  state.votes.push({ batchId: rejected.b.id, round: 1, userId: 'u1', decision: 'REJECT', reason: 'This event had no volunteers; these are participants.', at: now() });
  const done = mk('Hack Coimbatore 2026 · Winner', 'Winner', 'ISSUED', 6, 'u1');
  done.rs.forEach((r, i) => state.certificates.push(certFor(done.b, r, i === 1 ? 'REVOKED' : 'VALID')));

  state.apiKeys.push({ id: randomUUID(), orgId: 'o1', name: 'LMS sync', prefix: b64(6).slice(0, 8), createdBy: 'u1', createdAt: new Date(Date.now() - 9 * 864e5).toISOString(), lastUsedAt: new Date(Date.now() - 3600e3).toISOString(), revokedAt: null });
  const hook = { id: randomUUID(), orgId: 'o1', url: 'https://hr.example.com/hooks/certificates', events: ['certificate.issued', 'certificate.revoked'], active: true, createdAt: new Date(Date.now() - 7 * 864e5).toISOString() };
  state.webhooks.push(hook);
  const c0 = state.certificates[0];
  state.deliveries.push(
    { id: randomUUID(), endpointId: hook.id, eventId: randomUUID(), type: 'certificate.issued', status: 'DELIVERED', attempts: 1, lastStatusCode: 200, nextAttemptAt: null, createdAt: new Date(Date.now() - 2 * 3600e3).toISOString(), deliveredAt: new Date(Date.now() - 2 * 3600e3).toISOString(), publicId: c0.publicId },
    { id: randomUUID(), endpointId: hook.id, eventId: randomUUID(), type: 'certificate.revoked', status: 'FAILED', attempts: 14, lastStatusCode: 500, nextAttemptAt: null, createdAt: new Date(Date.now() - 30 * 3600e3).toISOString(), deliveredAt: null, publicId: c0.publicId },
    { id: randomUUID(), endpointId: hook.id, eventId: randomUUID(), type: 'certificate.issued', status: 'PENDING', attempts: 2, lastStatusCode: 503, nextAttemptAt: later(60e3), createdAt: new Date(Date.now() - 5 * 60e3).toISOString(), deliveredAt: null, publicId: c0.publicId },
  );
}
reset();

const user = () => state.users.find((u) => u.id === state.userId) ?? null;
const activeOrgId = () => {
  const a = state.activeByUser[state.userId];
  return a && state.memberships.some((m) => m.orgId === a && m.userId === state.userId) ? a : null;
};
const org = () => state.orgs.find((o) => o.id === activeOrgId()) ?? null;
const myRole = () => state.memberships.find((m) => m.orgId === activeOrgId() && m.userId === state.userId)?.role ?? null;
const mine = (list) => list.filter((x) => !x.orgId || x.orgId === activeOrgId());
const eventOf = (id) => mine(state.events).find((e) => e.id === id);
const nameOf = (userId) => state.users.find((u) => u.id === userId)?.name ?? null;
const currentRules = (eventId) => state.ruleSets.filter((r) => r.eventId === eventId).sort((a, b) => b.version - a.version)[0] ?? null;

function applyRules(r, rules, row) {
  const reasons = rules.map((rule) => judge(rule, row[rule.column]).reason).filter(Boolean);
  r.eligible = reasons.length === 0;
  r.ineligibleReasons = reasons.length ? reasons : null;
}

/** Comma, tab or semicolon (whichever the header row has most of); double quotes allowed. */
function splitSheet(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const head = lines[0] ?? '';
  const counts = [',', '\t', ';'].map((d) => [d, head.split(d).length - 1]);
  const delim = counts.sort((a, b) => b[1] - a[1])[0][1] > 0 ? counts[0][0] : ',';
  const cells = (line) => {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === delim) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  const raw = cells(head);
  return { raw, header: raw.map((h) => h.toLowerCase()), lines: lines.slice(1).map((l, i) => ({ row: i + 2, text: l, cells: cells(l) })) };
}

/** Tiny sheet check for the mock. Enough to produce realistic row errors. */
function checkRows(text, rules, version) {
  const { raw, header, lines } = splitSheet(text);
  const errors = [];
  if (!header.includes('name')) errors.push({ row: 1, column: 'name', code: 'MISSING_COLUMN', message: 'the header row has no "name" column' });
  if (errors.length) return { errors, rows: [] };
  // Rule columns must match the header exactly (P3).
  const missing = [...new Set((rules ?? []).map((r) => r.column).filter((c) => !raw.includes(c)))];
  if (missing.length)
    return { errors: missing.map((c) => ({ row: 1, column: c, code: 'MISSING_RULE_COLUMN', message: `the eligibility rules (version ${version}) check the column "${c}", which the sheet does not have` })), rows: [] };
  const rows = [];
  const seen = new Map();
  for (const { row, text: line, cells } of lines) {
    if (!line.trim()) continue;
    const get = (k) => cells[header.indexOf(k)] ?? '';
    const name = get('name');
    const email = header.includes('email') ? get('email') : '';
    const id = header.includes('id') ? get('id') : '';
    if (!name) errors.push({ row, column: 'name', code: 'REQUIRED', message: 'the name is empty' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push({ row, column: 'email', code: 'INVALID_EMAIL', message: `not an e-mail address: "${email}"` });
    const key = (email || id || name).toLowerCase();
    if (key && seen.has(key)) errors.push({ row, column: email ? 'email' : id ? 'id' : 'name', code: 'DUPLICATE_IDENTITY', message: `the same person as row ${seen.get(key)}` });
    else if (key) seen.set(key, row);
    const all = {};
    raw.forEach((h, j) => { if (h) all[h] = cells[j] ?? ''; });
    for (const rule of rules ?? []) {
      const e = judge(rule, all[rule.column]).error;
      if (e) errors.push({ row, ...e });
    }
    const fields = {};
    for (const [k, v] of Object.entries(all)) if (!['name', 'email', 'id'].includes(k.toLowerCase())) fields[k] = v;
    rows.push({ rowNumber: row, fullName: name, email: email || null, externalId: id || null, fields, all });
  }
  if (!errors.length && !rows.length) errors.push({ row: 2, column: null, code: 'NO_ROWS', message: 'the sheet has no recipient rows' });
  return { errors, rows };
}

const SHEET_CSV = 'name,email,id,attendance\nAisha Khan,aisha@college.example,STU-2001,91\nRahul Verma,rahul@college.example,STU-2002,58\nMeera Nair,meera@college.example,STU-2003,77.5\nप्रिया शर्मा,priya.s@college.example,STU-2004,74.99';

// ---------- http helpers ----------
const send = (res, status, body, headers = {}) => {
  const isBuf = Buffer.isBuffer(body);
  res.writeHead(status, { 'content-type': isBuf ? headers['content-type'] : 'application/json', ...headers });
  res.end(isBuf ? body : body === undefined ? '' : JSON.stringify(body));
};
const err = (res, status, error, detail) => send(res, status, detail === undefined ? { error } : { error, detail });
const noContent = (res) => res.writeHead(204).end();

function page(items, url, limit = 50) {
  const cursor = url.searchParams.get('cursor');
  const start = cursor ? items.findIndex((i) => String(i.id) === cursor) + 1 : 0;
  const slice = items.slice(start, start + limit);
  return { items: slice, nextCursor: start + limit < items.length ? String(slice.at(-1).id) : null };
}

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}
const json = async (req) => {
  try { return JSON.parse((await body(req)).toString('utf8') || '{}'); } catch { return {}; }
};
function multipart(buf) {
  const text = buf.toString('latin1');
  const fields = {};
  for (const m of text.matchAll(/name="([^"]+)"(?:; filename="([^"]*)")?\r\n(?:[^\r\n]+\r\n)*\r\n([\s\S]*?)\r\n--/g)) {
    const value = Buffer.from(m[3], 'latin1').toString('utf8');
    fields[m[1]] = m[2] !== undefined ? { filename: m[2], text: value } : value;
  }
  return fields;
}

function backgroundSvg() {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 842 595" width="842" height="595">
<rect width="842" height="595" fill="#fbf8ef"/><rect x="18" y="18" width="806" height="559" fill="none" stroke="#7a5c1e" stroke-width="6"/>
<rect x="32" y="32" width="778" height="531" fill="none" stroke="#7a5c1e" stroke-width="1.5"/>
<text x="421" y="140" text-anchor="middle" font-family="Georgia, serif" font-size="40" fill="#3b2f12">Certificate</text>
<text x="421" y="210" text-anchor="middle" font-family="Georgia, serif" font-size="16" fill="#5b4a22">This is to certify that</text></svg>`);
}

/** A one-page PDF with real xref offsets, so browsers open it. */
function samplePdf() {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = 'BT /F1 28 Tf 250 330 Td (Mock preview: sample values) Tj ET';
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ---------- permissions (CONTRACT.md "Permissions", by method + route pattern) ----------
const OWNER_ONLY = [/^\/api\/members/, /^\/api\/invites(\/[^/]+)?$/, /^\/api\/organisation(\/policy)?$/, /^\/api\/api-keys/, /^\/api\/webhooks/, /^\/api\/webhook-deliveries/];
const DECIDE = /^\/api\/batches\/[^/]+\/(approve|return|reject)$/;
const NO_ROLE_NEEDED = [/^\/api\/me$/, /^\/api\/organisations(\/[^/]+\/activate)?$/, /^\/api\/invites\/accept$/];
function allowed(method, path, role) {
  if (NO_ROLE_NEEDED.some((re) => re.test(path))) return true;
  if (OWNER_ONLY.some((re) => re.test(path))) return role === 'owner'; // their GETs too
  if (method === 'GET') return true;
  if (DECIDE.test(path)) return role === 'owner' || role === 'approver';
  return role === 'owner' || role === 'issuer';
}

// ---------- routes ----------
const routes = [];
const on = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn });

on('GET', '/__mock/reset', (req, res, p, url) => {
  const q = url.searchParams;
  reset(q.get('mode') ?? 'full', q.get('as') ?? 'u1', Number(q.get('policy') ?? 1));
  send(res, 200, { ok: true });
});
on('GET', '/__mock/as', (req, res, p, url) => { state.userId = url.searchParams.get('user') ?? 'u1'; state.signedIn = true; send(res, 200, { user: user() }); });
on('GET', '/__mock/invite-token', (req, res, p, url) => {
  const inv = state.invites.filter((i) => i.email === url.searchParams.get('email') && !i.acceptedAt).at(-1);
  return inv ? send(res, 200, { token: inv.token }) : err(res, 404, 'NOT_FOUND');
});
on('GET', '/__mock/fail', (req, res, p, url) => { failNext = { path: url.searchParams.get('path'), status: Number(url.searchParams.get('status') ?? 503) }; send(res, 200, failNext); });

// --- auth ---
on('POST', '/api/auth/sign-in/email', async (req, res) => {
  const b = await json(req);
  if (b.password === 'wrong-password') return send(res, 401, { code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' });
  let u = state.users.find((x) => x.email === b.email);
  if (!u) {
    u = { id: randomUUID(), email: b.email, name: b.email?.split('@')[0] ?? 'User' };
    state.users.push(u);
  }
  state.signedIn = true;
  state.userId = u.id;
  send(res, 200, { redirect: false, token: 'mock', user: u });
});
on('POST', '/api/auth/sign-up/email', async (req, res) => {
  const b = await json(req);
  if (b.email === 'taken@club.example' || state.users.some((x) => x.email === b.email)) return send(res, 422, { code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL', message: 'User already exists. Use another email.' });
  const u = { id: randomUUID(), email: b.email, name: b.name };
  state.users.push(u);
  state.signedIn = true;
  state.userId = u.id;
  send(res, 200, { token: 'mock', user: u });
});
on('POST', '/api/auth/sign-out', (req, res) => { state.signedIn = false; send(res, 200, { success: true }); });

// --- me and organisations ---
on('GET', '/api/me', (req, res) => {
  const o = org();
  const orgs = state.memberships.filter((m) => m.userId === state.userId).map((m) => state.orgs.find((x) => x.id === m.orgId));
  send(res, 200, {
    user: user(),
    organisation: o ? { id: o.id, name: o.name, kind: o.kind, website: o.website, contactEmail: o.contactEmail, memberRole: myRole(), approvalsRequired: o.approvalsRequired } : null,
    organisations: orgs.map(({ id, name, kind }) => ({ id, name, kind })),
  });
});
on('POST', '/api/organisations', async (req, res) => {
  const b = await json(req);
  if (!b.name || !b.kind) return err(res, 400, 'INVALID_INPUT');
  const o = { id: randomUUID(), name: b.name, kind: b.kind, website: b.website ?? null, contactEmail: b.contactEmail ?? null, approvalsRequired: 0 };
  state.orgs.push(o);
  state.memberships.push({ orgId: o.id, userId: state.userId, role: 'owner', joinedAt: now() });
  state.activeByUser[state.userId] = o.id;
  send(res, 201, { id: o.id, name: o.name, kind: o.kind });
});
on('POST', '/api/organisations/:id/activate', (req, res, p) => {
  if (!state.memberships.some((m) => m.orgId === p.id && m.userId === state.userId)) return err(res, 404, 'NOT_FOUND');
  state.activeByUser[state.userId] = p.id;
  noContent(res);
});
on('PATCH', '/api/organisation', async (req, res) => {
  const o = org();
  const b = await json(req);
  if (b.website && !/^https:\/\//.test(b.website)) return err(res, 400, 'INVALID_INPUT', { issues: [{ path: 'website', code: 'invalid_format' }] });
  for (const k of ['name', 'kind', 'website', 'contactEmail']) if (k in b) o[k] = b[k];
  send(res, 200, { id: o.id, name: o.name, kind: o.kind, website: o.website, contactEmail: o.contactEmail });
});
on('PATCH', '/api/organisation/policy', async (req, res) => {
  const b = await json(req);
  if (!Number.isInteger(b.approvalsRequired) || b.approvalsRequired < 0 || b.approvalsRequired > 3) return err(res, 400, 'INVALID_INPUT');
  org().approvalsRequired = b.approvalsRequired;
  send(res, 200, { approvalsRequired: b.approvalsRequired });
});

// --- members and invitations (P1) ---
const memberView = (m) => { const u = state.users.find((x) => x.id === m.userId); return { userId: m.userId, name: u?.name ?? null, email: u?.email ?? null, role: m.role, joinedAt: m.joinedAt }; };
const orgMembers = () => state.memberships.filter((m) => m.orgId === activeOrgId());
const ownerCount = () => orgMembers().filter((m) => m.role === 'owner').length;
on('GET', '/api/members', (req, res) => send(res, 200, orgMembers().map(memberView)));
on('PATCH', '/api/members/:userId', async (req, res, p) => {
  const m = orgMembers().find((x) => x.userId === p.userId);
  if (!m) return err(res, 404, 'NOT_FOUND');
  const { role } = await json(req);
  if (!['owner', 'issuer', 'approver'].includes(role)) return err(res, 400, 'INVALID_INPUT');
  if (m.role === 'owner' && role !== 'owner' && ownerCount() === 1) return err(res, 409, 'LAST_OWNER');
  m.role = role;
  send(res, 200, memberView(m));
});
on('DELETE', '/api/members/:userId', (req, res, p) => {
  const m = orgMembers().find((x) => x.userId === p.userId);
  if (!m) return err(res, 404, 'NOT_FOUND');
  if (m.role === 'owner' && ownerCount() === 1) return err(res, 409, 'LAST_OWNER');
  state.memberships.splice(state.memberships.indexOf(m), 1);
  noContent(res);
});
const inviteView = (i) => ({ id: i.id, email: i.email, role: i.role, createdAt: i.createdAt, expiresAt: i.expiresAt, sentAt: i.createdAt });
on('GET', '/api/invites', (req, res) => send(res, 200, state.invites.filter((i) => i.orgId === activeOrgId() && !i.acceptedAt).map(inviteView)));
on('POST', '/api/invites', async (req, res) => {
  const b = await json(req);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email ?? '') || !['owner', 'issuer', 'approver'].includes(b.role)) return err(res, 400, 'INVALID_INPUT');
  const email = b.email.trim().toLowerCase();
  if (orgMembers().some((m) => state.users.find((u) => u.id === m.userId)?.email === email)) return err(res, 409, 'ALREADY_MEMBER');
  if (state.invites.some((x) => x.orgId === activeOrgId() && x.email === email && !x.acceptedAt)) return err(res, 409, 'INVITE_EXISTS');
  const i = { id: randomUUID(), orgId: activeOrgId(), email, role: b.role, token: b64(32), expiresAt: later(7 * 864e5), createdAt: now(), acceptedAt: null };
  state.invites.push(i);
  send(res, 201, { id: i.id, email: i.email, role: i.role, expiresAt: i.expiresAt });
});
on('DELETE', '/api/invites/:id', (req, res, p) => {
  const i = state.invites.find((x) => x.id === p.id && x.orgId === activeOrgId());
  if (!i) return err(res, 404, 'NOT_FOUND');
  state.invites.splice(state.invites.indexOf(i), 1);
  noContent(res);
});
on('POST', '/api/invites/accept', async (req, res) => {
  const { token } = await json(req);
  const i = state.invites.find((x) => x.token === token);
  if (!i || i.acceptedAt || i.expiresAt < now()) return err(res, 404, 'INVITE_INVALID');
  if (user().email.toLowerCase() !== i.email) return err(res, 403, 'EMAIL_MISMATCH');
  if (state.memberships.some((m) => m.orgId === i.orgId && m.userId === state.userId)) return err(res, 409, 'ALREADY_MEMBER');
  i.acceptedAt = now();
  state.memberships.push({ orgId: i.orgId, userId: state.userId, role: i.role, joinedAt: now() });
  state.activeByUser[state.userId] = i.orgId;
  send(res, 200, { organisationId: i.orgId });
});

// --- events and rules (P3) ---
on('GET', '/api/events', (req, res, p, url) => send(res, 200, page(mine(state.events).filter((e) => url.searchParams.get('archived') === 'true' || !e.archivedAt), url)));
on('GET', '/api/events/:id', (req, res, p) => { const e = eventOf(p.id); return e ? send(res, 200, e) : err(res, 404, 'NOT_FOUND'); });
on('POST', '/api/events', async (req, res) => {
  const b = await json(req);
  if (!b.name || !b.kind) return err(res, 400, 'INVALID_INPUT');
  const e = { id: randomUUID(), orgId: activeOrgId(), archivedAt: null, createdAt: now(), ...b };
  state.events.unshift(e);
  send(res, 201, e);
});
on('PATCH', '/api/events/:id', async (req, res, p) => {
  const e = eventOf(p.id);
  if (!e) return err(res, 404, 'NOT_FOUND');
  Object.assign(e, await json(req));
  send(res, 200, e);
});
const ruleSetView = (r) => ({ eventId: r.eventId, ruleSetId: r.id, version: r.version, rules: r.rules, createdBy: r.createdBy, createdAt: r.createdAt });
on('GET', '/api/events/:id/rules', (req, res, p) => {
  if (!eventOf(p.id)) return err(res, 404, 'NOT_FOUND');
  const r = currentRules(p.id);
  send(res, 200, r ? ruleSetView(r) : { eventId: p.id, ruleSetId: null, version: null, rules: [], createdBy: null, createdAt: null });
});
on('GET', '/api/events/:id/rules/versions', (req, res, p) => {
  if (!eventOf(p.id)) return err(res, 404, 'NOT_FOUND');
  const used = new Set(state.batches.map((b) => b.ruleSetId));
  send(res, 200, { items: state.ruleSets.filter((r) => r.eventId === p.id).sort((a, b) => b.version - a.version).map((r) => ({ ...ruleSetView(r), usedByBatches: used.has(r.id) })) });
});
on('PUT', '/api/events/:id/rules', async (req, res, p) => {
  if (!eventOf(p.id)) return err(res, 404, 'NOT_FOUND');
  const { rules } = await json(req);
  const ops = ['gte', 'gt', 'lte', 'lt', 'eq', 'neq', 'not_empty', 'one_of'];
  const bad = !Array.isArray(rules) || rules.length > 20 || rules.some((r) => !r?.column?.trim() || !ops.includes(r.op) || (['gte', 'gt', 'lte', 'lt'].includes(r.op) && typeof r.value !== 'number') || (r.op === 'one_of' && (!Array.isArray(r.value) || !r.value.length)));
  if (bad) return err(res, 400, 'INVALID_INPUT');
  const cur = currentRules(p.id);
  const r = { id: randomUUID(), eventId: p.id, version: (cur?.version ?? 0) + 1, rules, createdBy: state.userId, createdAt: now() };
  state.ruleSets.push(r);
  send(res, 201, ruleSetView(r));
});
on('GET', '/api/presets', (req, res) => send(res, 200, { items: PRESETS }));

// --- templates ---
const latest = (tid) => state.versions.filter((v) => v.templateId === tid).sort((a, b) => b.version - a.version)[0];
on('GET', '/api/templates', (req, res, p, url) => {
  const items = mine(state.templates).map((t) => { const v = latest(t.id); return { ...t, latestVersion: v ? { id: v.id, version: v.version } : null }; });
  send(res, 200, page(items, url));
});
on('POST', '/api/templates', async (req, res) => {
  const f = multipart(await body(req));
  if (!/\.(png|jpe?g)$/i.test(f.file?.filename ?? '')) return err(res, 422, 'UNSUPPORTED_FILE_TYPE', { accepted: ['image/png', 'image/jpeg'] });
  const t = { id: randomUUID(), orgId: activeOrgId(), name: f.name, defaultRole: f.defaultRole ?? null, createdAt: now() };
  const v = { id: randomUUID(), templateId: t.id, version: 1, pageWidthPt: 841.89, pageHeightPt: 595.28, usedByBatches: false, createdAt: now(), layout: { version: 1, showVerifyDomain: true, fields: [] } };
  state.templates.unshift(t);
  state.versions.push(v);
  send(res, 201, { id: t.id, name: t.name, version: 1, versionId: v.id, pageWidthPt: v.pageWidthPt, pageHeightPt: v.pageHeightPt });
});
on('GET', '/api/templates/:id', (req, res, p) => {
  const t = state.templates.find((x) => x.id === p.id);
  if (!t) return err(res, 404, 'NOT_FOUND');
  send(res, 200, { ...t, latestVersion: latest(t.id) });
});
on('POST', '/api/templates/:id/copy', (req, res, p) => {
  const src = state.templates.find((x) => x.id === p.id);
  const v0 = src && latest(src.id);
  if (!src || !v0) return err(res, 404, 'NOT_FOUND');
  const t = { ...src, id: randomUUID(), name: `${src.name} (copy)`, createdAt: now() };
  const v = { ...v0, id: randomUUID(), templateId: t.id, version: 1, usedByBatches: false, layout: structuredClone(v0.layout) };
  state.templates.unshift(t);
  state.versions.push(v);
  send(res, 201, { id: t.id, name: t.name, version: 1, versionId: v.id });
});
on('PUT', '/api/templates/:id/layout', async (req, res, p) => {
  const cur = latest(p.id);
  if (!cur) return err(res, 404, 'NOT_FOUND');
  const { layout } = await json(req);
  if (cur.usedByBatches) {
    const v = { ...cur, id: randomUUID(), version: cur.version + 1, layout, usedByBatches: false, createdAt: now() };
    state.versions.push(v);
    return send(res, 200, { templateId: p.id, versionId: v.id, version: v.version, newVersion: true });
  }
  cur.layout = layout;
  send(res, 200, { templateId: p.id, versionId: cur.id, version: cur.version, newVersion: false });
});
on('GET', '/api/template-versions/:id/background', (req, res) => send(res, 200, backgroundSvg(), { 'content-type': 'image/svg+xml' }));
on('POST', '/api/template-versions/:id/preview', (req, res) => send(res, 200, samplePdf(), { 'content-type': 'application/pdf', 'cache-control': 'no-store' }));

// --- runs ("batches") ---
const batchOf = (id) => mine(state.batches).find((x) => x.id === id);
// The real batch columns (P3, 2026-12-10). createdBy and the approval columns stay internal here because the
// server does not return them yet (p4-web.md change request); approvals come from /approvals.
const batchView = (b) => {
  const { orgId, createdBy, approvalsRequired, submittedAt, submittedBy, round, ...rest } = b;
  void orgId, createdBy, approvalsRequired, submittedAt, submittedBy, round;
  return { ...rest, eventName: eventOf(b.eventId)?.name ?? null, ruleVersion: state.ruleSets.find((r) => r.id === b.ruleSetId)?.version ?? null };
};
const counts = (b) => {
  const rs = state.recipients.filter((r) => r.batchId === b.id);
  return { ineligible: rs.filter((r) => !r.eligible && !r.overrideReason).length, overridden: rs.filter((r) => r.overrideReason).length };
};
on('GET', '/api/batches', (req, res, p, url) => {
  const ev = url.searchParams.get('eventId');
  const st = url.searchParams.get('status');
  send(res, 200, page(mine(state.batches).filter((b) => (!ev || b.eventId === ev) && (!st || b.status === st)).map(batchView), url));
});
on('POST', '/api/batches', async (req, res) => {
  const f = multipart(await body(req));
  if (!eventOf(f.eventId)) return err(res, 404, 'NOT_FOUND', { field: 'eventId' });
  if (!f.role || f.role.trim().length > 80) return err(res, 400, 'INVALID_INPUT');
  let text;
  let source;
  if (f.sourceUrl) {
    let u;
    try { u = new URL(f.sourceUrl); } catch { u = null; }
    if (!u) return err(res, 400, 'INVALID_SOURCE_URL', { reason: 'not_a_url' });
    if (u.protocol !== 'https:') return err(res, 400, 'INVALID_SOURCE_URL', { reason: 'not_https' });
    if (u.hostname !== 'docs.google.com') return err(res, 400, 'INVALID_SOURCE_URL', { reason: 'host_not_allowed' });
    if (u.pathname.includes('private')) return err(res, 422, 'SOURCE_UNREADABLE', { reason: 'redirect_not_allowed' });
    text = SHEET_CSV;
    source = 'url';
  } else {
    text = f.file ? f.file.text : (f.rows ?? '');
    source = f.file ? 'upload' : 'paste';
  }
  const rs = currentRules(f.eventId);
  const { errors, rows } = checkRows(text, rs?.rules, rs?.version);
  if (errors.length) return err(res, 422, 'INVALID_ROWS', { errors });
  const b = {
    id: randomUUID(), orgId: activeOrgId(), name: f.name, eventId: f.eventId, role: f.role.trim(), templateVersionId: f.templateVersionId, source, emailSubject: f.emailSubject ?? null, emailBody: f.emailBody ?? null,
    status: 'READY', rowCount: rows.length, createdAt: now(), createdBy: state.userId, issueRequestedAt: null, issuedAt: null, ruleSetId: rs?.id ?? null, approvalsRequired: 0, submittedAt: null, submittedBy: null,
  };
  state.batches.unshift(b);
  for (const { all, ...r } of rows) {
    const rec = { id: randomUUID(), batchId: b.id, ...r, eligible: true, ineligibleReasons: null, overrideReason: null, overriddenBy: null, overriddenAt: null };
    if (rs) applyRules(rec, rs.rules, all);
    state.recipients.push(rec);
  }
  const v = state.versions.find((x) => x.id === f.templateVersionId);
  if (v) v.usedByBatches = true;
  send(res, 201, { ...batchView(b), ...counts(b) });
});
on('GET', '/api/batches/:id', (req, res, p) => {
  const b = batchOf(p.id);
  if (!b) return err(res, 404, 'NOT_FOUND');
  const cs = state.certificates.filter((c) => c.batchId === b.id);
  const n = (s) => cs.filter((c) => c.status === s).length;
  send(res, 200, { ...batchView(b), ...counts(b), recipientCount: state.recipients.filter((r) => r.batchId === b.id).length, certificates: { VALID: n('VALID'), REVOKED: n('REVOKED'), REPLACED: n('REPLACED') } });
});
on('PATCH', '/api/batches/:id', async (req, res, p) => {
  const b = batchOf(p.id);
  if (!b) return err(res, 404, 'NOT_FOUND');
  if (b.status !== 'READY' && b.status !== 'RETURNED') return err(res, 409, 'NOT_EDITABLE', { status: b.status });
  const x = await json(req);
  for (const k of ['name', 'role', 'emailSubject', 'emailBody']) if (k in x) b[k] = typeof x[k] === 'string' && x[k].trim() === '' ? null : x[k];
  send(res, 200, batchView(b));
});
on('GET', '/api/batches/:id/recipients', (req, res, p, url) => {
  const el = url.searchParams.get('eligible');
  send(res, 200, page(state.recipients.filter((r) => r.batchId === p.id && (el === null || String(r.eligible) === el)), url));
});
on('POST', '/api/batches/:id/recipients/:rid/override', async (req, res, p) => {
  const b = batchOf(p.id);
  const r = state.recipients.find((x) => x.id === p.rid && x.batchId === p.id);
  if (!b || !r) return err(res, 404, 'NOT_FOUND');
  if (!['READY', 'RETURNED'].includes(b.status)) return err(res, 409, 'NOT_EDITABLE', { status: b.status });
  if (r.eligible) return err(res, 409, 'NOT_INELIGIBLE');
  if (r.overrideReason) return err(res, 409, 'ALREADY_OVERRIDDEN');
  const { reason } = await json(req);
  if (typeof reason !== 'string' || reason.trim().length < 3 || reason.trim().length > 500) return err(res, 400, 'INVALID_INPUT');
  Object.assign(r, { overrideReason: reason.trim(), overriddenBy: state.userId, overriddenAt: now() });
  send(res, 200, r);
});

// Approvals (P1). A new submission opens a new stage: earlier votes are cleared.
const voteView = (v) => ({ round: v.round, userId: v.userId, name: nameOf(v.userId), decision: v.decision, reason: v.reason, at: v.at });
const approvalsOf = (b) => ({ id: b.id, status: b.status, approvalsRequired: b.approvalsRequired, round: b.round ?? 0 });
on('GET', '/api/batches/:id/approvals', (req, res, p) => {
  const b = batchOf(p.id);
  if (!b) return err(res, 404, 'NOT_FOUND');
  send(res, 200, { status: b.status, approvalsRequired: b.approvalsRequired, round: b.round ?? 0, submittedAt: b.submittedAt, submittedBy: b.submittedBy, votes: state.votes.filter((v) => v.batchId === p.id).map(voteView) });
});
on('POST', '/api/batches/:id/submit', (req, res, p) => {
  const b = batchOf(p.id);
  if (!b) return err(res, 404, 'NOT_FOUND');
  if (org().approvalsRequired === 0) return err(res, 409, 'APPROVALS_OFF');
  if (b.status !== 'READY' && b.status !== 'RETURNED') return err(res, 409, 'NOT_SUBMITTABLE', { status: b.status });
  Object.assign(b, { status: 'PENDING_APPROVAL', approvalsRequired: org().approvalsRequired, submittedAt: now(), submittedBy: state.userId, round: (b.round ?? 0) + 1 });
  send(res, 200, { ...approvalsOf(b), approvals: 0 });
});
const decide = (decision) => async (req, res, p) => {
  const b = batchOf(p.id);
  if (!b) return err(res, 404, 'NOT_FOUND');
  if (b.createdBy === state.userId) return err(res, 403, 'OWN_RUN');
  if (b.status !== 'PENDING_APPROVAL') return err(res, 409, 'NOT_PENDING', { status: b.status });
  const roundVotes = () => state.votes.filter((v) => v.batchId === b.id && v.round === b.round);
  if (roundVotes().some((v) => v.userId === state.userId)) return err(res, 409, 'ALREADY_VOTED');
  let reason = null;
  if (decision !== 'APPROVE') {
    reason = ((await json(req)).reason ?? '').trim();
    if (reason.length < 3 || reason.length > 500) return err(res, 400, 'INVALID_INPUT');
  }
  state.votes.push({ batchId: b.id, round: b.round, userId: state.userId, decision, reason, at: now() });
  if (decision === 'RETURN') b.status = 'RETURNED';
  else if (decision === 'REJECT') b.status = 'REJECTED';
  else if (roundVotes().filter((v) => v.decision === 'APPROVE').length >= b.approvalsRequired) b.status = 'APPROVED';
  send(res, 200, { ...approvalsOf(b), approvals: roundVotes().filter((v) => v.decision === 'APPROVE').length });
};
on('POST', '/api/batches/:id/approve', decide('APPROVE'));
on('POST', '/api/batches/:id/return', decide('RETURN'));
on('POST', '/api/batches/:id/reject', decide('REJECT'));

on('POST', '/api/batches/:id/issue', (req, res, p) => {
  const b = batchOf(p.id);
  if (!b) return err(res, 404, 'NOT_FOUND');
  const ok = b.approvalsRequired > 0 ? b.status === 'APPROVED' || (b.status === 'FAILED' && b.submittedAt) : b.status === 'READY' || b.status === 'FAILED';
  if (!ok) return err(res, 409, b.approvalsRequired > 0 || org().approvalsRequired > 0 ? 'APPROVAL_REQUIRED' : 'NOT_READY', { status: b.status });
  b.status = 'ISSUING';
  b.issueRequestedAt = now();
  send(res, 202, { id: b.id, status: 'ISSUING' });
});
const issuable = (r) => r.eligible || r.overrideReason;
on('GET', '/api/batches/:id/progress', (req, res, p) => {
  const b = batchOf(p.id);
  if (!b) return err(res, 404, 'NOT_FOUND');
  const rs = state.recipients.filter((r) => r.batchId === b.id);
  const todo = rs.filter(issuable);
  if (b.status === 'ISSUING') {
    // Issue three recipients per poll so the progress bar can be watched.
    const pending = todo.filter((r) => !state.certificates.some((c) => c.recipientId === r.id)).slice(0, 3);
    for (const r of pending) {
      const c = certFor(b, r);
      state.certificates.push(c);
      emitWebhook('certificate.issued', c);
    }
    if (todo.every((r) => state.certificates.some((c) => c.recipientId === r.id))) { b.status = 'ISSUED'; b.issuedAt = now(); }
  }
  const issued = state.certificates.filter((c) => c.batchId === b.id).length;
  send(res, 200, { status: b.status, total: rs.length, issued, withheld: 0, failed: 0, ineligible: rs.length - todo.length });
});
on('GET', '/api/batches/:id/deliveries', (req, res, p) => {
  const cs = state.certificates.filter((c) => c.batchId === p.id && c.email);
  send(res, 200, { pending: 0, sent: Math.max(0, cs.length - 1), failed: cs.length ? 1 : 0 });
});

// --- certificates ---
on('GET', '/api/certificates', (req, res, p, url) => {
  const q = url.searchParams;
  const term = (q.get('q') ?? '').toLowerCase();
  const mineIds = new Set(mine(state.batches).map((b) => b.id));
  const items = state.certificates.filter(
    (c) =>
      mineIds.has(c.batchId) &&
      (!q.get('batchId') || c.batchId === q.get('batchId')) &&
      (!q.get('eventId') || c.eventId === q.get('eventId')) &&
      (!q.get('role') || c.role.toLowerCase() === q.get('role').toLowerCase()) &&
      (!q.get('status') || c.status === q.get('status')) &&
      (!term || c.holderName.toLowerCase().includes(term) || (c.email ?? '').toLowerCase().includes(term)),
  );
  send(res, 200, page(items, url));
});
on('POST', '/api/certificates/:id/revoke', async (req, res, p) => {
  const c = state.certificates.find((x) => x.id === p.id);
  if (!c) return err(res, 404, 'NOT_FOUND');
  if (c.status !== 'VALID') return err(res, 409, 'NOT_VALID', { status: c.status });
  const { reason } = await json(req);
  if (typeof reason !== 'string' || reason.trim().length < 3) return err(res, 400, 'BAD_REQUEST');
  Object.assign(c, { status: 'REVOKED', revokedAt: now(), revokeReason: reason.trim() });
  emitWebhook('certificate.revoked', c);
  send(res, 200, c);
});
on('POST', '/api/certificates/:id/resend', (req, res, p) => {
  const c = state.certificates.find((x) => x.id === p.id);
  if (!c) return err(res, 404, 'NOT_FOUND');
  if (c.status !== 'VALID') return err(res, 409, 'NOT_VALID');
  if (!c.email) return err(res, 409, 'NO_EMAIL');
  send(res, 202, { deliveryId: randomUUID() });
});

// --- API keys and webhooks (P2) ---
const keyView = ({ orgId, ...k }) => (void orgId, k);
on('GET', '/api/api-keys', (req, res) => send(res, 200, mine(state.apiKeys).map(keyView)));
on('POST', '/api/api-keys', async (req, res) => {
  const { name } = await json(req);
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) return err(res, 400, 'INVALID_INPUT');
  const prefix = b64(6).replace(/[-_]/g, 'x').slice(0, 8);
  const k = { id: randomUUID(), orgId: activeOrgId(), name: name.trim(), prefix, createdBy: state.userId, createdAt: now(), lastUsedAt: null, revokedAt: null };
  state.apiKeys.unshift(k);
  send(res, 201, { id: k.id, name: k.name, prefix, createdAt: k.createdAt, key: ['cmk', prefix, b64(32)].join('_') });
});
on('DELETE', '/api/api-keys/:id', (req, res, p) => {
  const k = mine(state.apiKeys).find((x) => x.id === p.id);
  if (!k) return err(res, 404, 'NOT_FOUND');
  k.revokedAt ??= now();
  noContent(res);
});
const hookView = ({ orgId, ...h }) => (void orgId, h);
const hookOf = (id) => mine(state.webhooks).find((x) => x.id === id);
const EVENTS = ['certificate.issued', 'certificate.revoked'];
function urlProblem(url) {
  let u;
  try { u = new URL(url); } catch { return 'BAD_URL'; }
  if (u.protocol !== 'https:') return 'NOT_HTTPS';
  if (u.username || u.password) return 'CREDENTIALS_IN_URL';
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[?::1)/.test(u.hostname)) return 'BLOCKED_ADDRESS';
  return null;
}
function emitWebhook(type, c) {
  for (const h of state.webhooks.filter((x) => x.active && x.events.includes(type) && x.orgId === state.batches.find((b) => b.id === c.batchId)?.orgId))
    state.deliveries.unshift({ id: randomUUID(), endpointId: h.id, eventId: randomUUID(), type, status: 'DELIVERED', attempts: 1, lastStatusCode: 200, nextAttemptAt: null, createdAt: now(), deliveredAt: now(), publicId: c.publicId });
}
on('GET', '/api/webhooks', (req, res) => send(res, 200, mine(state.webhooks).map(hookView)));
on('POST', '/api/webhooks', async (req, res) => {
  const b = await json(req);
  const problem = urlProblem(b.url ?? '');
  if (problem) return err(res, 422, 'URL_NOT_ALLOWED', { reason: problem });
  if (mine(state.webhooks).length >= 10) return err(res, 409, 'TOO_MANY_ENDPOINTS', { max: 10 });
  if (!Array.isArray(b.events) || !b.events.length || b.events.some((e) => !EVENTS.includes(e))) return err(res, 400, 'INVALID_INPUT');
  const h = { id: randomUUID(), orgId: activeOrgId(), url: b.url, events: b.events, active: true, createdAt: now() };
  state.webhooks.unshift(h);
  send(res, 201, { ...hookView(h), secret: `whsec_${b64(32)}` });
});
on('PATCH', '/api/webhooks/:id', async (req, res, p) => {
  const h = hookOf(p.id);
  if (!h) return err(res, 404, 'NOT_FOUND');
  const b = await json(req);
  if ('active' in b) h.active = !!b.active;
  if ('events' in b) {
    if (!Array.isArray(b.events) || !b.events.length || b.events.some((e) => !EVENTS.includes(e))) return err(res, 400, 'INVALID_INPUT');
    h.events = b.events;
  }
  send(res, 200, hookView(h));
});
on('DELETE', '/api/webhooks/:id', (req, res, p) => {
  const h = hookOf(p.id);
  if (!h) return err(res, 404, 'NOT_FOUND');
  state.webhooks.splice(state.webhooks.indexOf(h), 1);
  noContent(res);
});
on('POST', '/api/webhooks/:id/test', (req, res, p) => {
  const h = hookOf(p.id);
  if (!h) return err(res, 404, 'NOT_FOUND');
  // P2: one signed call now, not stored and not retried. hr.example.com "answers" 204; other hosts 500.
  send(res, 200, h.url.includes('hr.example.com') ? { delivered: true, statusCode: 204, error: null } : { delivered: false, statusCode: 500, error: null });
});
on('GET', '/api/webhooks/:id/deliveries', (req, res, p, url) => {
  if (!hookOf(p.id)) return err(res, 404, 'NOT_FOUND');
  const items = state.deliveries.filter((d) => d.endpointId === p.id).toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  send(res, 200, page(items.map(({ endpointId, ...d }) => (void endpointId, d)), url));
});
on('POST', '/api/webhook-deliveries/:id/redeliver', (req, res, p) => {
  const d = state.deliveries.find((x) => x.id === p.id && hookOf(x.endpointId));
  if (!d) return err(res, 404, 'NOT_FOUND');
  if (d.status === 'PENDING') return err(res, 409, 'ALREADY_PENDING');
  Object.assign(d, { status: 'PENDING', nextAttemptAt: now() });
  setTimeout(() => Object.assign(d, { status: 'DELIVERED', attempts: d.attempts + 1, lastStatusCode: 200, deliveredAt: now(), nextAttemptAt: null }), 1500);
  send(res, 202, { id: d.id, status: 'PENDING' });
});

// --- public verify/holder (lane 9 shapes). Any certificate's publicId works; the holder token is not checked. ---
const publicFacts = (c) => {
  const o = state.orgs.find((x) => x.id === state.batches.find((b) => b.id === c.batchId)?.orgId);
  return { status: c.status, issuer: { name: o?.name ?? null, kind: o?.kind ?? null, website: o?.website ?? null }, eventName: c.eventName, role: c.role, holderName: c.holderName, issuedOn: c.issuedAt.slice(0, 10) };
};
on('GET', '/api/public/verify/:id', (req, res, p) => {
  const c = state.certificates.find((x) => x.publicId === p.id);
  return c ? send(res, 200, publicFacts(c)) : err(res, 404, 'NOT_FOUND');
});
on('GET', '/api/public/holder/:id', (req, res, p) => {
  const c = state.certificates.find((x) => x.publicId === p.id);
  if (!c || !/^[A-Za-z0-9_-]{43}$/.test(req.headers['x-holder-token'] ?? '')) return err(res, 404, 'NOT_FOUND');
  send(res, 200, { publicId: c.publicId, ...publicFacts(c), replacedByPublicId: null, verifyUrl: `http://localhost:5180/v/${c.publicId}`, linkExpiresAt: null });
});

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const path = url.pathname;
    if (failNext && path === failNext.path) {
      const { status } = failNext;
      failNext = null;
      return err(res, status, `HTTP_${status}`);
    }
    const isPrivate = path.startsWith('/api/') && !path.startsWith('/api/auth/') && !path.startsWith('/api/public/');
    if (isPrivate && (!state.signedIn || !user())) return err(res, 401, 'UNAUTHENTICATED');
    const noOrgOk = NO_ROLE_NEEDED.some((re) => re.test(path));
    if (isPrivate && !noOrgOk && !org()) return err(res, 403, 'NO_ORGANISATION');
    if (isPrivate && !noOrgOk && !allowed(req.method, path, myRole())) return err(res, 403, 'FORBIDDEN');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(path);
      if (m) return r.fn(req, res, m.groups ?? {}, url);
    }
    err(res, 404, 'NOT_FOUND');
  })
  .listen(PORT, '127.0.0.1', () => process.stdout.write(`mock api on http://127.0.0.1:${PORT}\n`));
