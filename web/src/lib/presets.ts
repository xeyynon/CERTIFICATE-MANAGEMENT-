// Event presets (GET /api/presets, static on the server: batches/presets.ts). Choosing one in the wizard
// fills in what it can (roles, the columns the sheet needs) and suggests the rest (rules, approvals);
// it never saves anything by itself (ui-ux.md UI-11).
import type { Rule } from './rules';
import { describeRule } from './rules';

// Reserved columns such as id are matched ignoring case; rule columns must match exactly (see rules.ts).
const lower = (c: string) => c.trim().toLowerCase();

export type Preset = {
  id: string;
  label: string;
  eventKind: string;
  roles: string[];
  requiredColumns: string[];
  suggestedRules: Rule[];
  suggestedApprovals: number;
};

/** The role to put in the field when a preset is chosen: keep what was typed, else its first role. */
export function presetRole(preset: Preset | null, typed: string): string {
  if (typed.trim() || !preset) return typed;
  return preset.roles[0] ?? '';
}

/** Header columns the preset needs that the pasted header doesn't have (checked before upload). */
export function missingRequired(preset: Preset | null, header: readonly string[]): string[] {
  if (!preset) return [];
  const have = new Set(header.map(lower));
  return preset.requiredColumns.filter((c) => !have.has(lower(c)));
}

/** The suggested rules the event doesn't have yet (so "Add the suggested rule" never adds a duplicate). */
export function rulesToSuggest(preset: Preset | null, current: readonly Rule[]): Rule[] {
  if (!preset) return [];
  const have = new Set(current.map((r) => JSON.stringify([r.column.trim(), r.op, r.value])));
  return preset.suggestedRules.filter((r) => !have.has(JSON.stringify([r.column.trim(), r.op, r.value])));
}

/** One line about the approvals the preset suggests compared with the organisation's rule. */
export function approvalsNote(preset: Preset | null, policy: number | null | undefined): string | null {
  if (!preset || policy === null || policy === undefined || preset.suggestedApprovals === policy) return null;
  const want = preset.suggestedApprovals === 0 ? 'no approval' : `${preset.suggestedApprovals} ${preset.suggestedApprovals === 1 ? 'approval' : 'approvals'}`;
  const now = policy === 0 ? 'issue without approval' : `need ${policy} ${policy === 1 ? 'approval' : 'approvals'}`;
  return `${preset.label} usually uses ${want} before issuing; runs here ${now}. Owners change this in Settings, Approvals.`;
}

export const suggestedRulesText = (rules: readonly Rule[]) => rules.map(describeRule).join('; ');
