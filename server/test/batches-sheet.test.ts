// W1 (was lane 6): the recipient sheet parser (CSV, XLSX and pasted text), table-driven. No database needed.
import { describe, expect, it } from 'vitest';
import type { TemplateLayout } from '../src/contracts.js';
import { cellOf, layoutColumnErrors, parsePasted, parseSheet, type ParsedSheet } from '../src/modules/batches/sheet.js';
import { buildXlsx } from './fixtures/batches/xlsx.js';

const csv = (s: string) => Buffer.from(s, 'utf8');
const parseCsv = (s: string | Buffer) => parseSheet(typeof s === 'string' ? csv(s) : s, 'recipients.csv');
const codes = (p: ParsedSheet) => p.errors.map((e) => [e.row, e.column, e.code]);

const HINDI = 'प्रिया शर्मा';
const TAMIL = 'கார்த்திகேயன் சுப்பிரமணியம்';
const NAME_120 = 'Ananya Venkataraman Subramaniam Iyer '.repeat(4).slice(0, 120);
const NAME_121 = NAME_120 + 'x';

describe('CSV: files that import', () => {
  const cases: Array<[string, string | Buffer, Array<[number, string | null, string | null, Record<string, string>]>]> = [
    ['a plain file', 'id,name,email\nA1,Asha Rao,asha@example.test\n', [[2, 'A1', 'asha@example.test', {}]]],
    ['a UTF-8 BOM before the header', '\uFEFFid,name\nA1,Asha Rao\n', [[2, 'A1', null, {}]]],
    ['CRLF line endings', 'id,name,course\r\nA1,Asha Rao,Maths\r\nA2,Ravi Kumar,Physics\r\n', [[2, 'A1', null, { course: 'Maths' }], [3, 'A2', null, { course: 'Physics' }]]],
    ['quoted commas and quotes', 'id,name,course\nA1,"Rao, Asha","Maths ""Honours"""\n', [[2, 'A1', null, { course: 'Maths "Honours"' }]]],
    ['headers in any case with spaces around', ' ID , Name ,EMAIL\nA1,Asha Rao,\n', [[2, 'A1', null, {}]]],
    ['cells trimmed', 'id,name\n  A1  ,  Asha Rao  \n', [[2, 'A1', null, {}]]],
    ['Indic names', `id,name\nA1,${HINDI}\nA2,${TAMIL}\n`, [[2, 'A1', null, {}], [3, 'A2', null, {}]]],
    ['a 120-character name', `id,name\nA1,${NAME_120}\n`, [[2, 'A1', null, {}]]],
    ['blank rows skipped but counted', 'id,name\n\nA1,Asha Rao\n,\n ,  \nA2,Ravi Kumar\n', [[3, 'A1', null, {}], [6, 'A2', null, {}]]],
    ['a formula-looking value kept as plain text', 'id,name,link\nA1,Asha Rao,"=HYPERLINK(""http://evil.test"",""x"")"\n', [[2, 'A1', null, { link: '=HYPERLINK("http://evil.test","x")' }]]],
    ['ids compared case-sensitively', 'id,name\nA1,Asha Rao\na1,Ravi Kumar\n', [[2, 'A1', null, {}], [3, 'a1', null, {}]]],
    ['short rows padded: an empty optional cell', 'id,name,email,course\nA1,Asha Rao\n', [[2, 'A1', null, { course: '' }]]],
    ['ZWJ inside an Indic word is allowed', 'id,name\nA1,क्\u200Dष\n', [[2, 'A1', null, {}]]],
    ['no id column (the id is optional)', 'name,email\nAsha Rao,asha@example.test\nRavi Kumar,\n', [[2, null, 'asha@example.test', {}], [3, null, null, {}]]],
    ['a blank id', 'id,name\n,Asha Rao\nA2,Ravi Kumar\n', [[2, null, null, {}], [3, 'A2', null, {}]]],
    ['only a name column', `name\n${HINDI}\n${TAMIL}\n`, [[2, null, null, {}], [3, null, null, {}]]],
    [
      'header aliases, kept as fields under the header as written',
      'Full Name,E-mail,Roll No.\nAsha Rao,asha@example.test,R1\n',
      [[2, 'R1', 'asha@example.test', { 'Full Name': 'Asha Rao', 'E-mail': 'asha@example.test', 'Roll No.': 'R1' }]],
    ],
    ['more aliases: full_name, email address, roll number', 'full_name,Email Address,roll number\nAsha Rao,asha@example.test,R1\n', [[2, 'R1', 'asha@example.test', { full_name: 'Asha Rao', 'Email Address': 'asha@example.test', 'roll number': 'R1' }]]],
    ['the same name with different e-mails (two people)', 'name,email\nAsha Rao,asha1@example.test\nAsha Rao,asha2@example.test\n', [[2, null, 'asha1@example.test', {}], [3, null, 'asha2@example.test', {}]]],
    ['the same name with different ids (two people)', 'name,id\nAsha Rao,A1\nAsha Rao,A2\n', [[2, 'A1', null, {}], [3, 'A2', null, {}]]],
  ];
  it.each(cases)('imports %s', async (_label, file, expected) => {
    const p = await parseCsv(file);
    expect(p.errors).toEqual([]);
    expect(p.rows.map((r) => [r.rowNumber, r.externalId, r.email, r.fields])).toEqual(expected);
  });

  it('keeps names exactly, Indic and 120 characters included', async () => {
    const p = await parseCsv(`id,name\nA1,${HINDI}\nA2,${TAMIL}\nA3,${NAME_120}\n`);
    expect(p.rows.map((r) => r.fullName)).toEqual([HINDI, TAMIL, NAME_120]);
  });

  it('gives each row its identity: e-mail (lower-cased) first, else the id, else the name', async () => {
    const p = await parseCsv(`name,email,id\nAsha Rao,Asha.Rao@Example.TEST,A1\nRavi Kumar,,R2\n  Meena   S ,,\n${TAMIL},,\n`);
    expect(p.errors).toEqual([]);
    expect(p.rows.map((r) => r.identityKey)).toEqual(['e:asha.rao@example.test', 'i:R2', 'n:meena s', `n:${TAMIL.normalize('NFC')}`]);
  });

  it('reports the extra columns as written, for the layout check', async () => {
    const p = await parseCsv('id,Course Name,name,grade\nA1,Maths,Asha Rao,A\n');
    expect(p.columns).toEqual(['Course Name', 'grade']);
    expect(p.rows[0]!.fields).toEqual({ 'Course Name': 'Maths', grade: 'A' });
  });

  it('accepts exactly 10,000 rows', async () => {
    const body = Array.from({ length: 10_000 }, (_, i) => `R${i},Person ${i}`).join('\n');
    const p = await parseCsv(`id,name\n${body}\n`);
    expect(p.errors).toEqual([]);
    expect(p.rows).toHaveLength(10_000);
  });
});

