// Pure logic for the public verify page and the holder page (lane 9). No DOM, no fetch: tested in verify.test.ts.
import type { ApiError, ApiResult } from '../api/client';
import type { HolderDetails, VerifyAnswer } from '../api/public';

/** Same rule as the server's PUBLIC_ID: 22 base64url characters (128 random bits). */
export const PUBLIC_ID = /^[A-Za-z0-9_-]{22}$/;
const HOLDER_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * What a person types or pastes into "Check another": the bare id, or the verify link from the QR
 * (`https://<domain>/v/<id>`, with or without a trailing slash, query or fragment). null when it is neither.
 */
export function parsePublicIdInput(text: string): string | null {
  const t = text.trim();
  if (PUBLIC_ID.test(t)) return t;
  const m = /\/v\/([A-Za-z0-9_-]{22})\/?(?:[?#].*)?$/.exec(t);
  return m ? m[1]! : null;
}

/** The holder token from the e-mail link's fragment (`#t=<token>`); null when missing or malformed. */
export function readHolderToken(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const t = params.get('t');
  return t && HOLDER_TOKEN.test(t) ? t : null;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** '2026-12-09' -> '9 December 2026', without time zones (the date is a calendar date, not an instant). */
export function formatDate(iso: string | null | undefined): string | null {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null;
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : null;
}

/** An instant (ISO timestamp) as a local calendar date, e.g. the holder link's expiry. null when unreadable. */
export function formatInstantDate(iso: string | null | undefined, timeZone?: string): string | null {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone });
}

export type VerifyKind = VerifyAnswer['status'] | 'NOT_FOUND' | 'RATE_LIMITED' | 'NETWORK' | 'BOT_CHECK' | 'ERROR';

export type VerifyState = {
  kind: VerifyKind;
  /** The status word, shown large. */
  word: string;
  /** One plain sentence saying what it means for the reader. */
  meaning: string;
  /** Certificate facts are shown only for records that can be trusted. */
  facts: { holderName: string; role: string | null; eventName: string | null; issuer: NonNullable<VerifyAnswer['issuer']>; issuedOn: string | null } | null;
  replacedByPublicId: string | null;
  /** A failure to check (not an answer about the certificate): offer Try again. */
  canRetry: boolean;
};

const ANSWERS: Record<VerifyAnswer['status'], { word: string; meaning: string }> = {
  VALID: { word: 'Valid', meaning: 'The issuer’s record matches this certificate and its signature checks out.' },
  REVOKED: { word: 'Revoked', meaning: 'The issuer withdrew this certificate. It is no longer valid.' },
  REPLACED: { word: 'Replaced', meaning: 'The issuer replaced this certificate with a newer one. This one is no longer valid.' },
  INVALID: {
    word: 'Invalid',
    meaning: 'A record with this ID exists, but its signature does not check out. Do not trust this certificate, and tell the issuer.',
  },
};

/** Turns an API answer into one clear on-screen state. Anything unexpected is never shown as a certificate. */
export function verifyStateOf(result: ApiResult<VerifyAnswer>): VerifyState {
  const none = { facts: null, replacedByPublicId: null };
  if (!result.ok) return { ...none, ...failureOf(result.error) };
  const a = result.data;
  const known = a && Object.hasOwn(ANSWERS, a.status) ? ANSWERS[a.status] : undefined;
  if (!known)
    return { ...none, kind: 'ERROR', word: 'Could not check', meaning: 'The answer could not be read. This says nothing about whether the certificate is valid.', canRetry: true };
  const trusted = a.status !== 'INVALID' && a.holderName !== null && a.issuer !== null && typeof a.issuer === 'object';
  return {
    kind: a.status,
    ...known,
    facts: trusted ? { holderName: a.holderName!, role: a.role, eventName: a.eventName, issuer: a.issuer!, issuedOn: a.issuedOn } : null,
    replacedByPublicId: a.status === 'REPLACED' ? (a.replacedByPublicId ?? null) : null,
    canRetry: false,
  };
}

function failureOf(e: ApiError): Pick<VerifyState, 'kind' | 'word' | 'meaning' | 'canRetry'> {
  if (e.status === 404)
    return {
      kind: 'NOT_FOUND',
      word: 'Not found',
      meaning: 'No certificate has this ID. Compare the ID or link with the certificate; a certificate issued moments ago may not show yet.',
      canRetry: false,
    };
  if (e.status === 429)
    return { kind: 'RATE_LIMITED', word: 'Too many checks', meaning: 'This connection made many checks in a short time. Wait a minute, then try again.', canRetry: true };
  if (e.code === 'TURNSTILE_REQUIRED' || e.code === 'TURNSTILE_FAILED' || e.code === 'TURNSTILE_UNAVAILABLE')
    return {
      kind: 'BOT_CHECK',
      word: 'Could not check',
      meaning: 'Typed checks need a bot check that did not pass. Open the link or scan the QR code on the certificate instead.',
      canRetry: e.code === 'TURNSTILE_UNAVAILABLE',
    };
  if (e.status === 503)
    return {
      kind: 'ERROR',
      word: 'Could not check',
      meaning: 'The verification service is briefly unavailable. This says nothing about whether the certificate is valid. Try again in a minute.',
      canRetry: true,
    };
  if (e.status === 0)
    return { kind: 'NETWORK', word: 'Could not check', meaning: 'The verification server could not be reached. Check your connection and try again.', canRetry: true };
  return {
    kind: 'ERROR',
    word: 'Could not check',
    meaning: `${e.reason}. This says nothing about whether the certificate is valid.`,
    canRetry: true,
  };
}

/** Plain-language holder errors (page load and downloads). */
export function holderErrorOf(e: ApiError): string {
  if (e.status === 404) return 'This link has expired or is not valid. Ask the issuer to resend your certificate e-mail.';
  if (e.code === 'CERTIFICATE_REVOKED') return 'This certificate was revoked by the issuer, so its PDF is no longer available.';
  if (e.code === 'CERTIFICATE_REPLACED') return 'This certificate was replaced by a newer one, so its PDF is no longer available. Look for the newer certificate e-mail.';
  if (e.code === 'NOT_CONFIGURED') return 'The PDF cannot be made right now because the site address is not set up. Tell the issuer.';
  if (e.status === 429) return 'Too many requests from this connection. Wait a minute, then try again.';
  if (e.status === 0) return 'The server could not be reached. Check your connection and try again.';
  return `${e.reason}. Try again in a moment.`;
}

/**
 * The organisation's website as a link target: only an https:// address (the server stores only those,
 * but the public record is not signed for this field's format). Anything else is shown as text, never linked.
 */
export function safeWebsite(url: string | null | undefined): string | null {
  if (!url || !url.startsWith('https://')) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Downloads are offered only for a VALID certificate; otherwise the reason is shown beside the button. */
export function pdfBlockedReason(status: HolderDetails['status']): string | null {
  if (status === 'REVOKED') return 'Not available: this certificate was revoked.';
  if (status === 'REPLACED') return 'Not available: this certificate was replaced by a newer one.';
  return null;
}

/**
 * LinkedIn's Add-to-Profile button is a static link now: it no longer fills in certificate details
 * (research/02 F7), so the page shows the ID and link for the holder to paste.
 */
export const LINKEDIN_ADD_URL = 'https://www.linkedin.com/profile/add?startTask=CERTIFICATION_NAME';

export function downloadName(publicId: string, file: 'certificate.pdf' | 'credential.jwt'): string {
  return file === 'certificate.pdf' ? `certificate-${publicId}.pdf` : `credential-${publicId}.jwt`;
}
