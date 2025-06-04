// Phase 3, lane S4: the experimental NAD Skill V2.1 export. Units against the documented columns, and the
// route on real Postgres (cm_test_s4). Fixture names are synthetic.
import { parse } from 'csv-parse/sync';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { exportsModule } from '../src/modules/exports/index.js';
import {
  ABC_MANDATORY,
  NAD_DIGILOCKER_MANDATORY,
  NAD_SKILL_COLUMNS,
  buildNadSkill,
  toCsv,
  type NadSource,
} from '../src/modules/exports/nad-skill.js';
import { newPublicId } from '../src/tokens.js';
import { urls } from './db-urls.js';

const TAMIL = 'கார்த்திகேயன் சுப்பிரமணியம்';
const HINDI = 'प्रिया शर्मा';
const LONG = 'Venkatanarasimharajuvaripeta Subrahmanya '.repeat(3).slice(0, 120);
const ORG = 'Synthetic Skills Institute, "Main" Campus';
const EVENT = 'Solar PV Installer, Batch 7';

/**
 * From "Guidelines for Filling Skill & Vocational Certificate Data in CSV Template V2.1" (NAD Resource Centre, read
 * 2026-12-10, sha256 026924b78b4863ed19ca2aa55a88021ce454d83ef3151a3b842af224f3371227): Sl. No. 1-90, then the
 * "For ABC Portal" and "For NAD-DigiLocker" flags. Extracted by script from `pdftotext -raw` (the same extraction the
 * source list came from), cross-checked by eye against the `-layout` numbering. Kept apart from the source on purpose.
 */
const DOCUMENTED = `AB_NAME M O|AB_NAME_L O O|AB_NAME_SECOND O O|AB_NAME_SECOND_L O O|AB_CODE M O|ORG_NAME O O|ORG_NAME_L O O|ORG_CODE O O|ORG_ADDRESS O O|ORG_CITY M O|ORG_DISTRICT M O|ORG_STATE M O|ORG_PIN O O|TP_NAME O O|TP_CODE O O|AA_NAME M O|AA_CODE M O|ACADEMIC_COURSE_ID M M|COURSE_NAME M M|COURSE_NAME_L O O|COURSE_TYPE O O|SCHEME_NAME O O|SCHEME_TYPE O O|CERT_NAME M M|CERT_NAME_L O O|SECTOR O O|NCRF_LEVEL M O|TRADE_NAME O O|TRADE_SECTOR O O|SESSION O O|DURATION O O|DURATION_UNIT O O|REGN_NO M M|RROLL O O|ABC_ACCOUNT_ID M O|CERT_NO M M|CNAME M M|AADHAAR_NAME O O|GENDER M M|DOB M M|FNAME O O|MNAME O O|GNAME O O|G_RELATION O O|PHOTO O O|MOBILE O O|EMAIL O O|MRKS_REC_STATUS M M|ADMISSION_YEAR O O|DOE O O|YEAR M M|MONTH M M|RESULT O O|DIVISION O O|GRADE O O|PERCENT O O|CREDIT_ELIGIBILITY M O|TOT_CREDIT M O|NCRF_WEIGHTAGE O O|TOT_CREDIT_POINTS O O|DOI O O|POI O O|TRAINING_MODE M O|STUDENT_ADDRESS O O|CASTE O O|RELIGION O O|NATIONALITY O O|PH O O|STREAM O O|STREAM_L O O|TOTAL_EFFORTS O O|DOR O O|DOV O O|COURSE_CREDIT_HOURS O O|NON_CREDIT_HOURS O O|FROM O O|TO O O|CAMP_FROM O O|CAMP_TO O O|CAMP_LOCATION O O|COORDINATOR_NAME O O|CERTIFIED_COUNT O O|ADDITIONAL_RECOGNITION O O|ONLINE_ASSIGNMENTS_MRKS O O|ONLINE_ASSIGNMENTS_TOT_MRKS O O|PROCTORED_EXAM_MRKS O O|PROCTORED_EXAM_TOT_MRKS O O|REMARKS O O|CERT_TYPE O O|SEM O O`
  .split('|')
  .map((x) => x.split(' ') as [string, 'M' | 'O', 'M' | 'O']);

