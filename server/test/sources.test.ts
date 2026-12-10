// P3: recipient sources. Delimiter auto-detect (comma, tab, semicolon) for paste and upload, and the
// Google Sheets link (`sourceUrl`) with its host allowlist, tested with a fake fetch: no real network here.
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { batchesModule } from '../src/modules/batches/index.js';
import { detectDelimiter, parsePasted, parseSheet } from '../src/modules/batches/sheet.js';
import { SOURCE_LIMITS, fetchSheetCsv } from '../src/modules/batches/sources.js';
import { urls } from './db-urls.js';

const HINDI = 'प्रिया शर्मा';
const TAMIL = 'கார்த்திகேயன் சுப்பிரமணியம்';
const NAME_120 = 'Ananya Venkataraman Subramaniam Iyer '.repeat(4).slice(0, 120);

// Rows copied from Excel or Google Sheets: tab-separated, CRLF, a trailing CRLF. Only some cells are quoted
// (here: a cell with doubled quotes); "Rao, Asha" is not quoted, and a bare " stays inside a cell.
const EXCEL_PASTE =
  'Name\tEmail\tCollege\tAttendance\r\n' +
  `${HINDI}\tpriya@example.test\tRao, Asha Memorial College\t82\r\n` +
  `"${TAMIL}"\t\t"Sri ""Ram"" Institute"\t75.5\r\n` +
  `${NAME_120}\tlong@example.test\t12" campus\t90\r\n`;

describe('delimiter auto-detect', () => {
  it.each([
    ['comma', 'name,email\nAsha,a@example.test\n', ','],
    ['tab', 'name\temail\nAsha\ta@example.test\n', '\t'],
    ['semicolon (Excel "CSV" in many European locales)', 'name;email;attendance\r\nAsha;a@example.test;75,5\r\n', ';'],
    ['one column: comma', 'name\nAsha\n', ','],
    ['a tie: comma', 'a,b\tc\n', ','],
    ['tabs outnumber a comma in a header cell', 'Name\tScore, final\tEmail\n', '\t'],
    ['delimiters inside quotes do not count', '"a,b,c"\t"d;e;f"\tg\n', '\t'],
    ['only the header row counts', 'name\temail\nA,B,C,D,E\n', '\t'],
    ['a quoted line break in the header is not the end of the header', '"first\nline";b;c,d\n', ';'],
    ['empty text', '', ','],
  ])('%s', (_name, text, want) => {
    expect(detectDelimiter(text)).toBe(want);
  });

  it('reads an Excel-style tab paste: quoted cells, doubled quotes, an unquoted comma, a bare quote, Indic and 120-character names', () => {
    const p = parsePasted(EXCEL_PASTE);
    expect(p.errors).toEqual([]);
    expect(p.rows.map((r) => [r.rowNumber, r.fullName, r.email, r.fields])).toEqual([
      [2, HINDI, 'priya@example.test', { College: 'Rao, Asha Memorial College', Attendance: '82' }],
      [3, TAMIL, null, { College: 'Sri "Ram" Institute', Attendance: '75.5' }],
      [4, NAME_120, 'long@example.test', { College: '12" campus', Attendance: '90' }],
    ]);
  });

  it('a tab-separated .csv upload is read the same way', async () => {
    const p = await parseSheet(Buffer.from(EXCEL_PASTE, 'utf8'), 'from-excel.csv');
    expect([p.errors, p.rows.length, p.rows[0]!.fields]).toEqual([[], 3, { College: 'Rao, Asha Memorial College', Attendance: '82' }]);
  });

  it('reads a semicolon file; a comma decimal stays text (a number rule refuses it)', async () => {
    const p = await parseSheet(Buffer.from('name;email;attendance\r\nAsha Rao;asha@example.test;75,5\r\n', 'utf8'), 'list.csv');
    expect(p.rows.map((r) => [r.fullName, r.email, r.fields])).toEqual([['Asha Rao', 'asha@example.test', { attendance: '75,5' }]]);
  });

  it('comma files keep the strict quoting rule (a bare quote is still BROKEN_QUOTING there)', () => {
    expect(parsePasted('id,name\nA1,"x" y\n').errors.map((e) => e.code)).toEqual(['BROKEN_QUOTING']);
    expect(parsePasted('id,name,note\nA1,Asha,12" ruler\n').errors.map((e) => e.code)).toEqual(['BROKEN_QUOTING']);
  });

  it('a tab inside a comma file is still a control character, not a delimiter', () => {
    expect(parsePasted('id,name\nA1,Asha\tRao\n').errors.map((e) => [e.row, e.code])).toEqual([[2, 'CONTROL_CHARACTER']]);
  });
});

