// Recipient sheet parsing (CSV or XLSX), ported from DIVA's strict CSV parser (DEC-008 there):
// UTF-8 only, header row required, blank rows skipped but still counted, every error reported,
// and either every row is good or nothing is returned, so the caller can't save part of a sheet.
// General model (DEC-014): only `name` is required; `email` and `id` are optional, and each row's
// identity (identityKey: e-mail, else id, else name) must be unique within the sheet.
import { CsvError, parse } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/universal-single-thread';
import type { TemplateLayout } from '../../contracts.js';
import { identityKey } from '../../identity.js';

export type RowError = { row: number; column: string | null; code: string; message: string };
export type SheetRow = {
  rowNumber: number;
  externalId: string | null;
  fullName: string;
  email: string | null;
  identityKey: string;
  fields: Record<string, string>;
};
/**
 * `columns`: the extra (field) columns as written in the header, even when rows have errors; null when the header couldn't be read.
 * `headers`: every named column as written (name, e-mail and id included), for the eligibility-rule check; null as for columns.
 */
export type ParsedSheet = { columns: string[] | null; headers: string[] | null; rows: SheetRow[]; errors: RowError[] };

export const MAX_ROWS = 10_000;
export const MAX_ID = 64;
export const MAX_NAME = 120;
export const MAX_FIELD = 500; // shortcut: one cap for every extra column; per-column limits if a layout needs them
const MAX_EMAIL = 254;
const MAX_UNZIPPED = 50 * 1024 * 1024; // an .xlsx under the 5 MB upload cap must not inflate past this

// Control characters, plus the bidi overrides/isolates that can make printed text read differently
// from what was typed. ZWJ/ZWNJ stay allowed: Indic scripts need them.
const CONTROL = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const chars = (s: string) => [...s].length; // code points, the same as Postgres length()

const fileError = (code: string, message: string): ParsedSheet => ({ columns: null, headers: null, rows: [], errors: [{ row: 1, column: null, code, message }] });

/** Reads the upload as a table of trimmed strings. Type is decided by the first bytes, then the file name. */
async function readTable(file: Buffer, fileName: string): Promise<string[][] | ParsedSheet> {
  const isZip = file.length >= 4 && file.readUInt32LE(0) === 0x04034b50;
  const isOle = file.length >= 4 && file.readUInt32BE(0) === 0xd0cf11e0;
  if (isOle) return fileError('UNSUPPORTED_FILE', 'old .xls files are not supported; save the sheet as .xlsx or "CSV UTF-8"');
  if (isZip) {
    if (!unzippedSizeWithin(file, MAX_UNZIPPED)) return fileError('UNREADABLE_FILE', 'the .xlsx file could not be read, or it unpacks to more than 50 MB');
    try {
      const data = await readSheet(file); // first sheet
      return data.map((row) => row.map(cellText));
    } catch {
      return fileError('UNREADABLE_FILE', 'the .xlsx file could not be read; open it in a spreadsheet app and save it again');
    }
  }
  if (/\.xlsx?$/i.test(fileName)) return fileError('UNSUPPORTED_FILE', 'the file is named .xlsx but is not an Excel workbook');
  return readCsv(file);
}

function readCsv(file: Buffer): string[][] | ParsedSheet {
  let content: string;
  try {
    // fatal: another encoding would put garbled names on certificates. A BOM is stripped.
    content = new TextDecoder('utf-8', { fatal: true }).decode(file);
  } catch {
    return fileError('NOT_UTF8', 'the file is not UTF-8 text; save it as "CSV UTF-8"');
  }
  try {
    // Empty lines come back as [''] records, so record i is always sheet row i + 1.
    // A tab paste may carry a bare " inside a cell (12" ruler) that the spreadsheet app did not quote
    // (not checked against every app): kept as text there. Comma files keep the strict quoting rule.
    const delimiter = detectDelimiter(content);
    return parse(content, { delimiter, relax_quotes: delimiter === '\t', relax_column_count: true, record_delimiter: ['\r\n', '\n', '\r'] }) as string[][];
  } catch (err) {
    if (!(err instanceof CsvError)) throw err;
    // Broken quoting: the rest of the file can't be read reliably, so only this row is reported.
    const before = typeof err.records === 'number' ? err.records : 0;
    return { columns: null, headers: null, rows: [], errors: [{ row: before + 1, column: null, code: 'BROKEN_QUOTING', message: 'broken quoting: a " is unmatched or in the wrong place' }] };
  }
}

