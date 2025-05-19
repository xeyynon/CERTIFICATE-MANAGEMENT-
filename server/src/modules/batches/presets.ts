// P3: static run presets (GET /api/presets). The web app's issue wizard uses one to pre-fill roles, rules and
// the columns to ask for; the server does not enforce a preset at upload.
import type { EventKind } from '../../contracts.js';
import type { Rule } from './rules.js';

export type Preset = {
  id: string;
  label: string;
  eventKind: EventKind;
  roles: string[];
  /** Sheet columns the preset expects; `name` is always required by the sheet parser. */
  requiredColumns: string[];
  suggestedRules: Rule[];
  /** A suggested approval policy (0-3) for the organisation; only a suggestion. */
  suggestedApprovals: number;
};

export const PRESETS: readonly Preset[] = [
  {
    id: 'college',
    label: 'College course',
    eventKind: 'course',
    roles: ['Completion', 'Merit'],
    requiredColumns: ['name', 'id'],
    suggestedRules: [{ column: 'attendance', op: 'gte', value: 75 }],
    suggestedApprovals: 1,
  },
  {
    id: 'hackathon',
    label: 'Hackathon',
    eventKind: 'hackathon',
    roles: ['Winner', 'Runner-up', 'Participant', 'Coordinator', 'Mentor', 'Judge'],
    requiredColumns: ['name'],
    suggestedRules: [],
    suggestedApprovals: 0,
  },
  {
    id: 'webinar',
    label: 'Webinar',
    eventKind: 'webinar',
    roles: ['Participant', 'Speaker'],
    requiredColumns: ['name'],
    suggestedRules: [],
    suggestedApprovals: 0,
  },
  {
    id: 'corporate',
    label: 'Corporate training',
    // A choice, not from the contract: corporate trainings are courses; the organiser can change the kind.
    eventKind: 'course',
    roles: ['Completion', 'Member'],
    requiredColumns: ['name'],
    suggestedRules: [],
    suggestedApprovals: 0,
  },
  {
    id: 'membership',
    label: 'Membership',
    eventKind: 'membership',
    roles: ['Member'],
    requiredColumns: ['name'],
    suggestedRules: [],
    suggestedApprovals: 0,
  },
];