// ---------- the Google Sheets link ----------

const PUB = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?gid=0&single=true&output=csv';
const EXPORT = 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/export?format=csv&gid=0';
const CSV = `name,email\n${HINDI},priya@example.test\n${TAMIL},\n`;

type Call = { url: string; init: RequestInit };
/** A fake fetch answering each URL from a table; records every call. Honours the abort signal like the real one. */
function fakeFetch(table: Record<string, (init: RequestInit) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const answer = table[url];
    if (!answer) throw new Error(`unexpected fetch ${url}`);
    return answer(init);
  }) as typeof fetch;
  return { f, calls };
}
const csvAnswer = (body: string | Uint8Array = CSV, headers: Record<string, string> = {}) => () =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', ...headers } });
const redirect = (location: string | null, status = 302, headers: Record<string, string> = {}) => () =>
  new Response(null, { status, headers: { ...(location === null ? {} : { location }), ...headers } });
const hang = (init: RequestInit) =>
  new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
/** Body of `n` bytes in 64 KB chunks, without a content-length. */
const streamed = (n: number) => () =>
  new Response(
    new ReadableStream({
      pull(c) {
        const k = Math.min(65_536, n);
        if (k === 0) return c.close();
        c.enqueue(new Uint8Array(k).fill(0x61));
        n -= k;
      },
    }),
    { status: 200, headers: { 'content-type': 'text/csv' } },
  );

async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    const e = err as { status: number; code: string; detail: unknown };
    return [e.status, e.code, e.detail];
  }
  throw new Error('expected a refusal');
}

