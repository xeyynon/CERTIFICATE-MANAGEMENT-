// W1 (was lane 6): batch import over HTTP, against real Postgres (RLS on). Events: batches-events.test.ts.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, Services, TemplateLayout } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { batchesModule } from '../src/modules/batches/index.js';
import { urls } from './db-urls.js';
import { buildXlsx } from './fixtures/batches/xlsx.js';

let owner: pg.Client;
let pool: Pool;
let app: ReturnType<typeof createApp>;
let tenantA: string;
let tenantB: string;
let eventA: string;
let eventB: string;
let tvA: string; // layout prints fields.course
let tvB: string;

const HINDI = 'प्रिया शर्मा';
const TAMIL = 'கார்த்திகேயன் சுப்பிரமணியம்';

// Fake auth guard: the test says who is signed in. Lane 1 provides the real one.
const guard: AuthGuard = (req, res, next) => {
  const tenantId = req.header('x-test-tenant');
  res.locals.auth = { userId: `user-${tenantId ?? 'none'}`, email: 'staff@example.test', tenantId: tenantId || null };
  next();
};

const layout: TemplateLayout = {
  version: 1,
  showVerifyDomain: true,
  fields: [
    { key: 'recipient.full_name', kind: 'text', x: 10, y: 10, width: 300, align: 'center', fontSize: 24, color: '#000000', font: 'serif' },
    { key: 'fields.course', kind: 'text', x: 10, y: 60, width: 300, align: 'center', fontSize: 14, color: '#000000', font: 'sans' },
    { key: 'qr', kind: 'qr', x: 10, y: 100, size: 80 },
  ],
};

async function templateVersion(tenantId: string): Promise<string> {
  const t = await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'Merit') RETURNING id", [tenantId]);
  const v = await owner.query<{ id: string }>(
    `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
     VALUES ($1, $2, 1, 'bg/x.jpg', 'sha', 842, 595, $3) RETURNING id`,
    [tenantId, t.rows[0]!.id, JSON.stringify(layout)],
  );
  return v.rows[0]!.id;
}

const count = async (table: string, tenantId: string) =>
  (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenantId])).rows[0]!.n;

function post(tenantId: string, fields: Record<string, string>) {
  let r = request(app).post('/api/batches').set('x-test-tenant', tenantId);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  return r;
}
const upload = (tenantId: string, file: Buffer, fileName: string, fields: Record<string, string>) => post(tenantId, fields).attach('file', file, fileName);
/** The usual fields for tenant A: its event, its template version, role Participant. */
const runA = (extra: Record<string, string> = {}) => ({ eventId: eventA, templateVersionId: tvA, role: 'Participant', name: 'Run', ...extra });
const goodCsv = (n = 3) =>
  Buffer.from(
    'id,name,email,course\n' +
      [`A1,${HINDI},priya@example.test,Maths`, '', `A2,${TAMIL},,Physics`, ...Array.from({ length: n - 2 }, (_, i) => `B${i},Person ${i},,Art`)].join('\n') +
      '\n',
  );

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  pool = createPool(urls.app, 'cm-test-batches');
  const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Tenant A'), ('Tenant B') RETURNING id");
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
  const e = await owner.query<{ id: string }>(
    "INSERT INTO events (tenant_id, name, kind) VALUES ($1, 'Seed A', 'hackathon'), ($2, 'Seed B', 'webinar') RETURNING id",
    [tenantA, tenantB],
  );
  [eventA, eventB] = e.rows.map((r) => r.id) as [string, string];
  tvA = await templateVersion(tenantA);
  tvB = await templateVersion(tenantB);
  app = createApp({ role: 'web', pool, modules: [batchesModule], services: {} as Services, authGuard: guard });
});

afterAll(async () => {
  await owner?.end();
  await pool?.end();
});

describe('programmes are gone', () => {
  it('answers 404 for /api/programmes (replaced by /api/events)', async () => {
    expect((await request(app).get('/api/programmes').set('x-test-tenant', tenantA)).status).toBe(404);
    expect((await request(app).post('/api/programmes').set('x-test-tenant', tenantA).send({ name: 'x' })).status).toBe(404);
  });

  it('answers 403 NO_ORGANISATION to a user without a tenant', async () => {
    const res = await request(app).get('/api/batches');
    expect([res.status, res.body.error]).toEqual([403, 'NO_ORGANISATION']);
  });
});

