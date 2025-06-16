// Form checks shared by screens. Each returns the message to show, or null when the value is fine.
// The server validates again; these only save a round trip and say what to fix.

export const REVOKE_REASON_MIN = 3;
export const PASSWORD_MIN = 8; // Better Auth's default minimum
export const PASSWORD_MAX = 128;

export function revokeReasonError(reason: string): string | null {
  return reason.trim().length >= REVOKE_REASON_MIN ? null : `Write a reason of at least ${REVOKE_REASON_MIN} characters`;
}

export function requiredError(value: string, what: string): string | null {
  return value.trim() ? null : `Enter ${what}`;
}

export function emailError(email: string): string | null {
  const v = email.trim();
  if (!v) return 'Enter your e-mail address';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : 'Enter an e-mail address like name@college.edu';
}

export function passwordError(password: string): string | null {
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters`;
  return null;
}

/** Template background files. Kept in one place so the copy and the check agree. */
export const TEMPLATE_FORMATS = { accept: '.png,.jpg,.jpeg', words: 'PNG or JPEG' } as const;
/** Server limits (templates/image.ts, batches/index.ts, batches/sheet.ts). */
export const TEMPLATE_MAX_MB = 10;
export const SHEET_MAX_MB = 5;
export const SHEET_MAX_ROWS = 10_000;
/** Recipient sheets. */
export const SHEET_FORMATS = { accept: '.csv,.xlsx', words: 'CSV or Excel (.xlsx)' } as const;

/** Checks the file's extension against an accept list such as ".csv,.xlsx". */
export function fileTypeError(name: string | undefined, formats: { accept: string; words: string }): string | null {
  if (!name) return 'Choose a file';
  const ext = name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0];
  return ext && formats.accept.split(',').includes(ext) ? null : `This file is not a ${formats.words} file`;
}

/** Optional website: empty is fine; otherwise a full https:// address (the server accepts https only). */
export function websiteError(url: string): string | null {
  const v = url.trim();
  if (!v) return null;
  if (!/^https:\/\//i.test(v)) return 'Use the full address starting with https://';
  try {
    return new URL(v).hostname.includes('.') ? null : 'Enter a web address like https://club.example.org';
  } catch {
    return 'Enter a web address like https://club.example.org';
  }
}

/** Optional e-mail: empty is fine. */
export const optionalEmailError = (email: string) => (email.trim() ? emailError(email) : null);

/** Google Sheets "publish to web" or export CSV links only (the server fetches docs.google.com only). */
export function sheetLinkError(url: string): string | null {
  const v = url.trim();
  if (!v) return 'Paste the link to the published sheet';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return 'Paste the full link, starting with https://docs.google.com/';
  }
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com') return 'Only Google Sheets links (https://docs.google.com/...) can be read';
  return u.pathname.startsWith('/spreadsheets/') ? null : 'This is not a Google Sheets link; it should contain /spreadsheets/';
}

/** Webhook endpoints must be https (the server also refuses private and local addresses). */
export function webhookUrlError(url: string): string | null {
  const v = url.trim();
  if (!v) return 'Enter the address that should receive the events';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return 'Enter a full address like https://hr.example.com/hooks/certificates';
  }
  return u.protocol === 'https:' ? null : 'Use an https:// address; plain http is refused';
}
