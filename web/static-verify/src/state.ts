// What the static verify page says for each outcome, and where it reads the certificate id. No DOM: tested in state.test.ts.
// Copy follows the main verify page (web/src/lib/verify.ts): one status word, one plain sentence, facts only when trusted.
import { PUBLIC_ID, type Kind, type Outcome } from './check';

export type View = {
  kind: Kind;
  word: string;
  meaning: string;
  /** A failure to check (not an answer about the certificate): offer Try again. */
  canRetry: boolean;
};

const VIEWS: Record<Kind, Omit<View, 'kind'>> = {
  VALID: {
    word: 'Valid',
    meaning: 'The signature checks out against the issuer’s published key, the details below are the signed ones, and the certificate is not on the issuer’s revocation list.',
    canRetry: false,
  },
  REVOKED: { word: 'Revoked', meaning: 'The issuer withdrew this certificate. It is no longer valid.', canRetry: false },
  REPLACED: { word: 'Replaced', meaning: 'The issuer replaced this certificate with a newer one. This one is no longer valid.', canRetry: false },
  INVALID: {
    word: 'Invalid',
    meaning: 'A record with this ID exists, but its signature does not check out. Do not trust this certificate, and tell the issuer.',
    canRetry: false,
  },
  NOT_FOUND: {
    word: 'Not found',
    meaning: 'No certificate has this ID on this site. Compare the ID or link with the certificate; a certificate issued in the last few minutes may not show here yet.',
    canRetry: false,
  },
  NETWORK: { word: 'Could not check', meaning: 'This site could not be reached. Check your connection and try again.', canRetry: true },
  UNAVAILABLE: {
    word: 'Could not check',
    meaning: 'Part of the published record is missing or unreadable, so the check could not finish. This says nothing about whether the certificate is valid. Try again later.',
    canRetry: true,
  },
  UNSUPPORTED: {
    word: 'Could not check',
    meaning: 'This browser cannot check the certificate’s signature. Open the link in a current version of Chrome, Edge, Firefox or Safari.',
    canRetry: false,
  },
};

export function viewOf(o: Pick<Outcome, 'kind'>): View {
  return { kind: o.kind, ...VIEWS[o.kind] };
}

/** The id from `/v/<publicId>` or `/?id=<publicId>`. `undefined` = no id asked for; `null` = an id that can't be one. */
export function idFromLocation(pathname: string, search: string): string | null | undefined {
  const path = /^\/v\/([^/]*)\/?$/.exec(pathname);
  let raw: string | null;
  try {
    raw = path ? decodeURIComponent(path[1]!) : new URLSearchParams(search).get('id');
  } catch {
    return null; // a broken %-escape
  }
  if (raw === null) return undefined;
  const id = raw.trim();
  return PUBLIC_ID.test(id) ? id : null;
}

/**
 * What a person types or pastes into "Check another": the bare id, or a verify link
 * (`https://<domain>/v/<id>`, with or without a trailing slash, query or fragment). null when it is neither.
 */
export function parsePublicIdInput(text: string): string | null {
  const t = text.trim();
  if (PUBLIC_ID.test(t)) return t;
  const m = /\/v\/([A-Za-z0-9_-]{22})\/?(?:[?#].*)?$/.exec(t);
  return m ? m[1]! : null;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** '2026-12-09' -> '9 December 2026', without time zones (a calendar date, not an instant). */
export function formatDate(iso: string | null | undefined): string | null {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : null;
}

/** An instant as '10 December 2026, 14:05 UTC' (UTC, so every reader sees the same text). null when unreadable. */
export function formatInstant(iso: string | null | undefined): string | null {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** The issuer's website as a link target: only an https:// address; anything else is shown as text. */
export function safeWebsite(url: string | null | undefined): string | null {
  if (!url || !url.startsWith('https://')) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}