describe('CSV: files refused, with every error and no rows', () => {
  const cases: Array<[string, string | Buffer, Array<[number, string | null, string]>]> = [
    ['a file that is not UTF-8', Buffer.from([...Buffer.from('id,name\nA1,Jos'), 0xe9, 0x0a]), [[1, null, 'NOT_UTF8']]],
    ['broken quoting (reports that row)', 'id,name\nA1,Asha Rao\nA2,"Ravi" Kumar\nA3,Meena\n', [[3, null, 'BROKEN_QUOTING']]],
    ['an unclosed quote (reports that row)', 'id,name\nA1,Asha Rao\nA2,"Ravi Kumar\nA3,Meena\n', [[3, null, 'BROKEN_QUOTING']]],
    ['an empty file', '', [[1, null, 'NO_HEADER']]],
    ['a blank first row', '\nid,name\nA1,Asha Rao\n', [[1, null, 'NO_HEADER']]],
    ['a header without rows', 'id,name\n\n,\n', [[2, null, 'NO_ROWS']]],
    ['no name column', 'id,email\nA1,a@example.test\n', [[1, 'name', 'MISSING_COLUMN']]],
    ['a column twice', 'id,name,Name\nA1,Asha,Rao\n', [[1, 'Name', 'DUPLICATE_COLUMN']]],
    ['a name column and an alias of it', 'name,Full Name\nAsha,Asha Rao\n', [[1, 'Full Name', 'DUPLICATE_COLUMN']]],
    ['an e-mail column and an alias of it', 'name,email,E-mail\nAsha,a@example.test,a@example.test\n', [[1, 'E-mail', 'DUPLICATE_COLUMN']]],
    ['a 121-character name', `id,name\nA1,${NAME_121}\n`, [[2, 'name', 'TOO_LONG']]],
    ['a 65-character id', `id,name\n${'x'.repeat(65)},Asha Rao\n`, [[2, 'id', 'TOO_LONG']]],
    ['a missing name', 'id,name\nA1,Asha Rao\nA2,\n', [[3, 'name', 'REQUIRED']]],
    ['duplicate ids (after trimming)', 'id,name\nA1,Asha Rao\nA2,Ravi Kumar\n A1 ,Meena\n', [[4, 'id', 'DUPLICATE_ID']]],
    ['duplicate ids even with different e-mails', 'id,name,email\nA1,Asha Rao,a@example.test\nA1,Ravi Kumar,r@example.test\n', [[3, 'id', 'DUPLICATE_ID']]],
    ['the same e-mail twice, in any case, even with different ids', 'name,email,id\nAsha Rao,asha@example.test,A1\nA. Rao, ASHA@Example.TEST ,A2\n', [[3, 'email', 'DUPLICATE_EMAIL']]],
    ['the same name twice with no e-mail or id (spacing and case aside)', 'Full Name,course\nAsha Rao,Maths\n asha   RAO ,Art\n', [[3, 'Full Name', 'DUPLICATE_NAME']]],
    ['a tab in a name', 'id,name\nA1,Asha\tRao\n', [[2, 'name', 'CONTROL_CHARACTER']]],
    ['a line break inside a quoted name', 'id,name\nA1,"Asha\nRao"\n', [[2, 'name', 'CONTROL_CHARACTER']]],
    ['a bidi override in a name', 'id,name\nA1,Asha \u202ERao\n', [[2, 'name', 'CONTROL_CHARACTER']]],
    ['a bad e-mail', 'id,name,email\nA1,Asha Rao,asha.example.test\nA2,Ravi Kumar,ravi@ex ample.test\n', [[2, 'email', 'INVALID_EMAIL'], [3, 'email', 'INVALID_EMAIL']]],
    ['a value under no header', 'id,name\nA1,Asha Rao,extra\n', [[2, null, 'UNNAMED_COLUMN']]],
    ['an over-long extra cell', `id,name,note\nA1,Asha Rao,${'n'.repeat(501)}\n`, [[2, 'note', 'TOO_LONG']]],
    ['an old .xls file', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), [[1, null, 'UNSUPPORTED_FILE']]],
  ];
  it.each(cases)('refuses %s', async (_label, file, expected) => {
    const p = await parseCsv(file);
    expect(codes(p)).toEqual(expected);
    expect(p.rows).toEqual([]);
  });

  it('reports every bad row, not just the first, with the row numbers the sheet shows', async () => {
    const p = await parseCsv(`id,name,email\n\nA1,${NAME_121},x\n,,r@example.test\nA1,Meena,m@example.test\nA6,Ravi,R@example.test\n`);
    expect(codes(p)).toEqual([
      [3, 'name', 'TOO_LONG'],
      [3, 'email', 'INVALID_EMAIL'],
      [4, 'name', 'REQUIRED'],
      [5, 'id', 'DUPLICATE_ID'],
    ]);
    // Row 6 repeats row 4's e-mail, but row 4 is already wrong: only valid rows claim an identity.
    expect(p.errors.every((e) => typeof e.message === 'string' && e.message.length > 0)).toBe(true);
  });

  it('refuses 10,001 rows with one error naming the first row over the limit', async () => {
    const body = Array.from({ length: 10_001 }, (_, i) => `R${i},Person ${i}`).join('\n');
    const p = await parseCsv(`id,name\n${body}\n`);
    expect(codes(p)).toEqual([[10_002, null, 'TOO_MANY_ROWS']]);
  });

  it('names both rows of a duplicate: the error sits on the later row and its message names the earlier one', async () => {
    const p = await parseCsv('name,email\nAsha Rao,asha@example.test\nRavi Kumar,\nA. Rao,asha@example.test\n');
    expect(p.errors).toEqual([{ row: 4, column: 'email', code: 'DUPLICATE_EMAIL', message: 'the same e-mail address as row 2' }]);
    const n = await parseCsv('name\nAsha Rao\nAsha Rao\n');
    expect(n.errors[0]!.message).toMatch(/^the same name as row 2, .*add an e-mail or id column$/);
  });

  it('reports no columns when the header could not be read, so the layout check stays quiet', async () => {
    expect((await parseCsv(Buffer.from([0x69, 0x64, 0xe9]))).columns).toBeNull();
    expect((await parseCsv('id,name\nA1,"x" y\n')).columns).toBeNull();
    expect((await parseCsv('id,name,course\n\n')).columns).toEqual(['course']);
  });

  it('refuses a file named .xlsx that is not a workbook', async () => {
    const p = await parseSheet(csv('id,name\nA1,Asha Rao\n'), 'recipients.xlsx');
    expect(codes(p)).toEqual([[1, null, 'UNSUPPORTED_FILE']]);
  });
});

