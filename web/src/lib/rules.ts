// Event eligibility rules (CONTRACT.md Phase 2 "P3 Rules"): every rule must pass. This module drives the
// rules editor and its preview against pasted sample rows. The server evaluates again on upload and its
// answer is the one that counts; the preview says so. Numbers are strict as on the server (DIVA
// DEC-008): digits, an optional minus and at most 2 decimals; no %, no commas, no spaces inside. The
// wording and the exact column match mirror server/src/modules/batches/rules.ts (P3).

export const RULE_OPS = ['gte', 'gt', 'lte', 'lt', 'eq', 'neq', 'not_empty', 'one_of'] as const;
export type RuleOp = (typeof RULE_OPS)[number];
export type Rule = { column: string; op: RuleOp; value: number | string | string[] | null };

export const NUMERIC_OPS: readonly RuleOp[] = ['gte', 'gt', 'lte', 'lt'];
export const OP_WORDS: Record<RuleOp, string> = {
  gte: 'is at least',
  gt: 'is more than',
  lte: 'is at most',
  lt: 'is less than',
  eq: 'is',
  neq: 'is not',
  not_empty: 'is filled in',
  one_of: 'is one of',
};
export const RULES_MAX = 20;

// Mirrors server/src/modules/batches/rules.ts (P3, read 2026-12-10): at most 9 digits before the point.
const STRICT_NUMBER = /^-?\d{1,9}(\.\d{1,2})?$/;
export const NOT_A_NUMBER = 'must be a number with at most 2 decimals, without a % sign';

/** A strict number, or null ("62%", "1,000", "7.125", "" are not numbers). */
export function strictNumber(text: string): number | null {
  const t = text.trim();
  return STRICT_NUMBER.test(t) ? Number(t) : null;
}

/** Column names are trimmed and must match exactly, case included, as on the server. */
export const columnKey = (c: string) => c.trim();

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const quoted = (s: string) => `"${s}"`;

/** "attendance is at least 75". */
export function describeRule(r: Rule): string {
  if (r.op === 'not_empty') return `${r.column} ${OP_WORDS[r.op]}`;
  const v = Array.isArray(r.value) ? r.value.join(', ') : String(r.value ?? '');
  return `${r.column} ${OP_WORDS[r.op]} ${v}`;
}

/**
 * A cell that is not a strict number under a number rule: on the server that is a row error, so the
 * whole upload is refused (not a reason to leave the person out).
 */
export function cellError(rule: Rule, raw: string | undefined): string | null {
  const v = (raw ?? '').trim();
  return NUMERIC_OPS.includes(rule.op) && v !== '' && strictNumber(v) === null ? `${rule.column} ${quoted(v)} ${NOT_A_NUMBER}` : null;
}

/** Why one row fails one rule, in the server's words ("attendance 62 is below 75"), or null when it passes. */
export function failReason(rule: Rule, raw: string | undefined): string | null {
  const v = (raw ?? '').trim();
  const c = rule.column;
  if (v === '') return `${c} is empty`; // every operator, as on the server
  if (rule.op === 'not_empty') return null;
  if (NUMERIC_OPS.includes(rule.op)) {
    const n = strictNumber(v);
    if (n === null) return null; // a row error, not a reason: see cellError
    const x = Number(rule.value);
    if (rule.op === 'gte') return n >= x ? null : `${c} ${v} is below ${rule.value}`;
    if (rule.op === 'gt') return n > x ? null : `${c} ${v} is not above ${rule.value}`;
    if (rule.op === 'lte') return n <= x ? null : `${c} ${v} is above ${rule.value}`;
    return n < x ? null : `${c} ${v} is not below ${rule.value}`;
  }
  if (rule.op === 'one_of') {
    const list = Array.isArray(rule.value) ? rule.value : [];
    return list.some((x) => sameText(v, x)) ? null : `${c} ${quoted(v)} is not one of ${list.map(quoted).join(', ')}`;
  }
  const x = String(rule.value ?? '');
  if (rule.op === 'eq') return sameText(v, x) ? null : `${c} ${quoted(v)} is not ${quoted(x)}`;
  return sameText(v, x) ? `${c} is ${quoted(v)}, which is excluded` : null; // neq
}

/** Every reason a row fails (empty = eligible). `row` keys are the sheet's header names. */
export function evaluate(rules: readonly Rule[], row: Record<string, string>): string[] {
  return rules.map((r) => failReason(r, row[columnKey(r.column)])).filter((x): x is string => x !== null);
}

/** Row errors the upload would be refused for. */
export function rowErrors(rules: readonly Rule[], row: Record<string, string>): string[] {
  return rules.map((r) => cellError(r, row[columnKey(r.column)])).filter((x): x is string => x !== null);
}

