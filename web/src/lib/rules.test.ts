import { describe, expect, it } from 'vitest';
import {
  cellError,
  describeRule,
  detectDelimiter,
  draftError,
  evaluate,
  failReason,
  fromDraft,
  missingColumns,
  nearColumn,
  parseSample,
  previewRules,
  strictNumber,
  toDraft,
  type Rule,
} from './rules';

// Wording and semantics are copied from server/src/modules/batches/rules.ts (P3) and must stay equal.
const attendance: Rule = { column: 'attendance', op: 'gte', value: 75 };

describe('strictNumber', () => {
  it('reads plain numbers with at most 2 decimals', () => {
    expect([strictNumber('75'), strictNumber(' 77.5 '), strictNumber('-3.25'), strictNumber('0')]).toEqual([75, 77.5, -3.25, 0]);
  });
  it('refuses percentages, thousands separators, 3 decimals, 10 digits and empty cells', () => {
    for (const t of ['62%', '1,000', '7.125', '', '1e3', '75 marks', '.5', '1234567890']) expect(strictNumber(t)).toBeNull();
  });
});

describe('failReason (the server’s words)', () => {
  it('says why for number rules, with the column and both values', () => {
    expect(failReason(attendance, '62')).toBe('attendance 62 is below 75');
    expect(failReason({ column: 'score', op: 'gt', value: 50 }, '50')).toBe('score 50 is not above 50');
    expect(failReason({ column: 'absences', op: 'lte', value: 3 }, '4')).toBe('absences 4 is above 3');
    expect(failReason({ column: 'age', op: 'lt', value: 30 }, '30')).toBe('age 30 is not below 30');
  });
  it('passes on the boundary for at least and at most, 74.99 included below 75', () => {
    expect(failReason(attendance, '75')).toBeNull();
    expect(failReason(attendance, '74.99')).toBe('attendance 74.99 is below 75');
    expect(failReason({ column: 'absences', op: 'lte', value: 3 }, '3')).toBeNull();
  });
  it('fails every operator on an empty cell with "is empty"', () => {
    expect(failReason(attendance, '')).toBe('attendance is empty');
    expect(failReason({ column: 'track', op: 'eq', value: 'AI' }, ' ')).toBe('track is empty');
    expect(failReason({ column: 'email', op: 'not_empty', value: null }, '  ')).toBe('email is empty');
  });
  it('compares text trimmed and ignoring case, quoting values', () => {
    expect(failReason({ column: 'track', op: 'eq', value: 'AI' }, ' ai ')).toBeNull();
    expect(failReason({ column: 'track', op: 'eq', value: 'AI' }, 'Web')).toBe('track "Web" is not "AI"');
    expect(failReason({ column: 'status', op: 'neq', value: 'withdrawn' }, 'Withdrawn')).toBe('status is "Withdrawn", which is excluded');
    expect(failReason({ column: 'grade', op: 'one_of', value: ['A', 'A+'] }, 'b')).toBe('grade "b" is not one of "A", "A+"');
    expect(failReason({ column: 'grade', op: 'one_of', value: ['A', 'A+'] }, 'a+')).toBeNull();
  });
  it('treats a non-number under a number rule as a row error that refuses the upload, not as a reason', () => {
    expect(failReason(attendance, '80%')).toBeNull();
    expect(cellError(attendance, '80%')).toBe('attendance "80%" must be a number with at most 2 decimals, without a % sign');
    expect(cellError(attendance, '')).toBeNull();
    expect(cellError({ column: 'track', op: 'eq', value: 'AI' }, '80%')).toBeNull();
  });
});

describe('evaluate', () => {
  it('needs every rule to pass and lists every failure', () => {
    const rules: Rule[] = [attendance, { column: 'email', op: 'not_empty', value: null }];
    expect(evaluate(rules, { attendance: '90', email: 'a@b.example' })).toEqual([]);
    expect(evaluate(rules, { attendance: '62', email: '' })).toEqual(['attendance 62 is below 75', 'email is empty']);
  });
});

describe('the editor draft', () => {
  it('round-trips each kind of rule through the text form', () => {
    const rules: Rule[] = [attendance, { column: 'grade', op: 'one_of', value: ['A', 'B+'] }, { column: 'email', op: 'not_empty', value: null }, { column: 'track', op: 'eq', value: 'AI' }];
    expect(rules.map((r) => fromDraft(toDraft(r)))).toEqual(rules);
  });
  it('names the field to fix: the column, a missing value, or a value that is not a strict number', () => {
    expect(draftError({ column: ' ', op: 'gte', value: '75' })).toMatchObject({ field: 'column' });
    expect(draftError({ column: 'attendance', op: 'gte', value: '' })).toMatchObject({ field: 'value' });
    expect(draftError({ column: 'attendance', op: 'gte', value: '75%' })).toMatchObject({ field: 'value', message: expect.stringMatching(/no % sign/) });
    expect(draftError({ column: 'email', op: 'not_empty', value: '' })).toBeNull();
  });
  it('drops empty entries from a one-of list', () => {
    expect(fromDraft({ column: 'grade', op: 'one_of', value: 'A, ,B+,' }).value).toEqual(['A', 'B+']);
  });
  it('describes a rule in words', () => {
    expect(describeRule(attendance)).toBe('attendance is at least 75');
    expect(describeRule({ column: 'email', op: 'not_empty', value: null })).toBe('email is filled in');
  });
});

describe('parseSample', () => {
  it('reads comma, tab and semicolon rows (an Excel paste is tab-separated)', () => {
    expect(detectDelimiter('name\temail\tattendance')).toBe('\t');
    expect(detectDelimiter('name;email')).toBe(';');
    expect(detectDelimiter('name')).toBe(',');
    const s = parseSample('name\tattendance\nप्रिया शर्मा\t62\n\nகார்த்திகேயன் சுப்பிரமணியம்\t91');
    expect(s.header).toEqual(['name', 'attendance']);
    expect(s.rows).toEqual([
      { row: 2, cells: { name: 'प्रिया शर्मा', attendance: '62' } },
      { row: 4, cells: { name: 'கார்த்திகேயன் சுப்பிரமணியம்', attendance: '91' } },
    ]);
  });
  it('keeps a quoted comma inside one cell', () => {
    expect(parseSample('name,attendance\n"Nair, Meera",80').rows[0]?.cells).toEqual({ name: 'Nair, Meera', attendance: '80' });
  });
});

describe('previewRules', () => {
  it('needs rule columns to match the header exactly, and points at a near miss', () => {
    expect(missingColumns([attendance], ['name', ' attendance '])).toEqual([]);
    expect(missingColumns([attendance], ['name', 'Attendance'])).toEqual(['attendance']);
    expect(nearColumn('attendance', ['name', 'Attendance'])).toBe('Attendance');
    expect(nearColumn('attendance', ['name'])).toBeNull();
  });
  it('stops at columns the rules need but the sample lacks, as the upload would', () => {
    expect(previewRules([attendance], parseSample('name,email\nAisha,a@x.example'))).toEqual({ missing: ['attendance'], rows: [], eligible: 0, refused: 0 });
  });
  it('labels rows by name, counts the eligible ones and the rows that would refuse the upload', () => {
    const p = previewRules([attendance], parseSample('Name,attendance\nAisha,91\n,40\nRahul,80%'));
    expect(p.eligible).toBe(1);
    expect(p.refused).toBe(1);
    expect(p.rows.map((r) => [r.label, r.reasons, r.errors.length])).toEqual([
      ['Aisha', [], 0],
      ['Row 3', ['attendance 40 is below 75'], 0],
      ['Rahul', [], 1],
    ]);
  });
});