const DELIMITERS = [',', '\t', ';'] as const;
/**
 * The delimiter of CSV text: whichever of comma, tab or semicolon appears most often in the header row,
 * outside quotes (a tie or none: comma). Rows copied from Excel or Google Sheets are tab-separated, and a
 * cell such as "Rao, Asha" is not quoted there; "CSV" saved by Excel in many European locales uses ";".
 */
export function detectDelimiter(text: string): (typeof DELIMITERS)[number] {
  const counts = [0, 0, 0];
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (ch === '\n' || ch === '\r') break;
    else {
      const i = DELIMITERS.indexOf(ch as (typeof DELIMITERS)[number]);
      if (i >= 0) counts[i]!++;
    }
  }
  const best = counts.indexOf(Math.max(...counts));
  return DELIMITERS[best]!; // indexOf finds the first maximum: comma wins a tie
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10); // shortcut: date cells become YYYY-MM-DD; keep the sheet's display format if asked
  return String(v);
}

/**
 * Zip-bomb guard for .xlsx. The reader (fflate 0.8 unzipSync) allocates exactly the size the central
 * directory claims for each entry and never grows it, so capping the claimed sizes caps its memory.
 * This walks the directory the same way fflate does and refuses whatever it would read differently.
 */
function unzippedSizeWithin(buf: Buffer, limit: number): boolean {
  try {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_558); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    // fflate takes the entry count from +8 and follows a zip64 locator: refuse both kinds of mismatch.
    if (eocd < 0 || (eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50)) return false;
    const count = buf.readUInt16LE(eocd + 8);
    if (count !== buf.readUInt16LE(eocd + 10)) return false;
    let p = buf.readUInt32LE(eocd + 16);
    let total = 0;
    for (let k = 0; k < count; k++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) return false;
      const csize = buf.readUInt32LE(p + 20);
      const usize = buf.readUInt32LE(p + 24);
      if (csize === 0xffffffff || buf.readUInt32LE(p + 42) === 0xffffffff) return false; // zip64 entry
      total += usize;
      if (total > limit) return false;
      p += 46 + buf.readUInt16LE(p + 28) + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
    return true;
  } catch {
    return false; // a directory that points outside the file
  }
}

/**
 * Header names (any case; spaces, "_" and "-" alike; a trailing "." ignored) read as the recipient's
 * name, e-mail or id. An alias (any name but the plain one) is also kept in `fields` under the header
 * as written, so a layout can still print e.g. `fields.Roll No`.
 */
const HEADER_ALIASES: Record<string, 'id' | 'name' | 'email'> = {
  name: 'name',
  'full name': 'name',
  fullname: 'name',
  email: 'email',
  'e mail': 'email',
  'email address': 'email',
  'e mail address': 'email',
  id: 'id',
  'roll no': 'id',
  'roll number': 'id',
};
const headerKey = (h: string) => h.toLowerCase().replace(/[\s_-]+/gu, ' ').replace(/\.$/u, '').trim();
/** Own keys only: a header such as "constructor" must not find Object.prototype.constructor. */
const aliasOf = (h: string) => {
  const k = headerKey(h);
  return Object.hasOwn(HEADER_ALIASES, k) ? HEADER_ALIASES[k]! : null;
};

