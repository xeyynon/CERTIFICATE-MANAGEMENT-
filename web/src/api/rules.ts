// Event eligibility rules and presets (Phase 2 P3).
import type { Preset } from '../lib/presets';
import type { Rule } from '../lib/rules';
import { request } from './client';
import { readList } from './paging';

/** The current rules; `version` is null while the event has none. */
export type RuleSet = { version: number | null; rules: Rule[]; createdAt: string | null; createdByName?: string | null };

const id = encodeURIComponent;

export const getRules = (eventId: string, signal?: AbortSignal) => request<RuleSet>(`/api/events/${id(eventId)}/rules`, { signal });
export const listRuleVersions = async (eventId: string, signal?: AbortSignal) =>
  readList<RuleSet>(await request<unknown>(`/api/events/${id(eventId)}/rules/versions`, { signal }));
/** Saves a new version; runs already uploaded keep the version they were checked with. */
export const saveRules = (eventId: string, rules: Rule[]) => request<RuleSet>(`/api/events/${id(eventId)}/rules`, { method: 'PUT', body: { rules } });

export const listPresets = async (signal?: AbortSignal) => readList<Preset>(await request<unknown>('/api/presets', { signal }));
