// Organisation kinds, event kinds and suggested roles (server/src/contracts.ts, DEC-014), in words.
// The codes are the server's; the words are ours.

export const ORGANISATION_KINDS = ['club', 'company', 'institute', 'community', 'nonprofit', 'government', 'individual', 'other'] as const;
export type OrganisationKind = (typeof ORGANISATION_KINDS)[number];
export const EVENT_KINDS = ['webinar', 'workshop', 'hackathon', 'course', 'competition', 'conference', 'membership', 'internship', 'meetup', 'other'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export const SUGGESTED_ROLES = ['Participant', 'Winner', 'Runner-up', 'Speaker', 'Volunteer', 'Coordinator', 'Mentor', 'Judge', 'Member', 'Completion'] as const;
export const LOCATION_KINDS = ['online', 'in_person', 'hybrid'] as const;
export type LocationKind = (typeof LOCATION_KINDS)[number];

const ORG_WORDS: Record<OrganisationKind, string> = {
  club: 'Club or society',
  company: 'Company',
  institute: 'College or training institute',
  community: 'Community',
  nonprofit: 'Non-profit',
  government: 'Government body',
  individual: 'Individual',
  other: 'Other',
};
const EVENT_WORDS: Record<EventKind, string> = {
  webinar: 'Webinar',
  workshop: 'Workshop',
  hackathon: 'Hackathon',
  course: 'Course',
  competition: 'Competition',
  conference: 'Conference',
  membership: 'Membership',
  internship: 'Internship',
  meetup: 'Meetup',
  other: 'Other',
};
const LOCATION_WORDS: Record<LocationKind, string> = { online: 'Online', in_person: 'In person', hybrid: 'Online and in person' };

/** Unknown codes are shown as they came, never hidden (ui-ux.md UI-02). */
export const orgKindWord = (k: string | null | undefined) => (k ? (ORG_WORDS[k as OrganisationKind] ?? k) : '—');
export const eventKindWord = (k: string | null | undefined) => (k ? (EVENT_WORDS[k as EventKind] ?? k) : '—');
export const locationWord = (k: string | null | undefined) => (k ? (LOCATION_WORDS[k as LocationKind] ?? k) : '—');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const parts = (d: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  return m ? { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) } : null;
};

/**
 * Event dates as the certificate prints them (contracts.ts `event.dates`): "6–11 October 2026",
 * "30 September – 2 October 2026", "6 October 2026", or "" when there are none.
 */
export function eventDates(startsOn: string | null | undefined, endsOn: string | null | undefined): string {
  const a = startsOn ? parts(startsOn) : null;
  const b = endsOn ? parts(endsOn) : null;
  const one = (p: { y: number; mo: number; d: number }) => `${p.d} ${MONTHS[p.mo - 1]} ${p.y}`;
  if (a && b && !(a.y === b.y && a.mo === b.mo && a.d === b.d)) {
    if (a.y !== b.y) return `${one(a)} – ${one(b)}`;
    if (a.mo !== b.mo) return `${a.d} ${MONTHS[a.mo - 1]} – ${one(b)}`;
    return `${a.d}–${b.d} ${MONTHS[a.mo - 1]} ${a.y}`;
  }
  const only = a ?? b;
  return only ? one(only) : '';
}

/** End before start is refused before the server sees it. */
export function datesError(startsOn: string, endsOn: string): string | null {
  return startsOn && endsOn && endsOn < startsOn ? 'The end date is before the start date' : null;
}

/** The suggested run name: "Hackathon 2026 · Winner". */
export function defaultRunName(eventName: string, role: string): string {
  return [eventName.trim(), role.trim()].filter(Boolean).join(' · ');
}