describe('batch import', () => {
  it('a good CSV saves the batch and every recipient, READY, with sheet row numbers and audit batch.created', async () => {
    const res = await upload(tenantA, goodCsv(3), 'list.csv', runA({ name: 'Convocation 2026', role: '  Winner  ' }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'Convocation 2026', status: 'READY', rowCount: 3, eventId: eventA, role: 'Winner', templateVersionId: tvA,
      source: 'upload', emailSubject: null, emailBody: null,
    });
    const r = await owner.query('SELECT row_number, external_id, full_name, email, identity_key, fields FROM recipients WHERE batch_id = $1 ORDER BY row_number', [res.body.id]);
    expect(r.rows).toEqual([
      { row_number: 2, external_id: 'A1', full_name: HINDI, email: 'priya@example.test', identity_key: 'e:priya@example.test', fields: { course: 'Maths' } },
      { row_number: 4, external_id: 'A2', full_name: TAMIL, email: null, identity_key: 'i:A2', fields: { course: 'Physics' } },
      { row_number: 5, external_id: 'B0', full_name: 'Person 0', email: null, identity_key: 'i:B0', fields: { course: 'Art' } },
    ]);
    const a = await owner.query('SELECT actor, detail FROM audit_log WHERE action = $1 AND subject_id = $2', ['batch.created', res.body.id]);
    // Ids and counts only: no names, e-mails, role or e-mail text in the audit log.
    expect(a.rows).toEqual([{ actor: `user-${tenantA}`, detail: { eventId: eventA, templateVersionId: tvA, source: 'upload', rowCount: 3, ruleSetId: null, ineligible: 0 } }]);
  });

  it('a good XLSX imports the same way', async () => {
    const file = buildXlsx([['ID', 'Name', 'course'], [1001, HINDI, 'Maths'], [1002, TAMIL, 'Physics']], { deflate: true });
    const res = await upload(tenantA, file, 'list.xlsx', runA({ name: 'From Excel' }));
    expect(res.status).toBe(201);
    const r = await owner.query('SELECT external_id, full_name FROM recipients WHERE batch_id = $1 ORDER BY row_number', [res.body.id]);
    expect(r.rows).toEqual([
      { external_id: '1001', full_name: HINDI },
      { external_id: '1002', full_name: TAMIL },
    ]);
  });

  it('all or nothing: one bad row among 1,500 answers 422 INVALID_ROWS with every error and saves nothing', async () => {
    const before = { b: await count('batches', tenantA), r: await count('recipients', tenantA), a: await count('audit_log', tenantA) };
    const rows = Array.from({ length: 1_500 }, (_, i) => `R${i},Person ${i},,Art`);
    rows[1_499] = 'R0,Duplicate Person,,Art'; // row 1,501 repeats row 2's id
    rows[700] = `R700,${'x'.repeat(121)},not-an-email,Art`;
    const res = await upload(tenantA, Buffer.from(`id,name,email,course\n${rows.join('\n')}\n`), 'big.csv', runA({ name: 'Bad' }));
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('INVALID_ROWS');
    expect(res.body.detail.errors.map((e: { row: number; column: string; code: string }) => [e.row, e.column, e.code])).toEqual([
      [702, 'name', 'TOO_LONG'],
      [702, 'email', 'INVALID_EMAIL'],
      [1501, 'id', 'DUPLICATE_ID'],
    ]);
    expect(res.body.detail.errors[0]).toEqual({ row: 702, column: 'name', code: 'TOO_LONG', message: expect.any(String) });
    expect({ b: await count('batches', tenantA), r: await count('recipients', tenantA), a: await count('audit_log', tenantA) }).toEqual(before);
  });

  it('all or nothing in the database: a failure while saving the second chunk of recipients leaves no batch, recipient or audit row', async () => {
    await owner.query(`CREATE FUNCTION lane6_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.external_id = 'BOOM' THEN RAISE EXCEPTION 'test failure'; END IF; RETURN NEW; END $$`);
    await owner.query('CREATE TRIGGER lane6_fail BEFORE INSERT ON recipients FOR EACH ROW EXECUTE FUNCTION lane6_fail()');
    try {
      const before = { b: await count('batches', tenantA), r: await count('recipients', tenantA), a: await count('audit_log', tenantA) };
      const rows = Array.from({ length: 1_500 }, (_, i) => (i === 1_200 ? 'BOOM,Person B,,Art' : `R${i},Person ${i},,Art`));
      const res = await upload(tenantA, Buffer.from(`id,name,email,course\n${rows.join('\n')}\n`), 'l.csv', runA({ name: 'Half' }));
      expect([res.status, res.body]).toEqual([500, { error: 'INTERNAL' }]);
      expect({ b: await count('batches', tenantA), r: await count('recipients', tenantA), a: await count('audit_log', tenantA) }).toEqual(before);
    } finally {
      await owner.query('DROP TRIGGER lane6_fail ON recipients');
      await owner.query('DROP FUNCTION lane6_fail()');
    }
  });

  it('XLSX error rows answer 422 with sheet row numbers', async () => {
    const file = buildXlsx([['id', 'name', 'course'], ['A1', 'Asha Rao', 'Maths'], [], ['A1', 'Ravi Kumar', 'Maths']]);
    const res = await upload(tenantA, file, 'list.xlsx', runA({ name: 'Bad xlsx' }));
    expect(res.status).toBe(422);
    expect(res.body.detail.errors).toEqual([{ row: 4, column: 'id', code: 'DUPLICATE_ID', message: 'the same id as row 2' }]);
  });

  it('a sheet without a column the template prints answers 422 MISSING_LAYOUT_COLUMN, with row errors too', async () => {
    const res = await upload(tenantA, Buffer.from('id,name\nA1,Asha Rao\nA1,Ravi\n'), 'list.csv', runA({ name: 'No course' }));
    expect(res.status).toBe(422);
    expect(res.body.detail.errors.map((e: { code: string; column: string }) => [e.code, e.column])).toEqual([
      ['MISSING_LAYOUT_COLUMN', 'course'],
      ['DUPLICATE_ID', 'id'],
    ]);
  });

  it('a non-UTF-8 file answers 422 NOT_UTF8', async () => {
    const res = await upload(tenantA, Buffer.from([...Buffer.from('id,name,course\nA1,Jos'), 0xe9, 0x2c, 0x41, 0x0a]), 'l.csv', runA({ name: 'Latin-1' }));
    expect(res.status).toBe(422);
    expect(res.body.detail.errors[0].code).toBe('NOT_UTF8');
  });

  it('refuses a file over 5 MB with 413 FILE_TOO_LARGE', async () => {
    const res = await upload(tenantA, Buffer.alloc(5 * 1024 * 1024 + 1, 0x41), 'big.csv', runA({ name: 'Huge' }));
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('FILE_TOO_LARGE');
  });

  it('refuses a missing file, a bad event id, a missing name and a second file', async () => {
    const noFile = await post(tenantA, runA());
    expect([noFile.status, noFile.body.error]).toEqual([400, 'FILE_REQUIRED']);
    const blankRows = await post(tenantA, runA({ rows: '  ' })); // a blank paste box is no recipients at all
    expect([blankRows.status, blankRows.body.error]).toEqual([400, 'FILE_REQUIRED']);
    const badId = await upload(tenantA, goodCsv(), 'l.csv', runA({ eventId: 'nope' }));
    expect([badId.status, badId.body.error]).toEqual([400, 'INVALID_INPUT']);
    const { name: _, ...noName } = runA();
    const missing = await upload(tenantA, goodCsv(), 'l.csv', noName);
    expect([missing.status, missing.body.error]).toEqual([400, 'INVALID_INPUT']);
    const two = await upload(tenantA, goodCsv(), 'l.csv', runA()).attach('file', goodCsv(), 'l2.csv');
    expect([two.status, two.body.error]).toEqual([400, 'INVALID_UPLOAD']);
  });

  it.each([
    ['a missing role', { role: undefined }],
    ['a blank role', { role: '   ' }],
    ['an 81-character role', { role: 'R'.repeat(81) }],
    ['a role with a line break', { role: 'Winner\nRunner-up' }],
    ['a 201-character subject', { emailSubject: 's'.repeat(201) }],
    ['a subject with a line break (header injection)', { emailSubject: 'Hello\r\nBcc: x@example.test' }],
    ['a 5,001-character body', { emailBody: 'b'.repeat(5001) }],
    ['a body with a control character', { emailBody: 'Hello\u0007' }],
    ['an unknown field', { programmeId: crypto.randomUUID() }],
  ])('refuses %s with 400 INVALID_INPUT and saves nothing', async (_l, extra) => {
    const before = await count('batches', tenantA);
    const fields = Object.fromEntries(Object.entries(runA(extra as Record<string, string>)).filter(([, v]) => v !== undefined)) as Record<string, string>;
    const res = await upload(tenantA, goodCsv(), 'l.csv', fields);
    expect([res.status, res.body.error]).toEqual([400, 'INVALID_INPUT']);
    expect(await count('batches', tenantA)).toBe(before);
  });

  it('keeps the e-mail text: subject trimmed, body with its line breaks, both placeholders allowed; blank fields mean the default text', async () => {
    const body = 'Dear {{ recipient.name }},\r\n\r\nThank you for joining {{event.name}} as {{role}}.\nYour certificate: {{holder_link}}\nCheck it: {{verify_link}}\n— {{issuer.name}}';
    const res = await upload(tenantA, goodCsv(), 'l.csv', runA({ emailSubject: '  Your {{role}} certificate from {{issuer.name}}  ', emailBody: body }));
    expect(res.status).toBe(201);
    expect(res.body.emailSubject).toBe('Your {{role}} certificate from {{issuer.name}}');
    expect(res.body.emailBody).toBe(body.replaceAll('\r\n', '\n'));
    const blank = await upload(tenantA, goodCsv(), 'l.csv', runA({ emailSubject: '', emailBody: '  ' }));
    expect(blank.status).toBe(201);
    expect([blank.body.emailSubject, blank.body.emailBody]).toEqual([null, null]);
  });

  it('refuses an unknown {{placeholder}} in the subject or body with 422 UNKNOWN_PLACEHOLDER, naming each once (spaces inside are fine), and saves nothing', async () => {
    const before = await count('batches', tenantA);
    const res = await upload(tenantA, goodCsv(), 'l.csv', runA({ emailSubject: 'Hi {{name}}', emailBody: 'Dear {{ recipient.name }}, {{ name }} {{role}} {{programme.title}}' }));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      error: 'UNKNOWN_PLACEHOLDER',
      detail: { placeholders: ['name', 'programme.title'], allowed: ['recipient.name', 'event.name', 'role', 'issuer.name', 'holder_link', 'verify_link'] },
    });
    expect(await count('batches', tenantA)).toBe(before);
  });

  it('refuses {{holder_link}} in the subject (a bearer link) with 422 PLACEHOLDER_NOT_ALLOWED; the body may use it', async () => {
    const before = await count('batches', tenantA);
    for (const emailSubject of ['Your link: {{holder_link}}', 'Your link: {{ holder_link }}']) {
      const res = await upload(tenantA, goodCsv(), 'l.csv', runA({ emailSubject, emailBody: 'Open {{holder_link}}' }));
      expect([res.status, res.body]).toEqual([422, { error: 'PLACEHOLDER_NOT_ALLOWED', detail: { field: 'emailSubject', placeholders: ['holder_link'] } }]);
    }
    expect(await count('batches', tenantA)).toBe(before);
    const ok = await upload(tenantA, goodCsv(), 'l.csv', runA({ emailSubject: 'Your {{verify_link}}', emailBody: 'Open {{ holder_link }}' }));
    expect(ok.status).toBe(201);
  });
});

