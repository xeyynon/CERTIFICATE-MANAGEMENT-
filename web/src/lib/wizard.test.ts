import { describe, expect, it } from 'vitest';
import { canOpen, furthestStep, roleError } from './wizard';

const empty = { eventId: '', role: '', templateVersionId: '', runId: null };

describe('wizard steps', () => {
  it('opens step by step as each part is complete', () => {
    expect(furthestStep(empty)).toBe(1);
    expect(furthestStep({ ...empty, eventId: 'e' })).toBe(1);
    expect(furthestStep({ ...empty, eventId: 'e', role: 'Winner' })).toBe(2);
    expect(furthestStep({ ...empty, eventId: 'e', role: 'Winner', templateVersionId: 'v' })).toBe(3);
    expect(furthestStep({ eventId: 'e', role: 'Winner', templateVersionId: 'v', runId: 'r' })).toBe(4);
  });
  it('never opens review before the recipients were accepted', () => {
    expect(canOpen(4, { eventId: 'e', role: 'Winner', templateVersionId: 'v', runId: null })).toBe(false);
    expect(canOpen(2, { eventId: 'e', role: 'Winner', templateVersionId: '', runId: null })).toBe(true);
  });
  it('requires a role of 1-80 characters after trimming', () => {
    expect(roleError('   ')).toMatch(/Enter/);
    expect(roleError('x'.repeat(81))).toMatch(/80/);
    expect(roleError('Runner-up')).toBeNull();
  });
});

describe('wizard URL state', async () => {
  const { readWizard, writeWizard } = await import('./wizard');
  it('reads the state and opens the asked step when allowed', () => {
    const w = readWizard(new URLSearchParams('step=3&eventId=e&role=Winner&templateId=t&templateVersionId=v'));
    expect(w).toMatchObject({ step: 3, eventId: 'e', role: 'Winner', templateVersionId: 'v', runId: null });
  });
  it('falls back to the furthest open step when a later one is asked for', () => {
    expect(readWizard(new URLSearchParams('step=4&eventId=e&role=Winner')).step).toBe(2);
    expect(readWizard(new URLSearchParams('step=9')).step).toBe(1);
  });
  it('opens review for a resumed draft run', () => {
    expect(readWizard(new URLSearchParams('run=r1&eventId=e&role=Winner&templateVersionId=v')).step).toBe(4);
  });
  it('writes back only non-empty values', () => {
    expect(writeWizard({ step: 2, preset: '', eventId: 'e', role: 'Winner', templateId: '', templateVersionId: '', runId: null })).toEqual({ step: '2', eventId: 'e', role: 'Winner' });
  });
  it('keeps the chosen preset in the address, so Back and reload keep it', () => {
    const w = readWizard(new URLSearchParams('step=2&preset=college&eventId=e&role=Merit'));
    expect(w.preset).toBe('college');
    expect(writeWizard(w)).toMatchObject({ preset: 'college', step: '2' });
  });
});
