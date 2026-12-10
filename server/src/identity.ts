// Who a recipient is, for duplicate detection (lead-owned; DEC-014). The same identity may hold one VALID
// certificate per (organisation, event, role). E-mail first, then an ID the issuer supplies, then the name.

export type IdentityInput = { email?: string | null; externalId?: string | null; fullName: string };

/** Case-insensitive, whitespace-collapsed, Unicode-normalised text, for comparing names. */
export function normaliseName(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en');
}

/**
 * `e:<email lower-cased>` when an e-mail is given, else `i:<id as typed, trimmed>` (IDs compare
 * case-sensitively, DIVA DEC-008), else `n:<normalised name>`. Never empty.
 */
export function identityKey({ email, externalId, fullName }: IdentityInput): string {
  const e = email?.trim();
  if (e) return `e:${e.toLowerCase()}`;
  const id = externalId?.trim();
  if (id) return `i:${id}`;
  const n = normaliseName(fullName);
  if (!n) throw new Error('identityKey: a recipient needs a name');
  return `n:${n}`;
}