const col = (name: string) => NAD_SKILL_COLUMNS.indexOf(name as (typeof NAD_SKILL_COLUMNS)[number]);

function source(over: Partial<NadSource> = {}): NadSource {
  return {
    orgName: ORG,
    eventName: EVENT,
    eventStartsOn: '2026-10-06',
    eventEndsOn: '2026-10-11',
    publicId: 'AbCdEfGhIjKlMnOpQrStUv',
    status: 'VALID',
    issuedAt: new Date('2026-12-09T20:00:00Z'),
    fullName: 'Priya Sharma',
    email: 'priya@example.test',
    externalId: 'REG-001',
    fields: {},
    ...over,
  };
}

describe('NAD Skill V2.1 columns', () => {
  it('has the 90 headers of the V2.1 guideline, in its order', () => {
    expect(DOCUMENTED).toHaveLength(90);
    expect([...NAD_SKILL_COLUMNS]).toEqual(DOCUMENTED.map(([n]) => n));
  });

  it('marks exactly the guideline NAD-DigiLocker and ABC mandatory columns', () => {
    expect([...NAD_DIGILOCKER_MANDATORY].sort()).toEqual(DOCUMENTED.filter(([, , nad]) => nad === 'M').map(([n]) => n).sort());
    expect([...ABC_MANDATORY].sort()).toEqual(DOCUMENTED.filter(([, abc]) => abc === 'M').map(([n]) => n).sort());
  });
});

describe('CSV writing', () => {
  it('round-trips commas, quotes, line breaks, Indic and 120-character values through csv-parse', () => {
    const rows = [
      ['a,b', 'say "hi"', 'two\nlines', 'cr\r\nlf'],
      [TAMIL, HINDI, LONG, ''],
    ];
    const text = toCsv(rows);
    expect(text.endsWith('\r\n')).toBe(true);
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
    expect(parse(text, { relax_column_count: false })).toEqual(rows);
  });
});

