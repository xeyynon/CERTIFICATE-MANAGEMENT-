// P3: eligibility rules (pure): strict numbers, the rule schema, readable reasons, missing columns, presets.
import { describe, expect, it } from 'vitest';
import { PRESETS } from '../src/modules/batches/presets.js';
import { Rules, evaluate, hundredths, ruleColumnErrors, type Rule } from '../src/modules/batches/rules.js';

const ok = (v: unknown) => Rules.safeParse(v).success;
const cells = (m: Record<string, string>) => (c: string) => m[c] ?? '';

describe('strict numbers (DIVA DEC-008): at most 2 decimals, no %, compared in hundredths', () => {
  it.each([
    ['75', 7500],
    ['74.99', 7499],
    ['62.5', 6250],
    ['0', 0],
    ['0.01', 1],
    ['-3.25', -325],
    ['999999999.99', 99999999999],
  ])('reads %s as %d hundredths', (s, n) => {
    expect(hundredths(s)).toBe(n);
  });

  it.each(['75%', '74.999', '74.99999999999999999', '1e2', '0x10', '+5', '.5', '5.', '7 5', '', ' 75', 'abc', '1,000', '75,5', 'Infinity', 'NaN', '1234567890'])(
    'refuses %j',
    (s) => {
      expect(hundredths(s)).toBeNull();
    },
  );
});

describe('rule schema', () => {
  it('accepts every operator with its value type', () => {
    expect(
      ok([
        { column: 'attendance', op: 'gte', value: 75 },
        { column: 'marks', op: 'gt', value: 39.5 },
        { column: 'absences', op: 'lte', value: 3 },
        { column: 'late', op: 'lt', value: 0.25 },
        { column: 'status', op: 'eq', value: 'present' },
        { column: 'status', op: 'neq', value: 'withdrawn' },
        { column: 'email', op: 'not_empty' },
        { column: 'track', op: 'one_of', value: ['Web', 'Mobile'] },
      ]),
    ).toBe(true);
  });

  it('stores not_empty with value null whether the editor sent nothing, null or an empty string', () => {
    for (const extra of [{}, { value: null }, { value: '' }]) {
      expect(Rules.parse([{ column: 'email', op: 'not_empty', ...extra }])).toEqual([{ column: 'email', op: 'not_empty', value: null }]);
    }
  });

  it('trims columns and text values', () => {
    expect(Rules.parse([{ column: '  attendance ', op: 'eq', value: ' yes ' }])).toEqual([{ column: 'attendance', op: 'eq', value: 'yes' }]);
  });

  it.each([
    ['an unknown operator', [{ column: 'a', op: 'between', value: 1 }]],
    ['a number rule with 3 decimals', [{ column: 'a', op: 'gte', value: 74.999 }]],
    ['a number rule with a string number', [{ column: 'a', op: 'gte', value: '75' }]],
    ['a number rule with a percent string', [{ column: 'a', op: 'gte', value: '75%' }]],
    ['a non-finite number', [{ column: 'a', op: 'gte', value: Infinity }]],
    ['a number too large to compare exactly', [{ column: 'a', op: 'gte', value: 1e21 }]],
    ['eq with a number', [{ column: 'a', op: 'eq', value: 1 }]],
    ['eq with a blank value', [{ column: 'a', op: 'eq', value: '  ' }]],
    ['one_of with no values', [{ column: 'a', op: 'one_of', value: [] }]],
    ['one_of with a non-list', [{ column: 'a', op: 'one_of', value: 'Web' }]],
    ['not_empty with a value', [{ column: 'a', op: 'not_empty', value: 'x' }]],
    ['a blank column', [{ column: ' ', op: 'not_empty' }]],
    ['a 201-character column', [{ column: 'c'.repeat(201), op: 'not_empty' }]],
    ['a control character in the column', [{ column: 'a\tb', op: 'not_empty' }]],
    ['an unknown key', [{ column: 'a', op: 'gte', value: 1, note: 'x' }]],
    ['21 rules', Array.from({ length: 21 }, () => ({ column: 'a', op: 'not_empty' }))],
    ['not a list', { column: 'a', op: 'not_empty' }],
  ])('refuses %s', (_name, value) => {
    expect(ok(value)).toBe(false);
  });

  it('accepts 20 rules and an empty list (an event with no rules)', () => {
    expect(ok(Array.from({ length: 20 }, () => ({ column: 'a', op: 'not_empty' })))).toBe(true);
    expect(ok([])).toBe(true);
  });
});

