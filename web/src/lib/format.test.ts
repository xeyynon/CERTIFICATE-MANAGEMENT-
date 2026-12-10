import { describe, expect, it } from 'vitest';
import { formatDate, formatDateTime, MISSING, orDash, plural, verifyLink } from './format';

describe('formatDate', () => {
  it('formats a calendar date like the certificate does', () => {
    expect(formatDate('2026-12-09')).toBe('9 December 2026');
  });
  it('shows a timestamp on the same local day as formatDateTime', () => {
    const ts = '2026-12-09T20:00:00Z'; // 10 December in India, 9 December in the Americas
    const localDay = new Date(ts).getDate();
    expect(formatDate(ts)).toBe(`${localDay} December 2026`);
    expect(formatDateTime(ts)).toContain(`${localDay} Dec`);
  });
  it('shows a dash for missing or unreadable dates, never 1970 or Invalid Date', () => {
    expect(formatDate(null)).toBe(MISSING);
    expect(formatDate('not a date')).toBe(MISSING);
    expect(formatDate('1970-01-01T00:00:00Z')).toBe(MISSING);
    expect(formatDateTime(undefined)).toBe(MISSING);
  });
  it('formats a timestamp with a time', () => {
    expect(formatDateTime('2026-12-09T10:04:00Z')).toMatch(/2026/);
  });
});

describe('small formatters', () => {
  it('plural picks the word by count', () => {
    expect(plural(1, 'row', 'rows')).toBe('1 row');
    expect(plural(0, 'row', 'rows')).toBe('0 rows');
    expect(plural(12, 'row', 'rows')).toBe('12 rows');
  });
  it('orDash shows a dash for blank values and keeps Indic text intact', () => {
    expect(orDash('  ')).toBe(MISSING);
    expect(orDash(null)).toBe(MISSING);
    expect(orDash(' प्रिया शर्मा ')).toBe('प्रिया शर्मा');
  });
  it('verifyLink builds /v/<publicId> on the given origin', () => {
    expect(verifyLink('https://certs.example.org/', 'abcDEF123_-xyz0123456789')).toBe('https://certs.example.org/v/abcDEF123_-xyz0123456789');
  });
});