describe('pasted rows', () => {
  it("a paste saves like a file, with source 'paste', optional ids and e-mail-first identities", async () => {
    const rows = `Full Name,E-mail,course\n${HINDI},Priya@Example.test,Maths\n\n${TAMIL},,Physics\n`;
    const res = await post(tenantA, runA({ rows, name: 'Pasted' }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ source: 'paste', rowCount: 2, status: 'READY' });
    const r = await owner.query('SELECT row_number, external_id, full_name, email, identity_key FROM recipients WHERE batch_id = $1 ORDER BY row_number', [res.body.id]);
    expect(r.rows).toEqual([
      { row_number: 2, external_id: null, full_name: HINDI, email: 'Priya@Example.test', identity_key: 'e:priya@example.test' },
      { row_number: 4, external_id: null, full_name: TAMIL, email: null, identity_key: `n:${TAMIL.normalize('NFC')}` },
    ]);
    const a = await owner.query("SELECT detail->>'source' AS source FROM audit_log WHERE action = 'batch.created' AND subject_id = $1", [res.body.id]);
    expect(a.rows).toEqual([{ source: 'paste' }]);
  });

  it('a paste with errors answers 422 INVALID_ROWS with every error, duplicates included, and saves nothing', async () => {
    const before = { b: await count('batches', tenantA), r: await count('recipients', tenantA) };
    const res = await post(tenantA, runA({ rows: 'name,email,course\nAsha Rao,asha@example.test,Maths\nRavi,not-an-email,Art\nA. Rao,ASHA@example.test,Art\n' }));
    expect(res.status).toBe(422);
    expect(res.body.detail.errors).toEqual([
      { row: 3, column: 'email', code: 'INVALID_EMAIL', message: expect.any(String) },
      { row: 4, column: 'email', code: 'DUPLICATE_EMAIL', message: 'the same e-mail address as row 2' },
    ]);
    expect({ b: await count('batches', tenantA), r: await count('recipients', tenantA) }).toEqual(before);
  });

  it('refuses a file and a paste together with 400 ONE_SOURCE_ONLY', async () => {
    const res = await upload(tenantA, goodCsv(), 'l.csv', runA({ rows: 'name\nAsha Rao\n' }));
    expect([res.status, res.body.error]).toEqual([400, 'ONE_SOURCE_ONLY']);
  });

  it('refuses pasted text over 5 MB with 413 FIELD_TOO_LARGE', async () => {
    const res = await post(tenantA, runA({ rows: 'name\n' + 'x'.repeat(5 * 1024 * 1024) }));
    expect([res.status, res.body.error]).toEqual([413, 'FIELD_TOO_LARGE']);
  });

  it('accepts a pasted sheet of 1 MB (the old 1,000-byte field cap is gone)', async () => {
    const lines = Array.from({ length: 9_000 }, (_, i) => `P${i},Person number ${i} ${'z'.repeat(90)},Art`);
    const rows = `id,name,course\n${lines.join('\n')}\n`;
    expect(Buffer.byteLength(rows)).toBeGreaterThan(1_000_000);
    const res = await post(tenantA, runA({ rows }));
    expect([res.status, res.body.rowCount]).toEqual([201, 9_000]);
  });
});