describe('evaluate: readable reasons, every rule must pass', () => {
  const r = (rule: Rule, value: string) => evaluate([rule], cells({ [rule.column]: value }));

  it('gives the contract example "attendance 62 is below 75"', () => {
    expect(r({ column: 'attendance', op: 'gte', value: 75 }, '62')).toEqual({ reasons: ['attendance 62 is below 75'], errors: [] });
  });

  it.each<[Rule, string, string | null]>([
    [{ column: 'attendance', op: 'gte', value: 75 }, '75', null], // inclusive, as in DIVA
    [{ column: 'attendance', op: 'gte', value: 75 }, '74.99', 'attendance 74.99 is below 75'],
    [{ column: 'attendance', op: 'gte', value: 75 }, '75.00', null],
    [{ column: 'marks', op: 'gt', value: 40 }, '40', 'marks 40 is not above 40'],
    [{ column: 'marks', op: 'gt', value: 40 }, '40.01', null],
    [{ column: 'absences', op: 'lte', value: 3 }, '3', null],
    [{ column: 'absences', op: 'lte', value: 3 }, '3.5', 'absences 3.5 is above 3'],
    [{ column: 'late', op: 'lt', value: 2 }, '2', 'late 2 is not below 2'],
    [{ column: 'late', op: 'lt', value: 2 }, '-1', null],
    [{ column: 'status', op: 'eq', value: 'present' }, 'Present', null], // text ignores case
    [{ column: 'status', op: 'eq', value: 'present' }, 'absent', 'status "absent" is not "present"'],
    [{ column: 'status', op: 'neq', value: 'withdrawn' }, 'WITHDRAWN', 'status is "WITHDRAWN", which is excluded'],
    [{ column: 'status', op: 'neq', value: 'withdrawn' }, 'present', null],
    [{ column: 'track', op: 'one_of', value: ['Web', 'Mobile'] }, 'mobile', null],
    [{ column: 'track', op: 'one_of', value: ['Web', 'Mobile'] }, 'AI', 'track "AI" is not one of "Web", "Mobile"'],
    [{ column: 'email', op: 'not_empty', value: null }, 'a@example.test', null],
    [{ column: 'email', op: 'not_empty', value: null }, '', 'email is empty'],
    [{ column: 'attendance', op: 'gte', value: 75 }, '', 'attendance is empty'], // a blank never passes a number rule
    [{ column: 'status', op: 'neq', value: 'withdrawn' }, '', 'status is empty'],
    [{ column: 'उपस्थिति', op: 'gte', value: 75 }, '60', 'उपस्थिति 60 is below 75'],
  ])('%j with %j', (rule, value, reason) => {
    expect(r(rule, value)).toEqual({ reasons: reason ? [reason] : [], errors: [] });
  });

  it.each(['75%', '74.999', 'abc', '75,5'])('a non-strict number %j under a number rule is a row error, never a pass', (v) => {
    expect(r({ column: 'attendance', op: 'gte', value: 0 }, v)).toEqual({
      reasons: [],
      errors: [{ column: 'attendance', code: 'NOT_A_NUMBER', message: 'must be a number with at most 2 decimals, without a % sign' }],
    });
  });

  it('reports every failing rule, in rule order', () => {
    const rules: Rule[] = [
      { column: 'attendance', op: 'gte', value: 75 },
      { column: 'status', op: 'eq', value: 'present' },
      { column: 'email', op: 'not_empty', value: null },
    ];
    expect(evaluate(rules, cells({ attendance: '50', status: 'absent', email: '' })).reasons).toEqual([
      'attendance 50 is below 75',
      'status "absent" is not "present"',
      'email is empty',
    ]);
    expect(evaluate(rules, cells({ attendance: '80', status: 'present', email: 'x@example.test' }))).toEqual({ reasons: [], errors: [] });
  });

  it('no rules: everyone is eligible', () => {
    expect(evaluate([], cells({}))).toEqual({ reasons: [], errors: [] });
  });
});

describe('rule columns must be in the sheet', () => {
  const rules: Rule[] = [
    { column: 'attendance', op: 'gte', value: 75 },
    { column: 'Track', op: 'one_of', value: ['Web'] },
    { column: 'attendance', op: 'lte', value: 100 },
  ];

  it('names each missing column once, with the rule version and a hint for a case-only difference', () => {
    expect(ruleColumnErrors(rules, ['name', 'track'], 4)).toEqual([
      { row: 1, column: 'attendance', code: 'MISSING_RULE_COLUMN', message: 'the eligibility rules (version 4) check the column "attendance", which the sheet does not have' },
      {
        row: 1,
        column: 'Track',
        code: 'MISSING_RULE_COLUMN',
        message: 'the eligibility rules (version 4) check the column "Track", which the sheet does not have; the sheet has "track", but names must match exactly',
      },
    ]);
  });

  it('is quiet when every column is there', () => {
    expect(ruleColumnErrors(rules, ['name', 'attendance', 'Track'], 1)).toEqual([]);
  });
});

describe('presets', () => {
  it('are the five from the contract, with their roles and approvals', () => {
    expect(PRESETS.map((p) => [p.id, p.roles, p.suggestedApprovals])).toEqual([
      ['college', ['Completion', 'Merit'], 1],
      ['hackathon', ['Winner', 'Runner-up', 'Participant', 'Coordinator', 'Mentor', 'Judge'], 0],
      ['webinar', ['Participant', 'Speaker'], 0],
      ['corporate', ['Completion', 'Member'], 0],
      ['membership', ['Member'], 0],
    ]);
  });

  it('college requires an id column and suggests attendance >= 75', () => {
    const college = PRESETS.find((p) => p.id === 'college')!;
    expect(college.requiredColumns).toContain('id');
    expect(college.suggestedRules).toEqual([{ column: 'attendance', op: 'gte', value: 75 }]);
  });

  it("every preset's suggested rules pass the PUT /rules schema, so the wizard can save them as they are", () => {
    for (const p of PRESETS) expect(Rules.safeParse(p.suggestedRules).success).toBe(true);
  });
});