describe('filling the columns', () => {
  it('fills only the values we hold, and leaves every other column blank', () => {
    const { rows } = buildNadSkill([source()]);
    const r = rows[0]!;
    expect(r).toHaveLength(90);
    expect(r[col('CNAME')]).toBe('Priya Sharma');
    expect(r[col('CERT_NO')]).toBe('AbCdEfGhIjKlMnOpQrStUv');
    expect(r[col('MRKS_REC_STATUS')]).toBe('O');
    expect(r[col('COURSE_NAME')]).toBe(EVENT);
    expect(r[col('ORG_NAME')]).toBe(ORG);
    expect(r[col('REGN_NO')]).toBe('REG-001');
    expect(r[col('EMAIL')]).toBe('priya@example.test');
    expect(r[col('YEAR')]).toBe('2026');
    expect(r[col('MONTH')]).toBe('10');
    expect(r[col('FROM')]).toBe('06/10/2026');
    expect(r[col('TO')]).toBe('11/10/2026');
    const filled = new Set(['CNAME', 'CERT_NO', 'MRKS_REC_STATUS', 'COURSE_NAME', 'ORG_NAME', 'REGN_NO', 'EMAIL', 'YEAR', 'MONTH', 'FROM', 'TO', 'DOI']);
    NAD_SKILL_COLUMNS.forEach((c, i) => {
      if (!filled.has(c)) expect(r[i], c).toBe('');
    });
  });

  it('dates the issue in India time as DD/MM/YYYY', () => {
    // 20:00 UTC on 9 December is 01:30 on 10 December in Asia/Kolkata.
    expect(buildNadSkill([source()]).rows[0]![col('DOI')]).toBe('10/12/2026');
  });

  it('marks revoked and replaced certificates R (Revocation)', () => {
    const { rows } = buildNadSkill([source({ status: 'REVOKED' }), source({ status: 'REPLACED' })]);
    expect(rows.map((r) => r[col('MRKS_REC_STATUS')])).toEqual(['R', 'R']);
  });

  it('warns that R rows revoke an earlier NAD upload, and says nothing when every row is O', () => {
    const note = (s: NadSource[]) => buildNadSkill(s).columns.find((c) => c.name === 'MRKS_REC_STATUS')!.note;
    expect(note([source(), source({ status: 'REVOKED' })])).toBe(
      '1 row(s) are R (Revocation), which revokes a record uploaded to NAD earlier; drop them on a first upload',
    );
    expect(note([source()])).toBeNull();
  });

  it('uses the event start date for a one-day event, and leaves year, month and dates blank (with a reason) when the event has none', () => {
    const { rows, columns } = buildNadSkill([source({ eventEndsOn: null }), source({ eventStartsOn: null, eventEndsOn: null })]);
    expect([rows[0]![col('YEAR')], rows[0]![col('MONTH')], rows[0]![col('TO')]]).toEqual(['2026', '10', '06/10/2026']);
    expect([rows[1]![col('YEAR')], rows[1]![col('MONTH')], rows[1]![col('FROM')], rows[1]![col('TO')]]).toEqual(['', '', '', '']);
    const year = columns.find((c) => c.name === 'YEAR')!;
    expect(year).toMatchObject({ filled: 1, blank: 1, blankReason: 'the event has no date', mandatoryNadDigiLocker: true });
  });

  it('copies an upload column only on an exact header match, verbatim, and never over the facts we hold', () => {
    const fields = {
      DOB: '07/03/2001',
      GENDER: 'F',
      ABC_ACCOUNT_ID: '123456789012',
      dob: '1999-01-01', // not the NAD header: ignored
      'Academic Course Id': 'X', // an alias: ignored
      CERT_NAME: 'Certificate for Skill Competency',
      REGN_NO: 'NCVET-REG-9',
      CERT_NO: 'FROM-UPLOAD', // ours wins
      MRKS_REC_STATUS: 'M', // ours wins
      COURSE_NAME: 'Solar PV Installer (Suryamitra)',
    };
    const r = buildNadSkill([source({ fields })]).rows[0]!;
    expect(r[col('DOB')]).toBe('07/03/2001');
    expect(r[col('GENDER')]).toBe('F');
    expect(r[col('ABC_ACCOUNT_ID')]).toBe('123456789012');
    expect(r[col('ACADEMIC_COURSE_ID')]).toBe('');
    expect(r[col('CERT_NAME')]).toBe('Certificate for Skill Competency');
    expect(r[col('REGN_NO')]).toBe('NCVET-REG-9');
    expect(r[col('COURSE_NAME')]).toBe('Solar PV Installer (Suryamitra)');
    expect(r[col('CERT_NO')]).toBe('AbCdEfGhIjKlMnOpQrStUv');
    expect(r[col('MRKS_REC_STATUS')]).toBe('O');
  });

  it('gives every blank column a reason, naming APAAR, DOB and gender as not collected', () => {
    const { columns } = buildNadSkill([source({ email: null, externalId: null })]);
    for (const c of columns) {
      if (c.blank > 0) expect(c.blankReason, c.name).toBeTruthy();
      else expect(c.blankReason, c.name).toBeNull();
    }
    const reason = (n: string) => columns.find((c) => c.name === n)!.blankReason;
    expect(reason('ABC_ACCOUNT_ID')).toMatch(/APAAR.*not collected/);
    expect(reason('DOB')).toMatch(/not collected/);
    expect(reason('GENDER')).toMatch(/not collected/);
    expect(reason('EMAIL')).toBe('the recipient has no e-mail address');
    expect(reason('SECTOR')).toBe('not held: add a column headed exactly "SECTOR" to the run\'s upload to fill it');
  });

  it('flags names not in Latin script, since NAD asks for English as on Aadhaar', () => {
    const { rows, columns } = buildNadSkill([source({ fullName: TAMIL }), source({ fullName: HINDI }), source({ fullName: LONG })]);
    expect(rows.map((r) => r[col('CNAME')])).toEqual([TAMIL, HINDI, LONG]);
    expect(columns.find((c) => c.name === 'CNAME')!.note).toMatch(/^2 name\(s\) are not in Latin script/);
    expect(buildNadSkill([source({ fullName: 'Zoë O’Brien-Nair' })]).columns.find((c) => c.name === 'CNAME')!.note).toBeNull();
  });
});

// ---------- the route, on real Postgres ----------

let owner: pg.Client;
let appPool: Pool;
let tenantA: string;
let tenantB: string;

