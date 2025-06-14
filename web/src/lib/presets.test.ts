import { describe, expect, it } from 'vitest';
import { approvalsNote, missingRequired, presetRole, rulesToSuggest, type Preset } from './presets';

const college: Preset = {
  id: 'college',
  label: 'College course or semester',
  eventKind: 'course',
  roles: ['Completion', 'Merit'],
  requiredColumns: ['id'],
  suggestedRules: [{ column: 'attendance', op: 'gte', value: 75 }],
  suggestedApprovals: 1,
};

describe('applying a preset', () => {
  it('fills the role with its first role only when none was typed', () => {
    expect(presetRole(college, '')).toBe('Completion');
    expect(presetRole(college, 'Merit')).toBe('Merit');
    expect(presetRole(null, '')).toBe('');
  });
  it('lists the required columns the pasted header lacks', () => {
    expect(missingRequired(college, ['name', 'email'])).toEqual(['id']);
    expect(missingRequired(college, ['Name', ' ID '])).toEqual([]);
    expect(missingRequired(null, [])).toEqual([]);
  });
  it('suggests only the rules the event does not already have', () => {
    expect(rulesToSuggest(college, [])).toEqual(college.suggestedRules);
    expect(rulesToSuggest(college, [{ column: ' attendance ', op: 'gte', value: 75 }])).toEqual([]);
    // the server matches column names exactly, so "Attendance" is another column
    expect(rulesToSuggest(college, [{ column: 'Attendance', op: 'gte', value: 75 }])).toEqual(college.suggestedRules);
    expect(rulesToSuggest(college, [{ column: 'attendance', op: 'gte', value: 60 }])).toEqual(college.suggestedRules);
  });
  it('mentions approvals only when the preset and the organisation differ', () => {
    expect(approvalsNote(college, 1)).toBeNull();
    expect(approvalsNote(college, 0)).toBe('College course or semester usually uses 1 approval before issuing; runs here issue without approval. Owners change this in Settings, Approvals.');
    expect(approvalsNote(college, undefined)).toBeNull();
  });
});
