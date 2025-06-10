// P3: eligibility rules over HTTP against real Postgres (RLS on): versions, upload evaluation, overrides,
// drafts in RETURNED, presets. The worker side is in rules-worker.test.ts.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { batchesModule } from '../src/modules/batches/index.js';
import { urls } from './db-urls.js';

const HINDI = 'प्रिया शर्मा';
const TAMIL = 'கார்த்திகேயன் சுப்பிரமணியம்';
const NAME_120 = 'Ananya Venkataraman Subramaniam Iyer '.repeat(4).slice(0, 120);

let owner: pg.Client;
let pool: Pool;
let app: ReturnType<typeof createApp>;
let tenantA: string;
let tenantB: string;
let tvA: string;

const guard: AuthGuard = (req, res, next) => {
  const t = req.header('x-test-tenant');
  res.locals.auth = { userId: `user-${t ?? 'none'}`, email: 'staff@example.test', tenantId: t || null, memberRole: t ? 'owner' : null };
  next();
};
const as = (t: string) => ({
  get: (p: string) => request(app).get(p).set('x-test-tenant', t),
  put: (p: string, body: unknown) => request(app).put(p).set('x-test-tenant', t).send(body as object),
  post: (p: string, body: unknown) => request(app).post(p).set('x-test-tenant', t).send(body as object),
  patch: (p: string, body: unknown) => request(app).patch(p).set('x-test-tenant', t).send(body as object),
  del: (p: string) => request(app).delete(p).set('x-test-tenant', t),
});
const A = () => as(tenantA);

async function newEvent(tenantId: string, name = 'Course'): Promise<string> {
  return (await owner.query<{ id: string }>("INSERT INTO events (tenant_id, name, kind) VALUES ($1, $2, 'course') RETURNING id", [tenantId, name])).rows[0]!.id;
}
function paste(eventId: string, rows: string, tenantId = tenantA, tv = tvA) {
  let r = request(app).post('/api/batches').set('x-test-tenant', tenantId);
  for (const [k, v] of Object.entries({ eventId, templateVersionId: tv, role: 'Completion', name: 'Run', rows })) r = r.field(k, v);
  return r;
}
const RULES = [
  { column: 'attendance', op: 'gte', value: 75 },
  { column: 'status', op: 'neq', value: 'withdrawn' },
];
const SHEET =
  'name,email,attendance,status\n' +
  `${HINDI},priya@example.test,82,present\n` + // row 2: eligible
  `${TAMIL},,62,present\n` + // row 3: attendance below
  `${NAME_120},long@example.test,75,withdrawn\n` + // row 4: withdrawn (75 is inclusive)
  'Asha Rao,asha@example.test,,present\n' + // row 5: blank attendance
  'Ravi Kumar,ravi@example.test,75.00,present\n'; // row 6: eligible