async function newRun(tenantId: string, event: { startsOn: string | null; endsOn: string | null }) {
  return withTenant(appPool, tenantId, async ({ client }) => {
    const one = async (sql: string, params: unknown[]) => (await client.query<{ id: string }>(sql, params)).rows[0]!.id;
    const eventId = await one(`INSERT INTO events (tenant_id, name, kind, starts_on, ends_on) VALUES ($1, $2, 'course', $3, $4) RETURNING id`, [
      tenantId,
      EVENT,
      event.startsOn,
      event.endsOn,
    ]);
    const templateId = await one(`INSERT INTO templates (tenant_id, name) VALUES ($1, 'T') RETURNING id`, [tenantId]);
    const templateVersionId = await one(
      `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
       VALUES ($1, $2, 1, 'k', 's', 842, 595, '{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
      [tenantId, templateId],
    );
    const batchId = await one(
      `INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, row_count, created_by)
       VALUES ($1, $2, $3, 'Completion', 'B', 0, 'user-1') RETURNING id`,
      [tenantId, eventId, templateVersionId],
    );
    const statusListId = await one(`INSERT INTO status_lists (tenant_id, bits) VALUES ($1, $2) RETURNING id`, [tenantId, Buffer.alloc(16384)]);
    return { eventId, batchId, statusListId };
  });
}

async function addCertificate(
  tenantId: string,
  run: { eventId: string; batchId: string; statusListId: string },
  row: number,
  r: { fullName: string; email: string | null; externalId: string | null; fields?: Record<string, string>; status?: string },
) {
  const publicId = newPublicId();
  await withTenant(appPool, tenantId, async ({ client }) => {
    const key = `n:${row}:${r.fullName}`;
    const rec = await client.query<{ id: string }>(
      `INSERT INTO recipients (tenant_id, batch_id, row_number, external_id, full_name, email, identity_key, fields)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [tenantId, run.batchId, row, r.externalId, r.fullName, r.email, key, r.fields ?? {}],
    );
    await client.query(
      `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status, status_list_id, status_index, credential_jwt, kid, revoked_at)
       VALUES ($1, $2, $3, $4, 'Completion', $5, $6, $7, $8, $9, 'x.y.z', 'kid-test-1', CASE WHEN $7 = 'VALID' THEN NULL ELSE now() END)`,
      [tenantId, run.batchId, rec.rows[0]!.id, run.eventId, key, publicId, r.status ?? 'VALID', run.statusListId, row],
    );
  });
  return publicId;
}

const appFor = (tenantId: string) => {
  const guard: AuthGuard = (_req, res, next) => {
    res.locals.auth = { userId: 'user-export-1', email: 'issuer@example.test', tenantId, memberRole: 'issuer' };
    next();
  };
  return createApp({ role: 'web', pool: appPool, modules: [exportsModule], services: {} as Services, authGuard: guard });
};

/** Captures everything log()/logError() print while `fn` runs. */
async function captureLogs<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string }> {
  const lines: string[] = [];
  const out = vi.spyOn(console, 'log').mockImplementation((...a) => void lines.push(a.join(' ')));
  const err = vi.spyOn(console, 'error').mockImplementation((...a) => void lines.push(a.join(' ')));
  try {
    return { result: await fn(), logs: lines.join('\n') };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

/** supertest buffers text/csv as text. */
const csvOf = (res: request.Response) => parse(res.text) as string[][];

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-s4');
  const t = await owner.query<{ id: string }>(`INSERT INTO tenants (name, kind) VALUES ($1, 'institute'), ('Other Org', 'club') RETURNING id`, [ORG]);
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
});

afterAll(async () => {
  await owner?.end();
  await appPool?.end();
});

