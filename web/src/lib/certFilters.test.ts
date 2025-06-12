import { describe, expect, it } from 'vitest';
import { filtersQuery, hasFilters, readFilters } from './certFilters';

describe('certificate filters', () => {
  it('reads filters from the URL and drops an unknown status', () => {
    expect(readFilters(new URLSearchParams('eventId=e1&role=Winner&status=GONE&q=priya'))).toEqual({ eventId: 'e1', role: 'Winner', status: '', q: 'priya' });
  });
  it('sends only non-empty, trimmed values', () => {
    expect(filtersQuery({ eventId: '', role: ' Winner ', status: 'REVOKED', q: '  ' })).toEqual({ role: 'Winner', status: 'REVOKED' });
  });
  it('knows when nothing is filtered, so the empty state can say "no certificates yet" instead of "no matches"', () => {
    expect(hasFilters(readFilters(new URLSearchParams('')))).toBe(false);
    expect(hasFilters(readFilters(new URLSearchParams('q=x')))).toBe(true);
  });
});