describe('XLSX', () => {
  const parseX = (buf: Buffer) => parseSheet(buf, 'recipients.xlsx');

  it('imports the first sheet: numbers become text, blank rows keep their numbers', async () => {
    for (const deflate of [false, true]) {
      const p = await parseX(buildXlsx([['ID', 'Name', 'Email', 'score'], [1001, HINDI, 'priya@example.test', 91.5], [], ['A2', TAMIL, null, null]], { deflate }));
      expect(p.errors).toEqual([]);
      expect(p.rows).toEqual([
        { rowNumber: 2, externalId: '1001', fullName: HINDI, email: 'priya@example.test', identityKey: 'e:priya@example.test', fields: { score: '91.5' } },
        { rowNumber: 4, externalId: 'A2', fullName: TAMIL, email: null, identityKey: 'i:A2', fields: { score: '' } },
      ]);
    }
  });

  it('reports error rows with sheet row numbers', async () => {
    const p = await parseX(buildXlsx([['id', 'name'], ['A1', NAME_121], [], ['A1', 'Ravi Kumar'], ['A5', null], [null, 'Meena']]));
    expect(codes(p)).toEqual([
      [2, 'name', 'TOO_LONG'],
      [4, 'id', 'DUPLICATE_ID'],
      [5, 'name', 'REQUIRED'],
    ]);
  });

  it('refuses a truncated workbook', async () => {
    const good = buildXlsx([['id', 'name'], ['A1', 'Asha Rao']]);
    const p = await parseX(Buffer.concat([good.subarray(0, 200), Buffer.alloc(100)]));
    expect(codes(p)).toEqual([[1, null, 'UNREADABLE_FILE']]);
  });

  it('refuses a well-formed zip that is not a workbook (the reader throws; the error becomes a row error)', async () => {
    const x = buildXlsx([['id', 'name'], ['A1', 'Asha Rao']]);
    // Rename the workbook part everywhere (same length), so the zip is valid but has no workbook.
    const from = Buffer.from('xl/workbook.xml');
    const to = Buffer.from('xl/workbook.xmz');
    for (let i = x.indexOf(from); i >= 0; i = x.indexOf(from, i + 1)) to.copy(x, i);
    expect(codes(await parseX(x))).toEqual([[1, null, 'UNREADABLE_FILE']]);
  });

  it('refuses a workbook that unpacks to more than 50 MB (zip bomb), before reading it', async () => {
    const bomb = buildXlsx([['id', 'name'], ['A1', 'Asha Rao']], { deflate: true, padSheetBytes: 51 * 1024 * 1024 });
    expect(bomb.length).toBeLessThan(5 * 1024 * 1024);
    const p = await parseX(bomb);
    expect(codes(p)).toEqual([[1, null, 'UNREADABLE_FILE']]);
  });

  it('refuses a workbook with an entry the second entry count hides (the reader counts it, the guard must too)', async () => {
    const x = buildXlsx([['id', 'name'], ['A1', 'Asha Rao']], { deflate: true, extra: [['xl/hidden.xml', Buffer.alloc(51 * 1024 * 1024, 0x20)]] });
    const eocd = x.length - 22;
    x.writeUInt16LE(x.readUInt16LE(eocd + 10) - 1, eocd + 10); // "5 entries" at +10, 6 at +8
    expect(codes(await parseX(x))).toEqual([[1, null, 'UNREADABLE_FILE']]);
  });
});

