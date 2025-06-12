// Per-run e-mail text (contracts.ts EMAIL_PLACEHOLDERS). The server fills placeholders and always adds
// the holder link; this checks the text before upload so a typo isn't sent to 500 people.

export const EMAIL_PLACEHOLDERS = ['recipient.name', 'event.name', 'role', 'issuer.name', 'holder_link', 'verify_link'] as const;
export const EMAIL_SUBJECT_MAX = 200;
export const EMAIL_BODY_MAX = 5000;

/** Placeholders written in the text that the server doesn't know, e.g. {{name}}. */
export function unknownPlaceholders(text: string): string[] {
  const found = [...text.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1]!);
  return [...new Set(found.filter((p) => !(EMAIL_PLACEHOLDERS as readonly string[]).includes(p)))];
}

export function emailTextError(subject: string, body: string): string | null {
  if (subject.length > EMAIL_SUBJECT_MAX) return `Keep the subject to ${EMAIL_SUBJECT_MAX} characters`;
  if (body.length > EMAIL_BODY_MAX) return `Keep the message to ${EMAIL_BODY_MAX} characters`;
  const bad = unknownPlaceholders(`${subject}\n${body}`);
  if (bad.length) return `Unknown placeholder ${bad.map((b) => `{{${b}}}`).join(', ')}. Use only the ones listed.`;
  if (/\{\{|\}\}/.test(`${subject}${body}`.replace(/\{\{\s*[^}]*?\s*\}\}/g, ''))) return 'A placeholder is missing a {{ or }}';
  return null;
}

/** Fills placeholders for the review step's sample (the server does the real fill). */
export function fillSample(text: string, values: Partial<Record<(typeof EMAIL_PLACEHOLDERS)[number], string>>): string {
  return text.replace(/\{\{\s*([^}]*?)\s*\}\}/g, (all, k: string) => values[k as keyof typeof values] ?? all);
}