const batchStatus = (id: string, status: string) => owner.query('UPDATE batches SET status = $1 WHERE id = $2', [status, id]);

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  pool = createPool(urls.app, 'cm-test-rules');
  const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Rules A'), ('Rules B') RETURNING id");
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
  const tpl = await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'T') RETURNING id", [tenantA]);
  tvA = (
    await owner.query<{ id: string }>(
      `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
       VALUES ($1, $2, 1, 'bg/x.jpg', 'sha', 842, 595, '{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
      [tenantA, tpl.rows[0]!.id],
    )
  ).rows[0]!.id;
  // Without P1's 0011 (P3's own test slot), emulate its status CHECK so the approval states exist.
  // With 0011 applied (the lead's full run), the real constraint already allows them and is left alone.
  const check = await owner.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'batches_status_check'");
  if (!check.rows[0]?.def.includes('RETURNED')) {
    await owner.query('ALTER TABLE batches DROP CONSTRAINT batches_status_check');
    await owner.query(
      "ALTER TABLE batches ADD CONSTRAINT batches_status_check CHECK (status IN ('READY', 'ISSUING', 'ISSUED', 'FAILED', 'PENDING_APPROVAL', 'APPROVED', 'RETURNED', 'REJECTED'))",
    );
  }
  app = createApp({ role: 'web', pool, modules: [batchesModule], services: {} as Services, authGuard: guard });
});

afterAll(async () => {
  await owner?.end();
  await pool?.end();
});

describe('rule versions', () => {
  it('an event with no rules answers version null and an empty list', async () => {
    const ev = await newEvent(tenantA);
    const res = await A().get(`/api/events/${ev}/rules`);
    expect([res.status, res.body]).toEqual([200, { eventId: ev, ruleSetId: null, version: null, rules: [], createdBy: null, createdAt: null }]);
    expect((await A().get(`/api/events/${ev}/rules/versions`)).body).toEqual({ items: [] });
  });

  it('each PUT makes a new version; GET answers the newest; versions list newest first; audited with ids and counts', async () => {
    const ev = await newEvent(tenantA);
    const v1 = await A().put(`/api/events/${ev}/rules`, { rules: RULES });
    expect([v1.status, v1.body.version, v1.body.rules, v1.body.createdBy]).toEqual([201, 1, RULES, `user-${tenantA}`]);
    const v2 = await A().put(`/api/events/${ev}/rules`, { rules: [{ column: ' attendance ', op: 'gte', value: 80 }] });
    expect([v2.status, v2.body.version, v2.body.rules]).toEqual([201, 2, [{ column: 'attendance', op: 'gte', value: 80 }]]);
    const cur = await A().get(`/api/events/${ev}/rules`);
    expect(cur.body).toMatchObject({ eventId: ev, ruleSetId: v2.body.ruleSetId, version: 2, rules: [{ column: 'attendance', op: 'gte', value: 80 }] });
    const list = await A().get(`/api/events/${ev}/rules/versions`);
    expect(list.body.items.map((x: { version: number; usedByBatches: number }) => [x.version, x.usedByBatches])).toEqual([
      [2, 0],
      [1, 0],
    ]);
    const a = await owner.query("SELECT subject_type, subject_id, detail FROM audit_log WHERE action = 'rules.updated' AND subject_id = $1 ORDER BY id", [ev]);
    expect(a.rows).toEqual([
      { subject_type: 'event', subject_id: ev, detail: { ruleSetId: v1.body.ruleSetId, version: 1, ruleCount: 2 } },
      { subject_type: 'event', subject_id: ev, detail: { ruleSetId: v2.body.ruleSetId, version: 2, ruleCount: 1 } },
    ]);
  });

  it('PUT [] clears the rules as a new version', async () => {
    const ev = await newEvent(tenantA);
    await A().put(`/api/events/${ev}/rules`, { rules: RULES });
    const res = await A().put(`/api/events/${ev}/rules`, { rules: [] });
    expect([res.status, res.body.version, res.body.rules]).toEqual([201, 2, []]);
  });

  it('20 PUTs at the same instant make versions 1-20, each once (the event row lock)', async () => {
    const ev = await newEvent(tenantA);
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => A().put(`/api/events/${ev}/rules`, { rules: [{ column: 'attendance', op: 'gte', value: i }] })));
    expect(all.map((r) => r.status)).toEqual(Array(20).fill(201));
    expect(all.map((r) => r.body.version).sort((x: number, y: number) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it.each([
    ['no rules key', {}],
    ['a bad operator', { rules: [{ column: 'a', op: 'between', value: 1 }] }],
    ['a percent', { rules: [{ column: 'a', op: 'gte', value: '75%' }] }],
    ['3 decimals', { rules: [{ column: 'a', op: 'gte', value: 74.999 }] }],
    ['an unknown key', { rules: [], note: 'x' }],
    ['21 rules', { rules: Array.from({ length: 21 }, () => ({ column: 'a', op: 'not_empty' })) }],
  ])('refuses %s with 400 and makes no version', async (_name, body) => {
    const ev = await newEvent(tenantA);
    const res = await A().put(`/api/events/${ev}/rules`, body);
    expect([res.status, res.body.error]).toEqual([400, 'INVALID_INPUT']);
    expect((await owner.query('SELECT count(*)::int AS n FROM rule_sets WHERE event_id = $1', [ev])).rows[0].n).toBe(0);
  });

  it("404 for another tenant's event (read, write, versions) and 400 for a malformed id; B sees none of A's rule sets", async () => {
    const ev = await newEvent(tenantA);
    await A().put(`/api/events/${ev}/rules`, { rules: RULES });
    const B = as(tenantB);
    expect((await B.get(`/api/events/${ev}/rules`)).status).toBe(404);
    expect((await B.put(`/api/events/${ev}/rules`, { rules: [] })).status).toBe(404);
    expect((await B.get(`/api/events/${ev}/rules/versions`)).status).toBe(404);
    expect((await A().get('/api/events/not-a-uuid/rules')).status).toBe(400);
    const seen = await withTenant(pool, tenantB, (tx) => tx.client.query('SELECT count(*)::int AS n FROM rule_sets'));
    expect(seen.rows[0].n).toBe(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM rule_sets WHERE event_id = $1', [ev])).rows[0].n).toBe(1);
  });

  it('a version never changes: the app role can neither update nor delete one, and the owner is stopped by the trigger', async () => {
    const ev = await newEvent(tenantA);
    const v = await A().put(`/api/events/${ev}/rules`, { rules: RULES });
    // Two separate layers, told apart by their messages (both use SQLSTATE 42501): the grant, then the trigger.
    for (const q of ["UPDATE rule_sets SET rules = '[]' WHERE id = $1", 'DELETE FROM rule_sets WHERE id = $1']) {
      await expect(withTenant(pool, tenantA, (tx) => tx.client.query(q, [v.body.ruleSetId]))).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/) });
      await expect(owner.query(q, [v.body.ruleSetId])).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/never change/) });
    }
    expect((await A().get(`/api/events/${ev}/rules`)).body.rules).toEqual(RULES);
  });

  it("a batch can only point at a rule set of its own event", async () => {
    const ev1 = await newEvent(tenantA);
    const ev2 = await newEvent(tenantA);
    const other = await A().put(`/api/events/${ev2}/rules`, { rules: [] });
    const b = await paste(ev1, 'name\nAsha\n');
    await expect(owner.query('UPDATE batches SET rule_set_id = $1 WHERE id = $2', [other.body.ruleSetId, b.body.id])).rejects.toMatchObject({ code: '23503' });
  });
});

describe('upload evaluates the current rules', () => {
  let ev: string;
  let v1: string;
  beforeAll(async () => {
    ev = await newEvent(tenantA, 'Evaluated');
    v1 = (await A().put(`/api/events/${ev}/rules`, { rules: RULES })).body.ruleSetId;
  });

  it('ineligible rows are saved and listed with readable reasons, not errors; the batch records the version', async () => {
    const res = await paste(ev, SHEET);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'READY', rowCount: 5, ruleSetId: v1, ruleVersion: 1, ineligible: 3, overridden: 0 });
    const list = await A().get(`/api/batches/${res.body.id}/recipients?eligible=false`);
    expect(list.body.items.map((r: { rowNumber: number; eligible: boolean; ineligibleReasons: string[] }) => [r.rowNumber, r.eligible, r.ineligibleReasons])).toEqual([
      [3, false, ['attendance 62 is below 75']],
      [4, false, ['status is "withdrawn", which is excluded']],
      [5, false, ['attendance is empty']],
    ]);
    const ok = await A().get(`/api/batches/${res.body.id}/recipients?eligible=true`);
    expect(ok.body.items.map((r: { rowNumber: number; ineligibleReasons: null }) => [r.rowNumber, r.ineligibleReasons])).toEqual([
      [2, null],
      [6, null],
    ]);
    const detail = await A().get(`/api/batches/${res.body.id}`);
    expect(detail.body).toMatchObject({ ruleSetId: v1, ruleVersion: 1, recipientCount: 5, ineligible: 3, overridden: 0 });
    const audit = await owner.query("SELECT detail FROM audit_log WHERE action = 'batch.created' AND subject_id = $1", [res.body.id]);
    expect(audit.rows[0].detail).toMatchObject({ ruleSetId: v1, ineligible: 3, rowCount: 5 });
    expect((await A().get(`/api/events/${ev}/rules/versions`)).body.items[0].usedByBatches).toBeGreaterThan(0);
  });

  it('a rule column missing from the sheet is 422 MISSING_RULE_COLUMN, and nothing is saved', async () => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM batches WHERE event_id = $1', [ev])).rows[0].n;
    const res = await paste(ev, 'name,Attendance\nAsha,80\n');
    expect(res.status).toBe(422);
    expect(res.body.detail.errors).toEqual([
      {
        row: 1,
        column: 'attendance',
        code: 'MISSING_RULE_COLUMN',
        message: 'the eligibility rules (version 1) check the column "attendance", which the sheet does not have; the sheet has "Attendance", but names must match exactly',
      },
      { row: 1, column: 'status', code: 'MISSING_RULE_COLUMN', message: 'the eligibility rules (version 1) check the column "status", which the sheet does not have' },
    ]);
    expect((await owner.query('SELECT count(*)::int AS n FROM batches WHERE event_id = $1', [ev])).rows[0].n).toBe(before);
  });

  it('a cell that is not a strict number is a row error (422), never eligible or ineligible by rounding', async () => {
    const res = await paste(ev, 'name,attendance,status\nAsha,75%,present\nRavi,74.999,present\nMeena,80,present\n');
    expect(res.status).toBe(422);
    expect(res.body.detail.errors.map((e: { row: number; column: string; code: string }) => [e.row, e.column, e.code])).toEqual([
      [2, 'attendance', 'NOT_A_NUMBER'],
      [3, 'attendance', 'NOT_A_NUMBER'],
    ]);
  });

  it('a newer version applies to new uploads; an earlier batch keeps the version it was checked against', async () => {
    const ev2 = await newEvent(tenantA);
    await A().put(`/api/events/${ev2}/rules`, { rules: [{ column: 'attendance', op: 'gte', value: 75 }] });
    const first = await paste(ev2, 'name,attendance\nAsha,70\n');
    await A().put(`/api/events/${ev2}/rules`, { rules: [{ column: 'attendance', op: 'gte', value: 60 }] });
    const second = await paste(ev2, 'name,attendance\nAsha,70\n');
    expect([first.body.ruleVersion, first.body.ineligible, second.body.ruleVersion, second.body.ineligible]).toEqual([1, 1, 2, 0]);
    expect((await A().get(`/api/batches/${first.body.id}`)).body).toMatchObject({ ruleVersion: 1, ineligible: 1 });
  });

  it('rules may check the name, e-mail or id columns by their header', async () => {
    const ev3 = await newEvent(tenantA);
    await A().put(`/api/events/${ev3}/rules`, { rules: [{ column: 'email', op: 'not_empty' }, { column: 'Roll No.', op: 'not_empty' }] });
    const res = await paste(ev3, 'name,email,Roll No.\nAsha,asha@example.test,R1\nRavi,,R2\nMeena,meena@example.test,\n');
    expect(res.status).toBe(201);
    const list = await A().get(`/api/batches/${res.body.id}/recipients?eligible=false`);
    expect(list.body.items.map((r: { rowNumber: number; ineligibleReasons: string[] }) => [r.rowNumber, r.ineligibleReasons])).toEqual([
      [3, ['email is empty']],
      [4, ['Roll No. is empty']],
    ]);
  });

  it('an event with no rules: everyone eligible, no version recorded; an emptied rule set is recorded', async () => {
    const plain = await newEvent(tenantA);
    const a = await paste(plain, 'name\nAsha\n');
    expect(a.body).toMatchObject({ ruleSetId: null, ruleVersion: null, ineligible: 0 });
    const cleared = (await A().put(`/api/events/${plain}/rules`, { rules: [] })).body.ruleSetId;
    const b = await paste(plain, 'name\nAsha\n');
    expect(b.body).toMatchObject({ ruleSetId: cleared, ruleVersion: 1, ineligible: 0 });
  });

  it('a recipients filter other than true/false is 400', async () => {
    const b = await paste(ev, SHEET);
    expect((await A().get(`/api/batches/${b.body.id}/recipients?eligible=no`)).status).toBe(400);
  });
});

describe('override (before issue)', () => {
  let ev: string;
  beforeAll(async () => {
    ev = await newEvent(tenantA, 'Overrides');
    await A().put(`/api/events/${ev}/rules`, { rules: RULES });
  });
  const ineligibleOf = async (batchId: string) =>
    (await A().get(`/api/batches/${batchId}/recipients?eligible=false`)).body.items as Array<{ id: string; rowNumber: number }>;
  const eligibleOf = async (batchId: string) => (await A().get(`/api/batches/${batchId}/recipients?eligible=true`)).body.items as Array<{ id: string }>;

  it('records the reason, who and when; audits recipient.override with ids only; counts move from ineligible to overridden', async () => {
    const b = (await paste(ev, SHEET)).body;
    const [target] = await ineligibleOf(b.id);
    const res = await A().post(`/api/batches/${b.id}/recipients/${target!.id}/override`, { reason: '  Medical leave, approved by the head of department  ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: target!.id,
      eligible: false,
      ineligibleReasons: ['attendance 62 is below 75'],
      overrideReason: 'Medical leave, approved by the head of department',
      overriddenBy: `user-${tenantA}`,
    });
    expect(Date.now() - Date.parse(res.body.overriddenAt)).toBeLessThan(60_000);
    const audit = await owner.query("SELECT actor, subject_type, subject_id, detail FROM audit_log WHERE action = 'recipient.override' AND subject_id = $1", [target!.id]);
    expect(audit.rows).toEqual([{ actor: `user-${tenantA}`, subject_type: 'recipient', subject_id: target!.id, detail: { batchId: b.id } }]);
    expect((await A().get(`/api/batches/${b.id}`)).body).toMatchObject({ ineligible: 2, overridden: 1 });
  });

  it('409 NOT_INELIGIBLE for an eligible recipient, 409 ALREADY_OVERRIDDEN the second time', async () => {
    const b = (await paste(ev, SHEET)).body;
    const [eligible] = await eligibleOf(b.id);
    expect((await A().post(`/api/batches/${b.id}/recipients/${eligible!.id}/override`, { reason: 'because' })).body).toEqual({ error: 'NOT_INELIGIBLE' });
    const [target] = await ineligibleOf(b.id);
    expect((await A().post(`/api/batches/${b.id}/recipients/${target!.id}/override`, { reason: 'first' })).status).toBe(200);
    const again = await A().post(`/api/batches/${b.id}/recipients/${target!.id}/override`, { reason: 'second' });
    expect([again.status, again.body]).toEqual([409, { error: 'ALREADY_OVERRIDDEN' }]);
    expect((await owner.query('SELECT override_reason FROM recipients WHERE id = $1', [target!.id])).rows[0].override_reason).toBe('first');
  });

  it.each([
    ['no reason', {}],
    ['2 characters', { reason: 'ok' }],
    ['only spaces', { reason: '     ' }],
    ['501 characters', { reason: 'x'.repeat(501) }],
    ['a line break', { reason: 'line one\nline two' }],
    ['a bidi override', { reason: 'abc\u202Edef' }],
    ['an unknown key', { reason: 'fine reason', by: 'x' }],
  ])('refuses %s with 400', async (_name, body) => {
    const b = (await paste(ev, SHEET)).body;
    const [target] = await ineligibleOf(b.id);
    const res = await A().post(`/api/batches/${b.id}/recipients/${target!.id}/override`, body);
    expect([res.status, res.body.error]).toEqual([400, 'INVALID_INPUT']);
    expect((await owner.query('SELECT override_reason FROM recipients WHERE id = $1', [target!.id])).rows[0].override_reason).toBeNull();
  });

  it('accepts exactly 3 and exactly 500 characters', async () => {
    const b = (await paste(ev, SHEET)).body;
    const [x, y] = await ineligibleOf(b.id);
    expect((await A().post(`/api/batches/${b.id}/recipients/${x!.id}/override`, { reason: 'abc' })).status).toBe(200);
    expect((await A().post(`/api/batches/${b.id}/recipients/${y!.id}/override`, { reason: 'y'.repeat(500) })).status).toBe(200);
  });

  it("404 for a recipient of another batch, another tenant's batch, unknown ids; 400 for malformed ids", async () => {
    const b1 = (await paste(ev, SHEET)).body;
    const b2 = (await paste(ev, SHEET)).body;
    const [inB2] = await ineligibleOf(b2.id);
    expect((await A().post(`/api/batches/${b1.id}/recipients/${inB2!.id}/override`, { reason: 'wrong batch' })).status).toBe(404);
    expect((await as(tenantB).post(`/api/batches/${b2.id}/recipients/${inB2!.id}/override`, { reason: 'other tenant' })).status).toBe(404);
    expect((await A().post(`/api/batches/${b1.id}/recipients/00000000-0000-4000-8000-000000000000/override`, { reason: 'unknown' })).status).toBe(404);
    expect((await A().post(`/api/batches/${b1.id}/recipients/nope/override`, { reason: 'malformed' })).status).toBe(400);
    expect((await owner.query('SELECT override_reason FROM recipients WHERE id = $1', [inB2!.id])).rows[0].override_reason).toBeNull();
  });

  it.each(['ISSUING', 'ISSUED', 'FAILED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'])('409 NOT_EDITABLE once the run is %s (overrides come before issue and approval)', async (status) => {
    const b = (await paste(ev, SHEET)).body;
    const [target] = await ineligibleOf(b.id);
    await batchStatus(b.id, status);
    const res = await A().post(`/api/batches/${b.id}/recipients/${target!.id}/override`, { reason: 'too late' });
    expect([res.status, res.body]).toEqual([409, { error: 'NOT_EDITABLE', detail: { status } }]);
    expect((await owner.query('SELECT override_reason FROM recipients WHERE id = $1', [target!.id])).rows[0].override_reason).toBeNull();
  });

  it('allowed while RETURNED (P1: a returned run is edited and resubmitted)', async () => {
    const b = (await paste(ev, SHEET)).body;
    const [target] = await ineligibleOf(b.id);
    await batchStatus(b.id, 'RETURNED');
    expect((await A().post(`/api/batches/${b.id}/recipients/${target!.id}/override`, { reason: 'fixed after return' })).status).toBe(200);
  });

  it('the database refuses an override on an eligible row, or half an override', async () => {
    const b = (await paste(ev, SHEET)).body;
    const [eligible] = await eligibleOf(b.id);
    const [target] = await ineligibleOf(b.id);
    await expect(owner.query("UPDATE recipients SET override_reason = 'x x x', overridden_by = 'u', overridden_at = now() WHERE id = $1", [eligible!.id])).rejects.toMatchObject({
      code: '23514',
    });
    await expect(owner.query("UPDATE recipients SET override_reason = 'x x x' WHERE id = $1", [target!.id])).rejects.toMatchObject({ code: '23514' });
  });
});

describe('drafts: PATCH and DELETE also while RETURNED', () => {
  it('edits and deletes a RETURNED run', async () => {
    const ev = await newEvent(tenantA);
    const b = (await paste(ev, 'name\nAsha\n')).body;
    await batchStatus(b.id, 'RETURNED');
    const p = await A().patch(`/api/batches/${b.id}`, { name: 'Fixed after return' });
    expect([p.status, p.body.name, p.body.status]).toEqual([200, 'Fixed after return', 'RETURNED']);
    expect((await A().del(`/api/batches/${b.id}`)).status).toBe(204);
    expect((await owner.query('SELECT count(*)::int AS n FROM batches WHERE id = $1', [b.id])).rows[0].n).toBe(0);
  });

  it('a RETURNED run that somehow has a certificate names its own status in the 409', async () => {
    const ev = await newEvent(tenantA);
    const b = (await paste(ev, 'name\nAsha\n')).body;
    await batchStatus(b.id, 'RETURNED');
    await owner.query('BEGIN');
    try {
      // Only the count matters: a fake certificate row for the delete check (a draft is never issued in real use).
      const r = await owner.query<{ id: string }>('SELECT id, identity_key FROM recipients WHERE batch_id = $1', [b.id]);
      const sl = await owner.query<{ id: string }>("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16), 'hex')) RETURNING id", [tenantA]);
      await owner.query(
        `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status_list_id, status_index, credential_jwt, kid)
         VALUES ($1, $2, $3, $4, 'Completion', 'n:asha', 'AAAAAAAAAAAAAAAAAAAAAA', $5, 0, 'x', 'kid-test-0001')`,
        [tenantA, b.id, r.rows[0]!.id, ev, sl.rows[0]!.id],
      );
      await owner.query('COMMIT');
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
    const res = await A().del(`/api/batches/${b.id}`);
    expect([res.status, res.body]).toEqual([409, { error: 'NOT_DELETABLE', detail: { status: 'RETURNED', certificates: 1 } }]);
  });

  it.each(['PENDING_APPROVAL', 'APPROVED', 'REJECTED'])('refuses to edit or delete a %s run', async (status) => {
    const ev = await newEvent(tenantA);
    const b = (await paste(ev, 'name\nAsha\n')).body;
    await batchStatus(b.id, status);
    expect([(await A().patch(`/api/batches/${b.id}`, { name: 'x' })).status, (await A().del(`/api/batches/${b.id}`)).status]).toEqual([409, 409]);
  });
});

describe('presets', () => {
  it('GET /api/presets answers the five static presets in the contract shape', async () => {
    const res = await A().get('/api/presets');
    expect(res.status).toBe(200);
    expect(res.body.items.map((p: { id: string }) => p.id)).toEqual(['college', 'hackathon', 'webinar', 'corporate', 'membership']);
    for (const p of res.body.items) expect(Object.keys(p).sort()).toEqual(['eventKind', 'id', 'label', 'requiredColumns', 'roles', 'suggestedApprovals', 'suggestedRules']);
    expect(res.body.items[0]).toEqual({
      id: 'college',
      label: 'College course',
      eventKind: 'course',
      roles: ['Completion', 'Merit'],
      requiredColumns: ['name', 'id'],
      suggestedRules: [{ column: 'attendance', op: 'gte', value: 75 }],
      suggestedApprovals: 1,
    });
  });

  it("a preset's suggested rules can be PUT as they are", async () => {
    const ev = await newEvent(tenantA);
    const college = (await A().get('/api/presets')).body.items[0];
    expect((await A().put(`/api/events/${ev}/rules`, { rules: college.suggestedRules })).status).toBe(201);
  });

  it('403 without an organisation', async () => {
    expect((await request(app).get('/api/presets')).status).toBe(403);
  });
});