describe('template version lock', () => {
  it('holds the template version FOR SHARE: an import waits while a layout UPDATE holds the row', async () => {
    const locker = new pg.Client({ connectionString: urls.owner });
    await locker.connect();
    try {
      await locker.query('BEGIN');
      // The lock a plain UPDATE of the layout takes. (FOR UPDATE would also block the batch's foreign-key
      // check, which takes FOR KEY SHARE, so it could not tell whether the import's own FOR SHARE is there.)
      await locker.query('SELECT 1 FROM template_versions WHERE id = $1 FOR NO KEY UPDATE', [tvA]);
      let done = false;
      const pending = upload(tenantA, goodCsv(), 'l.csv', runA({ name: 'Waits' })).then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 1_500));
      expect(done).toBe(false); // blocked on the lock
      await locker.query('COMMIT');
      expect((await pending).status).toBe(201);
    } finally {
      await locker.query('ROLLBACK').catch(() => {});
      await locker.end();
    }
  });
});

describe('reading batches', () => {
  let batchId: string;
  beforeAll(async () => {
    const res = await upload(tenantA, goodCsv(7), 'list.csv', runA({ name: 'Readable' }));
    batchId = res.body.id;
  });

  it('filters the list by event', async () => {
    const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Filter') RETURNING id");
    const tid = t.rows[0]!.id;
    const ev = await owner.query<{ id: string }>("INSERT INTO events (tenant_id, name) VALUES ($1, 'One'), ($1, 'Two') RETURNING id", [tid]);
    const [one, two] = ev.rows.map((r) => r.id) as [string, string];
    const tv = await templateVersion(tid);
    const made: Record<string, string[]> = { [one]: [], [two]: [] };
    for (const eventId of [one, two, one]) {
      const res = await upload(tid, goodCsv(), 'l.csv', { eventId, templateVersionId: tv, role: 'Participant', name: 'x' });
      made[eventId]!.push(res.body.id);
    }
    const list = await request(app).get('/api/batches').query({ eventId: one }).set('x-test-tenant', tid);
    expect(list.body.items.map((b: { id: string }) => b.id).sort()).toEqual(made[one]!.sort());
    expect(list.body.items.every((b: { eventId: string; eventName: string }) => b.eventId === one && b.eventName === 'One')).toBe(true);
    const detail = await request(app).get(`/api/batches/${made[two]![0]}`).set('x-test-tenant', tid);
    expect(detail.body).toMatchObject({ eventId: two, eventName: 'Two' });
    expect((await request(app).get('/api/batches?eventId=nope').set('x-test-tenant', tid)).status).toBe(400);
  });

  it('lists batches newest first, paged', async () => {
    const first = await request(app).get('/api/batches?limit=1').set('x-test-tenant', tenantA);
    expect(first.status).toBe(200);
    expect(first.body.items.map((b: { id: string }) => b.id)).toEqual([batchId]);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const next = await request(app).get('/api/batches').query({ limit: 100, cursor: first.body.nextCursor }).set('x-test-tenant', tenantA);
    expect(next.body.items.map((b: { id: string }) => b.id)).not.toContain(batchId);
    expect(next.body.items.length).toBeGreaterThan(0);
  });

  it('shows one batch with its recipient count and certificate counts by status', async () => {
    const empty = await request(app).get(`/api/batches/${batchId}`).set('x-test-tenant', tenantA);
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ id: batchId, status: 'READY', rowCount: 7, recipientCount: 7, certificates: { VALID: 0, REVOKED: 0, REPLACED: 0 } });

    // Two certificates written as lane 7 would: one VALID, one REVOKED.
    const sl = await owner.query<{ id: string }>("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16384), 'hex')) RETURNING id", [tenantA]);
    const rs = await owner.query<{ id: string; identity_key: string }>('SELECT id, identity_key FROM recipients WHERE batch_id = $1 ORDER BY row_number LIMIT 2', [batchId]);
    for (const [i, r] of rs.rows.entries()) {
      await owner.query(
        `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status, status_list_id, status_index, credential_jwt, kid, revoked_at, revoke_reason)
         VALUES ($1, $2, $3, $4, 'Participant', $5, $6, $7, $8, $9, 'x.y.z', 'kid-test', $10, $11)`,
        [tenantA, batchId, r.id, eventA, r.identity_key, `${'A'.repeat(21)}${i}`, i === 0 ? 'VALID' : 'REVOKED', sl.rows[0]!.id, i, i === 0 ? null : new Date(), i === 0 ? null : 'issued in error'],
      );
    }
    const res = await request(app).get(`/api/batches/${batchId}`).set('x-test-tenant', tenantA);
    expect(res.body.certificates).toEqual({ VALID: 1, REVOKED: 1, REPLACED: 0 });
  });

  it('pages recipients in sheet order', async () => {
    const all: number[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const res: request.Response = await request(app).get(`/api/batches/${batchId}/recipients`).query(cursor ? { limit: 3, cursor } : { limit: 3 }).set('x-test-tenant', tenantA);
      expect(res.status).toBe(200);
      all.push(...res.body.items.map((r: { rowNumber: number }) => r.rowNumber));
      cursor = res.body.nextCursor;
    }
    expect(all).toEqual([2, 4, 5, 6, 7, 8, 9]);
    const one = await request(app).get(`/api/batches/${batchId}/recipients?limit=1`).set('x-test-tenant', tenantA);
    expect(one.body.items[0]).toEqual({ id: expect.any(String), rowNumber: 2, externalId: 'A1', fullName: HINDI, email: 'priya@example.test', fields: { course: 'Maths' },
      // P3: eligibility (no rules on this event, so everyone is eligible).
      eligible: true, ineligibleReasons: null, overrideReason: null, overriddenBy: null, overriddenAt: null });
  });

  it('answers 404 for an unknown batch and 400 for a malformed id', async () => {
    expect((await request(app).get(`/api/batches/${crypto.randomUUID()}`).set('x-test-tenant', tenantA)).status).toBe(404);
    expect((await request(app).get('/api/batches/123').set('x-test-tenant', tenantA)).status).toBe(400);
  });
});

