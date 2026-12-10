import { describe, expect, it } from 'vitest';
import { datesError, defaultRunName, eventDates, eventKindWord, orgKindWord } from './catalog';

describe('eventDates (what the certificate prints for event.dates)', () => {
  it('joins days within one month', () => {
    expect(eventDates('2026-10-06', '2026-10-11')).toBe('6–11 October 2026');
  });
  it('names both months, or both years, when they differ', () => {
    expect(eventDates('2026-09-30', '2026-10-02')).toBe('30 September – 2 October 2026');
    expect(eventDates('2026-12-30', '2027-01-02')).toBe('30 December 2026 – 2 January 2027');
  });
  it('shows one date when there is one, or start and end are the same', () => {
    expect(eventDates('2026-10-06', null)).toBe('6 October 2026');
    expect(eventDates(null, '2026-10-06')).toBe('6 October 2026');
    expect(eventDates('2026-10-06', '2026-10-06')).toBe('6 October 2026');
  });
  it('is empty with no dates or unreadable ones, never "undefined"', () => {
    expect(eventDates(null, null)).toBe('');
    expect(eventDates('06/10/2026', undefined)).toBe('');
  });
});

describe('kind words', () => {
  it('names known kinds and shows unknown codes as they came', () => {
    expect(orgKindWord('institute')).toBe('College or training institute');
    expect(eventKindWord('hackathon')).toBe('Hackathon');
    expect(eventKindWord('symposium')).toBe('symposium');
    expect(orgKindWord(null)).toBe('—');
  });
});

describe('form helpers', () => {
  it('refuses an end date before the start date', () => {
    expect(datesError('2026-10-11', '2026-10-06')).toMatch(/before/);
    expect(datesError('2026-10-06', '2026-10-06')).toBeNull();
    expect(datesError('', '2026-10-06')).toBeNull();
  });
  it('suggests a run name from event and role', () => {
    expect(defaultRunName(' Hackathon 2026 ', 'Winner')).toBe('Hackathon 2026 · Winner');
    expect(defaultRunName('Hackathon 2026', '')).toBe('Hackathon 2026');
  });
});