describe('sourceUrl: the link as given', () => {
  it('limits are 10 s, 5 MB and 3 redirects', () => {
    expect(SOURCE_LIMITS).toEqual({ timeoutMs: 10_000, maxBytes: 5 * 1024 * 1024, maxRedirects: 3 });
  });

  it.each([PUB, EXPORT, 'https://docs.google.com:443/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'https://DOCS.Google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/export?format=csv'])(
    'fetches %s with no cookies, no credentials and redirects handled by hand',
    async (link) => {
      const { f, calls } = fakeFetch({ [new URL(link).href]: csvAnswer() });
      expect((await fetchSheetCsv(link, { fetch: f })).toString('utf8')).toBe(CSV);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.init).toMatchObject({ redirect: 'manual', credentials: 'omit', headers: { accept: 'text/csv' } });
      expect(JSON.stringify(calls[0]!.init.headers).toLowerCase()).not.toContain('cookie');
    },
  );

  it.each([
    ['plain http', 'http://docs.google.com/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'not_https'],
    ['another host', 'https://sheets.example.test/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'host_not_allowed'],
    ['a look-alike host', 'https://docs.google.com.evil.test/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'host_not_allowed'],
    ['googleusercontent as the first link', 'https://doc-0s-1a.googleusercontent.com/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'host_not_allowed'],
    ['an IPv4 literal', 'https://142.250.183.14/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'host_not_allowed'],
    ['an IPv6 literal', 'https://[::1]/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'host_not_allowed'],
    ['a decimal IP', 'https://2130706433/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'host_not_allowed'],
    ['user and password', 'https://user:secret@docs.google.com/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'credentials_in_url'],
    ['the userinfo trick', 'https://docs.google.com@evil.test/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'credentials_in_url'],
    ['another port', 'https://docs.google.com:8443/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'port_not_allowed'],
    ['the web page, not the CSV', 'https://docs.google.com/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pubhtml', 'not_a_csv_link'],
    ['published as PDF', 'https://docs.google.com/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=pdf', 'not_a_csv_link'],
    ['the editor link', 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit#gid=0', 'not_a_csv_link'],
    ['export as xlsx', 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/export?format=xlsx', 'not_a_csv_link'],
    ['a document, not a sheet', 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/export?format=csv', 'not_a_csv_link'],
    ['a path walk', 'https://docs.google.com/spreadsheets/d/e/../../../a/pub?output=csv', 'not_a_csv_link'],
    ['no scheme', 'docs.google.com/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv', 'not_a_url'],
    ['a file URL', 'file:///etc/passwd', 'not_https'],
  ])('refuses %s with 400 and never fetches', async (_name, link, reason) => {
    const { f, calls } = fakeFetch({});
    expect(await refusal(fetchSheetCsv(link, { fetch: f }))).toEqual([400, 'INVALID_SOURCE_URL', { reason }]);
    expect(calls).toEqual([]);
  });
});

describe('sourceUrl: redirects, each hop re-checked', () => {
  const CDN = 'https://doc-0s-1a-sheets.googleusercontent.com/pub/abc/def?output=csv';

  it('follows a redirect to *.googleusercontent.com, and nothing set by one hop is sent to the next', async () => {
    const { f, calls } = fakeFetch({ [PUB]: redirect(CDN, 307, { 'set-cookie': 'NID=secret; Domain=.google.com' }), [CDN]: csvAnswer() });
    expect((await fetchSheetCsv(PUB, { fetch: f })).toString('utf8')).toBe(CSV);
    expect(calls.map((c) => c.url)).toEqual([PUB, CDN]);
    expect(JSON.stringify(calls[1]!.init).toLowerCase()).not.toMatch(/cookie|nid=/);
  });

  it('follows a relative redirect on docs.google.com', async () => {
    const next = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv&x=1';
    const { f, calls } = fakeFetch({ [PUB]: redirect('/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv&x=1'), [next]: csvAnswer() });
    await fetchSheetCsv(PUB, { fetch: f });
    expect(calls.map((c) => c.url)).toEqual([PUB, next]);
  });

  it('follows exactly 3 redirects, and refuses a 4th', async () => {
    const hop = (i: number) => `https://h${i}.googleusercontent.com/x`;
    const three = fakeFetch({ [PUB]: redirect(hop(1)), [hop(1)]: redirect(hop(2)), [hop(2)]: redirect(hop(3)), [hop(3)]: csvAnswer() });
    expect((await fetchSheetCsv(PUB, { fetch: three.f })).toString('utf8')).toBe(CSV);
    const four = fakeFetch({ [PUB]: redirect(hop(1)), [hop(1)]: redirect(hop(2)), [hop(2)]: redirect(hop(3)), [hop(3)]: redirect(hop(4)), [hop(4)]: csvAnswer() });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: four.f }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'too_many_redirects' }]);
    expect(four.calls.map((c) => c.url)).not.toContain(hop(4));
  });

  it.each([
    ['the sign-in page (a sheet that is not published)', 'https://accounts.google.com/ServiceLogin?continue=x'],
    ['another host', 'https://evil.test/x.csv'],
    ['a look-alike of googleusercontent', 'https://evilgoogleusercontent.com/x.csv'],
    ['googleusercontent as a subdomain of another host', 'https://a.googleusercontent.com.evil.test/x.csv'],
    ['the bare googleusercontent.com', 'https://googleusercontent.com/x.csv'],
    ['plain http on an allowed host', 'http://doc-0s.googleusercontent.com/x.csv'],
    ['an IP literal', 'https://169.254.169.254/latest/meta-data/'],
    ['localhost', 'https://localhost/x.csv'],
    ['userinfo on an allowed host', 'https://u:p@doc-0s.googleusercontent.com/x.csv'],
    ['another port on an allowed host', 'https://doc-0s.googleusercontent.com:8443/x.csv'],
    ['a non-http scheme', 'file:///etc/passwd'],
  ])('refuses a redirect to %s and never fetches it', async (_name, target) => {
    const { f, calls } = fakeFetch({ [PUB]: redirect(target) });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'redirect_not_allowed' }]);
    expect(calls.map((c) => c.url)).toEqual([PUB]);
  });

  it('refuses a redirect with no Location', async () => {
    const { f } = fakeFetch({ [PUB]: redirect(null, 301) });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'redirect_not_allowed' }]);
  });
});

describe('sourceUrl: the answer', () => {
  it('a non-200 answer is 422 with its status', async () => {
    const { f } = fakeFetch({ [PUB]: () => new Response('gone', { status: 404, headers: { 'content-type': 'text/html' } }) });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'http_status', status: 404 }]);
  });

  it('an HTML page answered 200 is 422 not_csv, never parsed as a sheet', async () => {
    const { f } = fakeFetch({ [PUB]: () => new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }) });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'not_csv' }]);
  });

  it('a network failure is 422 network', async () => {
    const f = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'network' }]);
  });

  it('times out when the server never answers', async () => {
    const { f } = fakeFetch({ [PUB]: hang });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f, timeoutMs: 50 }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'timeout' }]);
  });

  it('one deadline covers the whole chain: every hop gets the same abort signal, and a slow chain times out', async () => {
    const CDN = 'https://doc-0s.googleusercontent.com/x';
    const slow = (r: () => Response, ms: number) => () => new Promise<Response>((ok) => setTimeout(() => ok(r()), ms));
    const { f, calls } = fakeFetch({ [PUB]: slow(redirect(CDN), 60), [CDN]: (init) => (init.signal!.aborted ? Promise.reject(init.signal!.reason) : hang(init)) });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f, timeoutMs: 100 }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'timeout' }]);
    expect(calls.map((c) => c.url)).toEqual([PUB, CDN]);
    expect(calls[1]!.init.signal).toBe(calls[0]!.init.signal);
  });

  it('the deadline also covers the body: headers arrive, then the body stalls', async () => {
    const { f } = fakeFetch({
      [PUB]: (init) =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('name\n'));
              init.signal!.addEventListener('abort', () => c.error(init.signal!.reason));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/csv' } },
        ),
    });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f, timeoutMs: 50 }))).toEqual([422, 'SOURCE_UNREADABLE', { reason: 'timeout' }]);
  });

  it('refuses a declared size over 5 MB without reading the body', async () => {
    let pulled = false;
    const { f } = fakeFetch({
      [PUB]: () =>
        // highWaterMark 0: pull runs only when someone reads.
        new Response(new ReadableStream({ pull: () => void (pulled = true) }, { highWaterMark: 0 }), {
          status: 200,
          headers: { 'content-type': 'text/csv', 'content-length': String(5 * 1024 * 1024 + 1) },
        }),
    });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f }))).toEqual([413, 'FILE_TOO_LARGE', { maxBytes: 5 * 1024 * 1024 }]);
    expect(pulled).toBe(false);
  });

  it('counts streamed bytes: 5 MB is read, 5 MB + 1 byte with no content-length is 413', async () => {
    const exact = fakeFetch({ [PUB]: streamed(5 * 1024 * 1024) });
    expect((await fetchSheetCsv(PUB, { fetch: exact.f })).length).toBe(5 * 1024 * 1024);
    const over = fakeFetch({ [PUB]: streamed(5 * 1024 * 1024 + 1) });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: over.f }))).toEqual([413, 'FILE_TOO_LARGE', { maxBytes: 5 * 1024 * 1024 }]);
  });

  it('a lying content-length under the cap does not let a bigger body through', async () => {
    const { f } = fakeFetch({
      [PUB]: () => {
        const r = streamed(5 * 1024 * 1024 + 10)();
        return new Response(r.body, { status: 200, headers: { 'content-type': 'text/csv', 'content-length': '10' } });
      },
    });
    expect(await refusal(fetchSheetCsv(PUB, { fetch: f }))).toEqual([413, 'FILE_TOO_LARGE', { maxBytes: 5 * 1024 * 1024 }]);
  });

  it('never logs the link: only the reason code', async () => {
    const lines: string[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')].map((s) =>
      s.mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))),
    );
    try {
      const { f } = fakeFetch({ [PUB]: redirect('https://accounts.google.com/ServiceLogin') });
      await refusal(fetchSheetCsv(PUB, { fetch: f }));
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toMatch(/2PACX|docs\.google|accounts\.google/);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'warn', msg: 'sheet link not read', reason: 'redirect_not_allowed' });
  });
});