/** A repeated identity, by its kind (identity.ts prefixes). A repeated id is reported as DUPLICATE_ID instead. */
const DUPLICATE: Record<string, { code: string; column: 'email' | 'name'; text: (row: number) => string }> = {
  e: { code: 'DUPLICATE_EMAIL', column: 'email', text: (r) => `the same e-mail address as row ${r}` },
  n: {
    code: 'DUPLICATE_NAME',
    column: 'name',
    text: (r) => `the same name as row ${r}, and neither row has an e-mail address or id; if they are two people, add an e-mail or id column`,
  },
};

/** Row numbers are 1-based sheet rows; the header is row 1. */
export async function parseSheet(file: Buffer, fileName: string): Promise<ParsedSheet> {
  return parseTable(await readTable(file, fileName));
}

/** Pasted CSV text: the same rules as an uploaded CSV file, without the file-type check. */
export function parsePasted(text: string): ParsedSheet {
  return parseCsv(Buffer.from(text, 'utf8'));
}

/** CSV bytes known to be CSV (a paste, a Google Sheets link): never sniffed as a workbook. */
export function parseCsv(bytes: Buffer): ParsedSheet {
  return parseTable(readCsv(bytes));
}

/** The trimmed cell of `column` (a header as written) in a parsed row; '' when blank. */
export function cellOf(row: SheetRow, column: string): string {
  if (Object.hasOwn(row.fields, column)) return row.fields[column]!;
  const role = aliasOf(column);
  return role === 'name' ? row.fullName : role === 'email' ? (row.email ?? '') : role === 'id' ? (row.externalId ?? '') : '';
}