/** Rule columns the sheet doesn't have (the server refuses such an upload with 422). */
export function missingColumns(rules: readonly Rule[], header: readonly string[]): string[] {
  const have = new Set(header.map(columnKey));
  return [...new Set(rules.map((r) => r.column.trim()).filter((c) => !have.has(columnKey(c))))];
}

/** "Attendance" in the sheet for an "attendance" rule: names must match exactly. */
export function nearColumn(column: string, header: readonly string[]): string | null {
  return header.find((h) => h.trim().toLowerCase() === column.trim().toLowerCase() && h.trim() !== column.trim()) ?? null;
}

// ---------- the editor's text form ----------

/** What the editor holds per row: the value is always text until it is saved. */
export type RuleDraft = { column: string; op: RuleOp; value: string };

export function toDraft(r: Rule): RuleDraft {
  const value = r.value === null || r.value === undefined ? '' : Array.isArray(r.value) ? r.value.join(', ') : String(r.value);
  return { column: r.column, op: r.op, value };
}

/** The problem with one draft row, or null. */
export function draftError(d: RuleDraft): { field: 'column' | 'value'; message: string } | null {
  if (!d.column.trim()) return { field: 'column', message: 'Enter the column name, as in the sheet header' };
  if (d.op === 'not_empty') return null;
  if (!d.value.trim()) return { field: 'value', message: d.op === 'one_of' ? 'Enter the allowed values, separated by commas' : 'Enter the value to compare with' };
  if (NUMERIC_OPS.includes(d.op) && strictNumber(d.value) === null)
    return { field: 'value', message: 'Enter a number like 75 or 7.5 (at most 2 decimals, no % sign)' };
  return null;
}

/** Draft → rule for saving. Call only when draftError is null. */
export function fromDraft(d: RuleDraft): Rule {
  const column = d.column.trim();
  if (d.op === 'not_empty') return { column, op: d.op, value: null };
  if (NUMERIC_OPS.includes(d.op)) return { column, op: d.op, value: strictNumber(d.value) };
  if (d.op === 'one_of') return { column, op: d.op, value: d.value.split(',').map((s) => s.trim()).filter(Boolean) };
  return { column, op: d.op, value: d.value.trim() };
}

export const sameRules = (a: readonly Rule[], b: readonly Rule[]) => JSON.stringify(a) === JSON.stringify(b);

// ---------- pasted sample rows ----------

export type Sample = { header: string[]; rows: { row: number; cells: Record<string, string> }[] };

/** The header line's delimiter: tab, semicolon or comma, whichever it has most of (comma when none). */
export function detectDelimiter(headerLine: string): ',' | '\t' | ';' {
  const count = (d: string) => headerLine.split(d).length - 1;
  const best = (['\t', ';', ','] as const).toSorted((a, b) => count(b) - count(a))[0] ?? ',';
  return count(best) > 0 ? best : ',';
}

/** Splits one line, honouring double quotes ("Nair, Meera"). */
function splitLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** Pasted text → header + rows. Row numbers count lines, and row 1 is the header (as on the server). */
export function parseSample(text: string): Sample {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return { header: [], rows: [] };
  const head = lines[first] ?? '';
  const delim = detectDelimiter(head);
  const header = splitLine(head, delim).map(columnKey);
  const rows: Sample['rows'] = [];
  lines.slice(first + 1).forEach((line, i) => {
    if (!line.trim()) return;
    const cells = splitLine(line, delim);
    const rec: Record<string, string> = {};
    header.forEach((h, j) => {
      if (h) rec[h] = cells[j] ?? '';
    });
    rows.push({ row: first + i + 2, cells: rec });
  });
  return { header, rows };
}

export type PreviewRow = { row: number; label: string; reasons: string[]; errors: string[] };
export type Preview = { missing: string[]; rows: PreviewRow[]; eligible: number; refused: number };

/** The preview table: each row's name (or its row number) and why it fails, if it does. */
export function previewRules(rules: readonly Rule[], sample: Sample): Preview {
  const missing = missingColumns(rules, sample.header);
  if (missing.length) return { missing, rows: [], eligible: 0, refused: 0 };
  const nameKey = sample.header.find((h) => h.toLowerCase() === 'name');
  const rows = sample.rows.map((r) => ({
    row: r.row,
    label: (nameKey && r.cells[nameKey]) || `Row ${r.row}`,
    reasons: evaluate(rules, r.cells),
    errors: rowErrors(rules, r.cells),
  }));
  return { missing, rows, eligible: rows.filter((r) => r.reasons.length === 0 && r.errors.length === 0).length, refused: rows.filter((r) => r.errors.length > 0).length };
}
