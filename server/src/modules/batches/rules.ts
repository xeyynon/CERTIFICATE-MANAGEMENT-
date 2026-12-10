// P3: eligibility rules (MD/sessions/phase2/CONTRACT.md "P3 Rules, presets, sources").
// A rule set is a list of { column, op, value }; a recipient is eligible when every rule passes.
// Numbers are strict, as in DIVA's DEC-008: at most 2 decimals, no % sign, compared exactly in hundredths,
// so no borderline value can round its way to eligible.
import { z } from 'zod';

/** No control characters and no bidi overrides/isolates (the same rule as the rest of the module's text). */
export const NO_CONTROL = /^[^\p{Cc}\u202A-\u202E\u2066-\u2069]*$/u;

export const NUMBER_OPS = ['gte', 'gt', 'lte', 'lt'] as const;
export const RULE_OPS = [...NUMBER_OPS, 'eq', 'neq', 'not_empty', 'one_of'] as const;
export const MAX_RULES = 20;

const STRICT_NUMBER = /^(-?)(\d{1,9})(?:\.(\d{1,2}))?$/;
/** "62.5" → 6250; anything that is not a plain number with at most 2 decimals (and at most 9 digits before the point) → null. */
export function hundredths(s: string): number | null {
  const m = STRICT_NUMBER.exec(s);
  if (!m) return null;
  const n = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] === '-' ? -n : n;
}

const column = z.string().trim().min(1).max(200).regex(NO_CONTROL, 'must not contain control characters');
const word = z.string().trim().min(1).max(200).regex(NO_CONTROL, 'must not contain control characters');
// The rule's own number follows the same strictness as the cells it is compared with.
const number = z.number().refine((v) => hundredths(String(v)) !== null, 'must be a number with at most 2 decimals');

export const Rule = z.discriminatedUnion('op', [
  z.strictObject({ column, op: z.enum(NUMBER_OPS), value: number }),
  z.strictObject({ column, op: z.enum(['eq', 'neq']), value: word }),
  // The web editor may send value: null or '' for not_empty; it is stored as null.
  z.strictObject({ column, op: z.literal('not_empty'), value: z.union([z.null(), z.literal('')]).optional().transform(() => null) }),
  z.strictObject({ column, op: z.literal('one_of'), value: z.array(word).min(1).max(100) }),
]);
export type Rule = z.infer<typeof Rule>;
export const Rules = z.array(Rule).max(MAX_RULES);

export type RuleRowError = { column: string; code: 'NOT_A_NUMBER'; message: string };
export type Evaluation = { reasons: string[]; errors: RuleRowError[] };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const quoted = (s: string) => `"${s}"`;

/**
 * Checks one recipient. `cell(column)` gives the trimmed cell text. A failed rule gives a readable reason
 * ("attendance 62 is below 75"); a cell that is not a strict number under a number rule is a row error
 * (the sheet needs fixing), never a pass. Text is compared ignoring case.
 */
export function evaluate(rules: Rule[], cell: (column: string) => string): Evaluation {
  const reasons: string[] = [];
  const errors: RuleRowError[] = [];
  for (const rule of rules) {
    const v = cell(rule.column);
    const c = rule.column;
    if (rule.op === 'not_empty') {
      if (v === '') reasons.push(`${c} is empty`);
      continue;
    }
    if (v === '') {
      reasons.push(`${c} is empty`);
      continue;
    }
    switch (rule.op) {
      case 'gte':
      case 'gt':
      case 'lte':
      case 'lt': {
        const n = hundredths(v);
        if (n === null) {
          errors.push({ column: c, code: 'NOT_A_NUMBER', message: 'must be a number with at most 2 decimals, without a % sign' });
          break;
        }
        const limit = hundredths(String(rule.value))!;
        const pass = rule.op === 'gte' ? n >= limit : rule.op === 'gt' ? n > limit : rule.op === 'lte' ? n <= limit : n < limit;
        const words = { gte: 'is below', gt: 'is not above', lte: 'is above', lt: 'is not below' }[rule.op];
        if (!pass) reasons.push(`${c} ${v} ${words} ${rule.value}`);
        break;
      }
      case 'eq':
        if (!same(v, rule.value)) reasons.push(`${c} ${quoted(v)} is not ${quoted(rule.value)}`);
        break;
      case 'neq':
        if (same(v, rule.value)) reasons.push(`${c} is ${quoted(v)}, which is excluded`);
        break;
      case 'one_of':
        if (!rule.value.some((x) => same(v, x))) reasons.push(`${c} ${quoted(v)} is not one of ${rule.value.map(quoted).join(', ')}`);
        break;
    }
  }
  return { reasons, errors };
}

/** Every rule column must be a column of the sheet (names must match exactly, like layout columns). */
export function ruleColumnErrors(rules: Rule[], headers: string[], version: number) {
  const needed = [...new Set(rules.map((r) => r.column))];
  return needed
    .filter((c) => !headers.includes(c))
    .map((c) => {
      const near = headers.find((x) => x.toLowerCase() === c.toLowerCase());
      const hint = near ? `; the sheet has "${near}", but names must match exactly` : '';
      return { row: 1, column: c, code: 'MISSING_RULE_COLUMN', message: `the eligibility rules (version ${version}) check the column "${c}", which the sheet does not have${hint}` };
    });
}
