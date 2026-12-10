// Display formatters. A missing value is an em dash (ui-ux.md UI-01), never "Invalid Date" or 1970.

export const MISSING = '—';

const DATE_OPTS = { day: 'numeric', month: 'long', year: 'numeric' } as const;
/** A bare calendar date is read as UTC midnight, so it is formatted in UTC: no zone can shift the day. */
const CALENDAR_DATE = new Intl.DateTimeFormat('en-IN', { ...DATE_OPTS, timeZone: 'UTC' });
/** A timestamp shows the viewer's local day, the same day formatDateTime shows on the same screen. */
const LOCAL_DATE = new Intl.DateTimeFormat('en-IN', DATE_OPTS);
const DATE_TIME = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function parse(value: string | null | undefined): Date | null {
  if (!value) return null;
  // A bare YYYY-MM-DD is a calendar date: read it as UTC so no time zone shifts the day.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : new Date(value);
  return Number.isNaN(d.getTime()) || d.getTime() <= 0 ? null : d;
}

/** "9 December 2026" (the certificate's own format), from a calendar date or a timestamp's local day. */
export function formatDate(value: string | null | undefined): string {
  const d = parse(value);
  if (!d) return MISSING;
  return /^\d{4}-\d{2}-\d{2}$/.test(value!) ? CALENDAR_DATE.format(d) : LOCAL_DATE.format(d);
}

/** "9 Dec 2026, 3:04 pm" in the viewer's time zone. */
export function formatDateTime(value: string | null | undefined): string {
  const d = parse(value);
  return d ? DATE_TIME.format(d) : MISSING;
}

/** "1 row" / "12 rows". */
export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Trimmed text, or the em dash when empty. */
export function orDash(value: string | null | undefined): string {
  const v = value?.trim();
  return v ? v : MISSING;
}

/** The public verify link for a certificate. */
export function verifyLink(origin: string, publicId: string): string {
  return `${origin.replace(/\/+$/, '')}/v/${encodeURIComponent(publicId)}`;
}
