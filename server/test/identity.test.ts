import { describe, expect, it } from 'vitest';
import { identityKey, normaliseName } from '../src/identity.js';

describe('recipient identity (DEC-014)', () => {
  it('uses e-mail first, lower-cased and trimmed', () => {
    expect(identityKey({ email: '  Priya.S@Example.COM ', externalId: 'R-1', fullName: 'Priya' })).toBe('e:priya.s@example.com');
  });
  it('falls back to the issuer id, case-sensitive', () => {
    expect(identityKey({ email: '', externalId: ' Ab-12 ', fullName: 'x' })).toBe('i:Ab-12');
    expect(identityKey({ externalId: 'ab-12', fullName: 'x' })).not.toBe(identityKey({ externalId: 'AB-12', fullName: 'x' }));
  });
  it('falls back to the normalised name, for Indic names too', () => {
    expect(identityKey({ fullName: '  Karthik   S ' })).toBe('n:karthik s');
    expect(identityKey({ fullName: 'கார்த்திகேயன்' })).toBe('n:' + 'கார்த்திகேயன்'.normalize('NFC'));
    // NFD and NFC forms of the same name are one identity.
    expect(normaliseName('é')).toBe(normaliseName('é'));
  });
  it('refuses a blank name with no e-mail or id', () => {
    expect(() => identityKey({ fullName: '   ' })).toThrow();
  });
});