describe('draft runs: edit and delete while READY', () => {
  // 0002 grants cm_app DELETE on batches and recipients (lead applied W1's change request, 2026-12-10).
  const draft = async () => (await upload(tenantA, goodCsv(), 'l.csv', runA({ name: 'Draft', emailSubject: 'Hello' }))).body.id as string;
  const patch = (id: string, body: unknown, tenant = tenantA) => request(app).patch(`/api/batches/${id}`).set('x-test-tenant', tenant).send(body as object);
  const del = (id: string, tenant = tenantA) => request(app).delete(`/api/batches/${id}`).set('x-test-tenant', tenant);

  it('edits name, role and e-mail text of a READY run; blank or null text goes back to the default; audits batch.updated', async () => {
    const id = await draft();
    const res = await patch(id, { name: '  Final list ', role: 'Volunteer', emailBody: 'Thanks {{ recipient.name }}\r\nBye' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, name: 'Final list', role: 'Volunteer', emailSubject: 'Hello', emailBody: 'Thanks {{ recipient.name }}\nBye', status: 'READY' });
    const reset = await patch(id, { emailSubject: '', emailBody: null });
    expect([reset.body.emailSubject, reset.body.emailBody]).toEqual([null, null]);
    const a = await owner.query("SELECT detail FROM audit_log WHERE action = 'batch.updated' AND subject_id = $1 ORDER BY id", [id]);
    expect(a.rows).toEqual([{ detail: { changed: ['role', 'name', 'emailBody'] } }, { detail: { changed: ['emailSubject', 'emailBody'] } }]);
  });

  it('refuses bad edits: empty, unknown key, bad role, subject line break, unknown placeholder, holder link in the subject', async () => {
    const id = await draft();
    expect((await patch(id, {})).status).toBe(400);
    expect((await patch(id, { eventId: eventB })).status).toBe(400);
    expect((await patch(id, { role: 'r'.repeat(81) })).status).toBe(400);
    expect((await patch(id, { emailSubject: 'a\nBcc: x@example.test' })).status).toBe(400);
    expect([(await patch(id, { emailBody: '{{nope}}' })).body.error]).toEqual(['UNKNOWN_PLACEHOLDER']);
    expect((await patch(id, { emailSubject: '{{holder_link}}' })).body.error).toBe('PLACEHOLDER_NOT_ALLOWED');
    const row = await owner.query('SELECT role, email_subject FROM batches WHERE id = $1', [id]);
    expect(row.rows[0]).toEqual({ role: 'Participant', email_subject: 'Hello' });
  });

  it('deletes a READY run and its recipients in one transaction, audits batch.deleted with ids and counts only, then answers 404', async () => {
    const id = await draft();
    const res = await del(id);
    expect(res.status).toBe(204);
    expect(await owner.query('SELECT 1 FROM batches WHERE id = $1', [id]).then((r) => r.rowCount)).toBe(0);
    expect(await owner.query('SELECT 1 FROM recipients WHERE batch_id = $1', [id]).then((r) => r.rowCount)).toBe(0);
    const a = await owner.query("SELECT actor, detail FROM audit_log WHERE action = 'batch.deleted' AND subject_id = $1", [id]);
    expect(a.rows).toEqual([{ actor: `user-${tenantA}`, detail: { eventId: eventA, rowCount: 3 } }]);
    expect((await del(id)).status).toBe(404);
    expect((await patch(id, { name: 'x' })).status).toBe(404);
  });

  it('refuses to edit or delete a run that is no longer READY (409), and changes nothing', async () => {
    for (const status of ['ISSUING', 'ISSUED', 'FAILED']) {
      const id = await draft();
      await owner.query('UPDATE batches SET status = $2 WHERE id = $1', [id, status]);
      expect([(await patch(id, { name: 'x' })).status, (await patch(id, { name: 'x' })).body]).toEqual([409, { error: 'NOT_EDITABLE', detail: { status } }]);
      expect([(await del(id)).status, (await del(id)).body]).toEqual([409, { error: 'NOT_DELETABLE', detail: { status } }]);
      expect(await owner.query('SELECT name FROM batches WHERE id = $1', [id]).then((r) => r.rows[0].name)).toBe('Draft');
      expect(await owner.query('SELECT count(*)::int AS n FROM recipients WHERE batch_id = $1', [id]).then((r) => r.rows[0].n)).toBe(3);
    }
  });

  it('refuses to delete a READY run that somehow has a certificate', async () => {
    const id = await draft();
    const sl = await owner.query<{ id: string }>("INSERT INTO status_lists (tenant_id, bits) VALUES ($1, decode(repeat('00', 16384), 'hex')) RETURNING id", [tenantA]);
    const rcp = await owner.query<{ id: string; identity_key: string }>('SELECT id, identity_key FROM recipients WHERE batch_id = $1 LIMIT 1', [id]);
    await owner.query(
      `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status_list_id, status_index, credential_jwt, kid)
       VALUES ($1, $2, $3, $4, 'Draft check', $5, $6, $7, 0, 'x.y.z', 'kid-test')`,
      [tenantA, id, rcp.rows[0]!.id, eventA, rcp.rows[0]!.identity_key, 'D'.repeat(22), sl.rows[0]!.id],
    );
    const res = await del(id);
    expect([res.status, res.body]).toEqual([409, { error: 'NOT_DELETABLE', detail: { status: 'READY', certificates: 1 } }]);
    expect(await owner.query('SELECT 1 FROM batches WHERE id = $1', [id]).then((r) => r.rowCount)).toBe(1);
  });

  it("B can't edit or delete A's draft", async () => {
    const id = await draft();
    expect((await patch(id, { name: 'Hijacked' }, tenantB)).status).toBe(404);
    expect((await del(id, tenantB)).status).toBe(404);
    expect(await owner.query('SELECT name FROM batches WHERE id = $1', [id]).then((r) => r.rows[0].name)).toBe('Draft');
  });
});