function parseTable(table: string[][] | ParsedSheet): ParsedSheet {
  if (!Array.isArray(table)) return table;

  const header = (table[0] ?? []).map((h) => h.trim());
  if (header.every((h) => h === '')) return fileError('NO_HEADER', 'row 1 must be the header row, with at least a name column');

  // Header: name, email and id by name or alias; every other named column becomes a field.
  const errors: RowError[] = [];
  const role: Array<'id' | 'name' | 'email' | null> = [];
  const asField: boolean[] = [];
  const seen = new Set<string>();
  header.forEach((h, i) => {
    const r = h === '' ? null : aliasOf(h);
    role.push(r);
    asField.push(h !== '' && (r === null || h.toLowerCase() !== r));
    if (h === '') return;
    const key = r ?? `field:${h}`;
    if (CONTROL.test(h)) errors.push({ row: 1, column: h, code: 'CONTROL_CHARACTER', message: `the header of column ${i + 1} contains a line break, tab or other control character` });
    if (seen.has(key)) errors.push({ row: 1, column: h, code: 'DUPLICATE_COLUMN', message: r ? `more than one column holds the recipient's ${r === 'id' ? 'id' : r === 'name' ? 'name' : 'e-mail'} ("${h}")` : `the column "${h}" appears more than once` });
    seen.add(key);
  });
  if (!seen.has('name')) errors.push({ row: 1, column: 'name', code: 'MISSING_COLUMN', message: 'the header row has no "name" column' });
  const columns = [...new Set(header.filter((_, i) => asField[i]))];
  const headers = [...new Set(header.filter((h) => h !== ''))];
  if (errors.length > 0) return { columns, headers, rows: [], errors };

  const idAt = role.indexOf('id');
  // Short rows are padded to the header; cells past it are kept to report values without a header.
  const body = table.slice(1).map((record, i) => ({ rowNumber: i + 2, cells: record.map((v) => v.trim()) }));
  // Spreadsheets often export blank lines or ",,,,". They are skipped but keep their row numbers.
  const filled = body.filter((r) => r.cells.some((v) => v !== ''));
  if (filled.length === 0) return { columns, headers, rows: [], errors: [{ row: 2, column: null, code: 'NO_ROWS', message: 'the sheet has no recipient rows' }] };
  if (filled.length > MAX_ROWS) {
    const row = filled[MAX_ROWS]!.rowNumber;
    return { columns, headers, rows: [], errors: [{ row, column: null, code: 'TOO_MANY_ROWS', message: `a batch holds at most ${MAX_ROWS.toLocaleString('en-US')} recipients; split the sheet` }] };
  }

  const rows: SheetRow[] = [];
  const firstRowOfId = new Map<string, number>();
  const firstRowOfIdentity = new Map<string, number>();
  for (const { rowNumber: row, cells } of filled) {
    const before = errors.length;
    const out: SheetRow = { rowNumber: row, externalId: null, fullName: '', email: null, identityKey: '', fields: {} };
    cells.forEach((v, i) => {
      if (v !== '' && !header[i]) errors.push({ row, column: null, code: 'UNNAMED_COLUMN', message: `column ${i + 1} has a value but no header` });
    });
    header.forEach((column, i) => {
      if (column === '') return;
      const r = role[i];
      const v = cells[i] ?? '';
      const err = (code: string, message: string) => void errors.push({ row, column, code, message });
      if (CONTROL.test(v)) return err('CONTROL_CHARACTER', 'must not contain line breaks, tabs or other control characters');
      if (r === 'id') {
        if (v !== '' && chars(v) > MAX_ID) return err('TOO_LONG', `must be at most ${MAX_ID} characters`);
        out.externalId = v === '' ? null : v;
      } else if (r === 'name') {
        if (v === '') return err('REQUIRED', 'is required');
        if (chars(v) > MAX_NAME) return err('TOO_LONG', `must be at most ${MAX_NAME} characters`);
        out.fullName = v;
      } else if (r === 'email') {
        if (v === '') return;
        if (v.length > MAX_EMAIL || !EMAIL.test(v)) return err('INVALID_EMAIL', 'does not look like an e-mail address');
        out.email = v;
      } else if (chars(v) > MAX_FIELD) {
        return err('TOO_LONG', `must be at most ${MAX_FIELD} characters`);
      }
      // Stored as typed: "=HYPERLINK(...)" stays plain text. defineProperty: a header named "__proto__" is a field like any other.
      if (asField[i]) Object.defineProperty(out.fields, column, { value: v, enumerable: true, writable: true, configurable: true });
    });
    // Ids are trimmed and compared case-sensitively; checked even when other cells of the row are wrong.
    const id = idAt >= 0 ? (cells[idAt] ?? '') : '';
    const firstId = firstRowOfId.get(id);
    if (id !== '' && firstId !== undefined) errors.push({ row, column: header[idAt]!, code: 'DUPLICATE_ID', message: `the same id as row ${firstId}` });
    else if (id !== '') firstRowOfId.set(id, row);
    if (errors.length > before) continue;

    // Same person twice (by e-mail, or by name when there is neither e-mail nor id).
    out.identityKey = identityKey(out);
    const first = firstRowOfIdentity.get(out.identityKey);
    const dup = DUPLICATE[out.identityKey[0]!];
    if (first !== undefined && dup) {
      errors.push({ row, column: header[role.indexOf(dup.column)]!, code: dup.code, message: dup.text(first) });
      continue;
    }
    firstRowOfIdentity.set(out.identityKey, row);
    rows.push(out);
  }
  return errors.length > 0 ? { columns, headers, rows: [], errors } : { columns, headers, rows, errors };
}

/** Every `fields.<column>` the layout prints must be a column of the sheet (names must match exactly). */
export function layoutColumnErrors(layout: TemplateLayout, columns: string[]): RowError[] {
  const needed = [...new Set(layout.fields.map((f) => f.key).filter((k) => k.startsWith('fields.')).map((k) => k.slice('fields.'.length)))];
  return needed
    .filter((c) => !columns.includes(c))
    .map((c) => {
      const near = columns.find((x) => x.toLowerCase() === c.toLowerCase());
      const hint = near ? `; the sheet has "${near}", but names must match exactly` : '';
      return { row: 1, column: c, code: 'MISSING_LAYOUT_COLUMN', message: `the template prints the column "${c}", which the sheet does not have${hint}` };
    });
}
