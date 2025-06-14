import { describe, expect, it } from 'vitest';
import { asSentence, readRowErrors, rowLabel, sortRowErrors, summariseRowErrors } from './rowErrors';

describe('readRowErrors', () => {
  it('reads the documented INVALID_ROWS detail', () => {
    const detail = { errors: [{ row: 3, column: 'email', code: 'EMAIL', message: 'Not an e-mail address' }] };
    expect(readRowErrors(detail)).toEqual([{ row: 3, column: 'email', code: 'EMAIL', message: 'Not an e-mail address' }]);
  });
  it('turns a missing or empty column into null (a whole-row problem)', () => {
    expect(readRowErrors({ errors: [{ row: 2, column: '', code: 'DUP', message: 'Duplicate row' }] })?.[0]?.column).toBeNull();
    expect(readRowErrors({ errors: [{ row: 2, code: 'DUP', message: 'Duplicate row' }] })?.[0]?.column).toBeNull();
  });
  it('gives null for any other shape, so the screen shows a plain error instead of a broken table', () => {
    expect(readRowErrors(undefined)).toBeNull();
    expect(readRowErrors({ errors: 'bad' })).toBeNull();
    expect(readRowErrors({ errors: [{ row: '1', message: 'x' }] })).toBeNull();
  });
});

describe('sortRowErrors', () => {
  it('orders by row, then column, without changing the input', () => {
    const input = [
      { row: 5, column: 'name', code: '', message: 'a' },
      { row: 2, column: 'email', code: '', message: 'b' },
      { row: 2, column: null, code: '', message: 'c' },
    ];
    const copy = structuredClone(input);
    expect(sortRowErrors(input).map((e) => e.message)).toEqual(['c', 'b', 'a']);
    expect(input).toEqual(copy);
  });
});

describe('summariseRowErrors', () => {
  it('counts problems and distinct rows', () => {
    const e = (row: number) => ({ row, column: null, code: '', message: '' });
    expect(summariseRowErrors([e(2), e(2), e(7)])).toBe('3 problems in 2 rows');
    expect(summariseRowErrors([e(4)])).toBe('1 problem in row 4');
    expect(summariseRowErrors([e(1), e(1)])).toBe('2 problems in row 1 (header)');
  });
  it('labels row 1 as the header row', () => {
    expect(rowLabel(1)).toBe('1 (header)');
    expect(rowLabel(12)).toBe('12');
  });
  it('shows the server message as a sentence without changing Indic text', () => {
    expect(asSentence('the header row has no "name" column')).toBe('The header row has no "name" column');
    expect(asSentence('நாமம் missing')).toBe('நாமம் missing');
  });
});