describe('tenant isolation', () => {
  let batchA: string;
  beforeAll(async () => {
    batchA = (await upload(tenantA, goodCsv(), 'list.csv', runA({ name: 'A only' }))).body.id;
  });

  it("B can't import with A's event or A's template version, and nothing is saved", async () => {
    const before = await count('batches', tenantB);
    const p = await upload(tenantB, goodCsv(), 'l.csv', { eventId: eventA, templateVersionId: tvB, role: 'Participant', name: 'x' });
    expect([p.status, p.body]).toEqual([404, { error: 'NOT_FOUND', detail: { field: 'eventId' } }]);
    const t = await upload(tenantB, goodCsv(), 'l.csv', { eventId: eventB, templateVersionId: tvA, role: 'Participant', name: 'x' });
    expect([t.status, t.body]).toEqual([404, { error: 'NOT_FOUND', detail: { field: 'templateVersionId' } }]);
    expect(await count('batches', tenantB)).toBe(before);
    expect(await count('batches', tenantA)).toBeGreaterThan(0);
  });

  it("B can't read A's batch, its recipients, or see it in a list", async () => {
    expect((await request(app).get(`/api/batches/${batchA}`).set('x-test-tenant', tenantB)).status).toBe(404);
    expect((await request(app).get(`/api/batches/${batchA}/recipients`).set('x-test-tenant', tenantB)).status).toBe(404);
    const list = await request(app).get('/api/batches?limit=100').set('x-test-tenant', tenantB);
    expect(list.body.items.map((b: { id: string }) => b.id)).not.toContain(batchA);
    const byEvent = await request(app).get('/api/batches').query({ eventId: eventA }).set('x-test-tenant', tenantB);
    expect(byEvent.body).toEqual({ items: [], nextCursor: null });
  });
});