// ---------- over HTTP (real Postgres) ----------

let owner: pg.Client;
let pool: Pool;
let app: ReturnType<typeof createApp>;
let tenantId: string;
let eventId: string;
let tvId: string;

const guard: AuthGuard = (req, res, next) => {
  const t = req.header('x-test-tenant');
  res.locals.auth = { userId: `user-${t ?? 'none'}`, email: 'staff@example.test', tenantId: t || null, memberRole: t ? 'owner' : null };
  next();
};
const run = (fields: Record<string, string>) => {
  let r = request(app).post('/api/batches').set('x-test-tenant', tenantId);
  for (const [k, v] of Object.entries({ eventId, templateVersionId: tvId, role: 'Participant', name: 'Run', ...fields })) r = r.field(k, v);
  return r;
};

describe('sources over HTTP', () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: urls.owner });
    await owner.connect();
    pool = createPool(urls.app, 'cm-test-sources');
    tenantId = (await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Sources') RETURNING id")).rows[0]!.id;
    eventId = (await owner.query<{ id: string }>("INSERT INTO events (tenant_id, name, kind) VALUES ($1, 'Fest', 'hackathon') RETURNING id", [tenantId])).rows[0]!.id;
    const t = await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'T') RETURNING id", [tenantId]);
    tvId = (
      await owner.query<{ id: string }>(
        `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
         VALUES ($1, $2, 1, 'bg/x.jpg', 'sha', 842, 595, '{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
        [tenantId, t.rows[0]!.id],
      )
    ).rows[0]!.id;
    app = createApp({ role: 'web', pool, modules: [batchesModule], services: {} as Services, authGuard: guard });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    await owner?.end();
    await pool?.end();
  });

  it('an Excel tab paste saves, with its fields', async () => {
    const res = await run({ rows: EXCEL_PASTE });
    expect([res.status, res.body.rowCount, res.body.source]).toEqual([201, 3, 'paste']);
    const r = await owner.query('SELECT full_name, fields FROM recipients WHERE batch_id = $1 ORDER BY row_number', [res.body.id]);
    expect(r.rows[2]).toEqual({ full_name: NAME_120, fields: { College: '12" campus', Attendance: '90' } });
  });

  it('a semicolon CSV upload saves', async () => {
    const res = await run({}).attach('file', Buffer.from('name;email\r\nAsha Rao;asha@example.test\r\n'), 'list.csv');
    expect([res.status, res.body.rowCount]).toEqual([201, 1]);
  });

  it("a Google Sheets link saves with source 'url'; the link is stored nowhere, audited nowhere", async () => {
    const { f, calls } = fakeFetch({ [PUB]: csvAnswer() });
    vi.stubGlobal('fetch', f);
    const res = await run({ sourceUrl: `  ${PUB}  ` });
    expect([res.status, res.body.source, res.body.rowCount]).toEqual([201, 'url', 2]);
    expect(calls).toHaveLength(1);
    const names = await owner.query('SELECT full_name FROM recipients WHERE batch_id = $1 ORDER BY row_number', [res.body.id]);
    expect(names.rows.map((r) => r.full_name)).toEqual([HINDI, TAMIL]);
    const audit = await owner.query("SELECT detail FROM audit_log WHERE action = 'batch.created' AND subject_id = $1", [res.body.id]);
    expect(audit.rows[0].detail).toMatchObject({ source: 'url', rowCount: 2 });
    const everywhere = await owner.query(
      `SELECT count(*)::int AS n FROM (SELECT row_to_json(b)::text AS t FROM batches b UNION ALL SELECT detail::text FROM audit_log UNION ALL SELECT row_to_json(r)::text FROM recipients r) x
        WHERE t LIKE '%2PACX%'`,
    );
    expect(everywhere.rows[0].n).toBe(0);
  });

  it('a link that is not allowed answers 400 before any fetch, and saves nothing', async () => {
    const { f, calls } = fakeFetch({});
    vi.stubGlobal('fetch', f);
    const before = (await owner.query('SELECT count(*)::int AS n FROM batches')).rows[0].n;
    const res = await run({ sourceUrl: 'https://evil.test/spreadsheets/d/e/2PACX-1vTestSheetId_abc-123/pub?output=csv' });
    expect([res.status, res.body]).toEqual([400, { error: 'INVALID_SOURCE_URL', detail: { reason: 'host_not_allowed' } }]);
    expect(calls).toEqual([]);
    expect((await owner.query('SELECT count(*)::int AS n FROM batches')).rows[0].n).toBe(before);
  });

  it('a redirect to the sign-in page answers 422 SOURCE_UNREADABLE', async () => {
    vi.stubGlobal('fetch', fakeFetch({ [PUB]: redirect('https://accounts.google.com/ServiceLogin') }).f);
    const res = await run({ sourceUrl: PUB });
    expect([res.status, res.body]).toEqual([422, { error: 'SOURCE_UNREADABLE', detail: { reason: 'redirect_not_allowed' } }]);
  });

  it('a fetched sheet with bad rows is 422 INVALID_ROWS like any other source', async () => {
    vi.stubGlobal('fetch', fakeFetch({ [PUB]: csvAnswer('name,email\nAsha,not-an-email\n') }).f);
    const res = await run({ sourceUrl: PUB });
    expect([res.status, res.body.error, res.body.detail.errors.map((e: { code: string }) => e.code)]).toEqual([422, 'INVALID_ROWS', ['INVALID_EMAIL']]);
  });

  it('exactly one source: a link with a paste or a file is ONE_SOURCE_ONLY, and a blank link is no source', async () => {
    const { f, calls } = fakeFetch({});
    vi.stubGlobal('fetch', f);
    expect((await run({ sourceUrl: PUB, rows: 'name\nAsha\n' })).body.error).toBe('ONE_SOURCE_ONLY');
    expect((await run({ sourceUrl: PUB }).attach('file', Buffer.from('name\nAsha\n'), 'a.csv')).body.error).toBe('ONE_SOURCE_ONLY');
    expect((await run({ sourceUrl: '   ' })).body.error).toBe('FILE_REQUIRED');
    expect(calls).toEqual([]);
  });

  it('a link over 2,000 characters is 400 INVALID_INPUT', async () => {
    const res = await run({ sourceUrl: `${PUB}&x=${'a'.repeat(2000)}` });
    expect([res.status, res.body.error]).toEqual([400, 'INVALID_INPUT']);
  });
});