describe('pasted text', () => {
  it('follows the CSV rules: header, trimming, Indic names, identity, every error', async () => {
    const ok = parsePasted(`name,email\r\n  ${HINDI} ,priya@example.test\r\n\r\n${TAMIL},\r\n`);
    expect(ok.errors).toEqual([]);
    expect(ok.rows.map((r) => [r.rowNumber, r.fullName, r.identityKey])).toEqual([
      [2, HINDI, 'e:priya@example.test'],
      [4, TAMIL, `n:${TAMIL.normalize('NFC')}`],
    ]);
    const bad = parsePasted('name,email\nAsha Rao,asha.example.test\nRavi\tKumar,\n');
    expect(codes(bad)).toEqual([
      [2, 'email', 'INVALID_EMAIL'],
      [3, 'name', 'CONTROL_CHARACTER'],
    ]);
    expect(bad.rows).toEqual([]);
  });

  it('is always read as text, never sniffed as a workbook', () => {
    // A paste starting with the zip signature is CSV with a control character in its header, not an unreadable .xlsx.
    expect(codes(parsePasted('PK\u0003\u0004,name\nx,Asha Rao\n'))).toEqual([[1, 'PK\u0003\u0004', 'CONTROL_CHARACTER']]);
  });
});

describe('layout columns', () => {
  const layout = (...keys: string[]): TemplateLayout => ({
    version: 1,
    showVerifyDomain: true,
    fields: [
      ...keys.map((key) => ({ key, kind: 'text' as const, x: 0, y: 0, width: 100, align: 'left' as const, fontSize: 12, color: '#000000', font: 'sans' as const })),
      { key: 'qr', kind: 'qr', x: 0, y: 0, size: 50 },
    ],
  });

  it('passes when every fields.<column> the layout prints is in the sheet', () => {
    expect(layoutColumnErrors(layout('recipient.full_name', 'fields.course', 'fields.grade'), ['course', 'grade'])).toEqual([]);
  });

  it('names each missing column once, with a hint when only the case differs', () => {
    const errs = layoutColumnErrors(layout('fields.course', 'fields.course', 'fields.grade'), ['Course']);
    expect(errs.map((e) => [e.row, e.column, e.code])).toEqual([
      [1, 'course', 'MISSING_LAYOUT_COLUMN'],
      [1, 'grade', 'MISSING_LAYOUT_COLUMN'],
    ]);
    expect(errs[0]!.message).toContain('"Course"');
  });
});

