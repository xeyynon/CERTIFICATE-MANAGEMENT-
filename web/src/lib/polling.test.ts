import { describe, expect, it } from 'vitest';
import { doneCount, POLL_MS, progressText, shouldPoll } from './polling';

describe('shouldPoll', () => {
  it('polls only while issuing and the tab is visible', () => {
    expect(shouldPoll('ISSUING', true)).toBe(true);
    expect(shouldPoll('ISSUING', false)).toBe(false);
  });
  it('stops for every other status', () => {
    for (const s of ['READY', 'ISSUED', 'FAILED'] as const) expect(shouldPoll(s, true)).toBe(false);
    expect(shouldPoll(null, true)).toBe(false);
  });
  it('waits 3 seconds between polls', () => {
    expect(POLL_MS).toBe(3000);
  });
});

describe('progress', () => {
  const p = { status: 'ISSUING' as const, total: 120, issued: 40, withheld: 0, failed: 0 };
  it('says n of total issued, and failed/withheld only when present', () => {
    expect(progressText(p)).toBe('40 of 120 issued');
    expect(progressText({ ...p, failed: 2, withheld: 1 })).toBe('40 of 120 issued · 2 failed · 1 withheld');
  });
  it('never counts past the total', () => {
    expect(doneCount({ ...p, issued: 119, failed: 5 })).toBe(120);
    expect(doneCount({ ...p, failed: 3, withheld: 2 })).toBe(45);
  });
  it('counts people who are not eligible as done, and issues only to the rest', () => {
    const q = { ...p, total: 10, issued: 7, ineligible: 3 };
    expect(doneCount(q)).toBe(10);
    expect(progressText(q)).toBe('7 of 7 issued · 3 not eligible');
  });
});

describe('approval states', () => {
  it('never polls a run that waits for approval or was approved, returned or rejected', () => {
    for (const s of ['PENDING_APPROVAL', 'APPROVED', 'RETURNED', 'REJECTED'] as const) expect(shouldPoll(s, true)).toBe(false);
  });
});
