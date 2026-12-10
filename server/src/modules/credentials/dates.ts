// Calendar dates as certificates print them (en-IN wording, e.g. "6 October 2026"). Built by hand, not with
// Intl, so the text never shifts with the ICU version; the signed credential and the PDF must agree.
// Same rules as web/src/lib/catalog.ts eventDates (lane 10).

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

type Ymd = { y: number; mo: number; d: number };
function parts(iso: string | null | undefined): Ymd | null {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  if (!m) return null;
  const p = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) };
  return p.mo >= 1 && p.mo <= 12 && p.d >= 1 && p.d <= 31 ? p : null;
}
const one = (p: Ymd) => `${p.d} ${MONTHS[p.mo - 1]} ${p.y}`;

/** '2026-12-09' -> '9 December 2026' (the `issued_on` layout value); null for anything else. */
export function formatIssuedOn(isoDate: string): string | null {
  const p = parts(isoDate);
  return p ? one(p) : null;
}

/**
 * The `event.dates` layout value: "6–11 October 2026", "30 September – 2 October 2026",
 * "28 December 2026 – 2 January 2027", "6 October 2026" (one date, or start = end), or null when there is none.
 */
export function formatEventDates(startsOn: string | null | undefined, endsOn: string | null | undefined): string | null {
  const a = parts(startsOn);
  const b = parts(endsOn);
  if (a && b && !(a.y === b.y && a.mo === b.mo && a.d === b.d)) {
    if (a.y !== b.y) return `${one(a)} – ${one(b)}`;
    if (a.mo !== b.mo) return `${a.d} ${MONTHS[a.mo - 1]} – ${one(b)}`;
    return `${a.d}–${b.d} ${MONTHS[a.mo - 1]} ${a.y}`;
  }
  const only = a ?? b;
  return only ? one(only) : null;
}