// P3: what the eligibility rules read from a parsed sheet.
describe('headers and cells for the rule check (P3)', () => {
  it('lists every named header as written, name, e-mail and id included, even when rows have errors', async () => {
    expect((await parseCsv('Name,EMAIL,Roll No.,attendance,\nAsha,asha@example.test,R1,80,\n')).headers).toEqual(['Name', 'EMAIL', 'Roll No.', 'attendance']);
    expect((await parseCsv('name,attendance\n,80\n')).headers).toEqual(['name', 'attendance']);
    expect((await parseCsv(Buffer.from([0x69, 0x64, 0xe9]))).headers).toBeNull();
  });

  it('cellOf reads extra columns, and the plain name, e-mail and id columns by their header', async () => {
    const p = await parseCsv('Name,EMAIL,id,attendance\nAsha,asha@example.test,A1,80\nRavi,,,\n');
    expect(p.errors).toEqual([]);
    const [asha, ravi] = p.rows;
    expect(['Name', 'EMAIL', 'id', 'attendance'].map((c) => cellOf(asha!, c))).toEqual(['Asha', 'asha@example.test', 'A1', '80']);
    expect(['EMAIL', 'id', 'attendance'].map((c) => cellOf(ravi!, c))).toEqual(['', '', '']);
    const alias = (await parseCsv('Full Name,Roll No.\nAsha,R1\n')).rows[0]!; // aliases are fields too
    expect([cellOf(alias, 'Full Name'), cellOf(alias, 'Roll No.')]).toEqual(['Asha', 'R1']);
  });

  it('headers named like Object.prototype keys are plain fields, not aliases or lost', async () => {
    const p = await parseCsv('name,constructor,__proto__,toString\nAsha,a,b,c\n');
    expect(p.errors).toEqual([]);
    expect(p.columns).toEqual(['constructor', '__proto__', 'toString']);
    expect(Object.entries(p.rows[0]!.fields)).toEqual([['constructor', 'a'], ['__proto__', 'b'], ['toString', 'c']]);
    expect(['constructor', '__proto__', 'toString'].map((c) => cellOf(p.rows[0]!, c))).toEqual(['a', 'b', 'c']);
    // Two different columns, never "the same column twice" (as a prototype lookup would make them).
    const two = await parseCsv('name,constructor,Constructor\nAsha,a,b\n');
    expect([two.errors, two.columns]).toEqual([[], ['constructor', 'Constructor']]);
  });
});
