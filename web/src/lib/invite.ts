// The invitation token from /join#t=<token>. The fragment never reaches a server log or a Referer; the
// token is kept in this tab's sessionStorage only so that it survives signing in or creating an account,
// and is forgotten once the invitation is accepted or declined.

const KEY = 'cm:invite:v1';
/** 256-bit tokens in base64url are 43 characters; allow some slack, nothing else. */
const TOKEN = /^[A-Za-z0-9_-]{20,200}$/;

/** The token in a URL fragment such as "#t=abc", or null. Other fragment parameters are ignored. */
export function tokenFromHash(hash: string): string | null {
  const t = new URLSearchParams(hash.replace(/^#/, '')).get('t');
  return t && TOKEN.test(t) ? t : null;
}

function store(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null; // storage blocked: the token then lives only as long as the page
  }
}

/** A token in the fragment wins and is remembered; otherwise the one remembered earlier in this tab. */
export function readInviteToken(hash: string): string | null {
  const fromHash = tokenFromHash(hash);
  const s = store();
  if (fromHash) {
    s?.setItem(KEY, fromHash);
    return fromHash;
  }
  const kept = s?.getItem(KEY) ?? null;
  return kept && TOKEN.test(kept) ? kept : null;
}

export function forgetInviteToken(): void {
  store()?.removeItem(KEY);
}