describe('GET /api/batches/:id/export/nad', () => {
  it('answers the run as a NAD Skill V2.1 CSV: 90 headers, one row per certificate in sheet order, no-store, audited without names', async () => {
    const run = await newRun(tenantA, { startsOn: '2026-10-06', endsOn: '2026-10-11' });
    const p1 = await addCertificate(tenantA, run, 2, { fullName: TAMIL, email: 'k@example.test', externalId: 'REG-1', fields: { DOB: '01/02/2003', GENDER: 'M' } });
    const p2 = await addCertificate(tenantA, run, 3, { fullName: 'Asha, "Ash" Rao', email: null, externalId: null, status: 'REVOKED' });
    const p3 = await addCertificate(tenantA, run, 4, { fullName: LONG, email: null, externalId: 'REG-3' });

    const { result: res, logs } = await captureLogs(() => request(appFor(tenantA)).get(`/api/batches/${run.batchId}/export/nad`));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="nad-skill-v2.1-experimental-${run.batchId}.csv"`);
    expect(res.headers['cache-control']).toBe('no-store');
    const table = csvOf(res);
    expect(table[0]).toEqual([...NAD_SKILL_COLUMNS]);
    expect(table).toHaveLength(4);
    expect(table.slice(1).map((r) => [r[col('CNAME')], r[col('CERT_NO')], r[col('MRKS_REC_STATUS')], r[col('REGN_NO')]])).toEqual([
      [TAMIL, p1, 'O', 'REG-1'],
      ['Asha, "Ash" Rao', p2, 'R', ''],
      [LONG, p3, 'O', 'REG-3'],
    ]);
    expect([table[1]![col('DOB')], table[1]![col('GENDER')], table[1]![col('ORG_NAME')], table[1]![col('YEAR')]]).toEqual(['01/02/2003', 'M', ORG, '2026']);

    const audit = await owner.query(`SELECT actor, action, subject_id, detail FROM audit_log WHERE subject_id = $1`, [run.batchId]);
    expect(audit.rows).toEqual([{ actor: 'user-export-1', action: 'batch.exported', subject_id: run.batchId, detail: { format: 'nad-skill-v2.1', rows: 3 } }]);
    expect(logs).toContain('nad export');
    for (const secret of [TAMIL, 'Asha', LONG, 'REG-1', '01/02/2003', p1]) expect(logs).not.toContain(secret);
  });

  it('?format=report says experimental, counts each column, and lists the blank NAD-mandatory columns, with no personal data', async () => {
    const run = await newRun(tenantA, { startsOn: null, endsOn: null });
    await addCertificate(tenantA, run, 2, { fullName: HINDI, email: 'p@example.test', externalId: 'REG-9' });
    const res = await request(appFor(tenantA)).get(`/api/batches/${run.batchId}/export/nad?format=report`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ experimental: true, runStatus: 'READY', certificates: 1, template: { version: 'V2.1' } });
    expect(res.body.columns).toHaveLength(90);
    expect(res.body.nadMandatoryBlank).toEqual(['ACADEMIC_COURSE_ID', 'CERT_NAME', 'GENDER', 'DOB', 'YEAR', 'MONTH']);
    expect(JSON.stringify(res.body)).not.toContain(HINDI);
    expect(JSON.stringify(res.body)).not.toContain('REG-9');
    // The report is counts only: no audit row for it.
    expect((await owner.query(`SELECT 1 FROM audit_log WHERE subject_id = $1`, [run.batchId])).rowCount).toBe(0);
  });

  it("answers 404 for another organisation's run and for an unknown id, 400 for a bad id or format", async () => {
    const other = await newRun(tenantB, { startsOn: '2026-01-01', endsOn: null });
    await addCertificate(tenantB, other, 2, { fullName: 'Other Person', email: null, externalId: null });
    const app = appFor(tenantA);
    expect((await request(app).get(`/api/batches/${other.batchId}/export/nad`)).status).toBe(404);
    expect((await request(app).get(`/api/batches/00000000-0000-4000-8000-000000000000/export/nad`)).status).toBe(404);
    expect((await request(app).get(`/api/batches/not-a-uuid/export/nad`)).status).toBe(400);
    const run = await newRun(tenantA, { startsOn: null, endsOn: null });
    expect((await request(app).get(`/api/batches/${run.batchId}/export/nad?format=xml`)).body).toEqual({ error: 'BAD_REQUEST' });
  });

  it('answers 409 NOT_ISSUED for a run with no certificates yet', async () => {
    const run = await newRun(tenantA, { startsOn: null, endsOn: null });
    const res = await request(appFor(tenantA)).get(`/api/batches/${run.batchId}/export/nad`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'NOT_ISSUED' });
  });
});
