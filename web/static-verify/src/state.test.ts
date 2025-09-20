// Copy and location parsing for the static verify page (no DOM).
import { describe, expect, it } from 'vitest';
import type { Kind } from './check';
import { formatDate, formatInstant, idFromLocation, parsePublicIdInput, safeWebsite, viewOf } from './state';

const ID = 'AbCdEfGhIjKlMnOpQrSt_-';

describe('where the page reads the id', () => {
  it('reads /v/<id>, /v/<id>/ and /?id=<id>', () => {
    expect(idFromLocation(`/v/${ID}`, '')).toBe(ID);
    expect(idFromLocation(`/v/${ID}/`, '')).toBe(ID);
    expect(idFromLocation('/', `?id=${ID}`)).toBe(ID);
    expect(idFromLocation('/index.html', `?id=%20${ID}%20`)).toBe(ID);
  });

  it('no id asked for is undefined; an id that cannot be one is null (shown as a message, never fetched)', () => {
    expect(idFromLocation('/', '')).toBeUndefined();
    expect(idFromLocation('/v/short', '')).toBeNull();
    expect(idFromLocation('/', '?id=../../.well-known/jwks')).toBeNull();
    expect(idFromLocation('/v/%E0%A4%A', '')).toBeNull();
  });

  it('"Check a certificate" takes the bare id or a verify link from any host', () => {
    expect(parsePublicIdInput(`  ${ID} `)).toBe(ID);
    expect(parsePublicIdInput(`https://certs.example.test/v/${ID}`)).toBe(ID);
    expect(parsePublicIdInput(`https://certs.example.test/v/${ID}/?utm=x#top`)).toBe(ID);
    expect(parsePublicIdInput('https://certs.example.test/v/short')).toBeNull();
    expect(parsePublicIdInput('')).toBeNull();
  });
});

describe('what each outcome says', () => {
  it('answers about the certificate never offer Try again; failures to check do, except an unsupported browser', () => {
    const retry = (k: Kind) => viewOf({ kind: k }).canRetry;
    expect((['VALID', 'REVOKED', 'REPLACED', 'INVALID', 'NOT_FOUND', 'UNSUPPORTED'] as const).map(retry)).toEqual([false, false, false, false, false, false]);
    expect(retry('NETWORK')).toBe(true);
    expect(retry('UNAVAILABLE')).toBe(true);
  });

  it('failures to check say "Could not check" and that it says nothing about validity; answers use the main page words', () => {
    expect(viewOf({ kind: 'UNAVAILABLE' })).toMatchObject({ word: 'Could not check', meaning: expect.stringContaining('says nothing about whether the certificate is valid') });
    expect(viewOf({ kind: 'NETWORK' }).word).toBe('Could not check');
    expect(viewOf({ kind: 'UNSUPPORTED' }).meaning).toContain('browser');
    expect(viewOf({ kind: 'VALID' }).word).toBe('Valid');
    expect(viewOf({ kind: 'REVOKED' }).meaning).toBe('The issuer withdrew this certificate. It is no longer valid.');
    expect(viewOf({ kind: 'INVALID' }).meaning).toContain('Do not trust this certificate');
    expect(viewOf({ kind: 'NOT_FOUND' }).meaning).toContain('may not show here yet');
  });

  it('dates read as calendar dates; the list time in UTC; only https websites become links', () => {
    expect(formatDate('2026-12-09')).toBe('9 December 2026');
    expect(formatDate('2026-13-09')).toBeNull();
    expect(formatInstant('2026-12-10T08:30:00.000Z')).toBe('10 December 2026, 08:30 UTC');
    expect(formatInstant('not a date')).toBeNull();
    expect(safeWebsite('https://iit.example.test')).toBe('https://iit.example.test');
    expect(safeWebsite('javascript:alert(1)')).toBeNull();
    expect(safeWebsite('http://iit.example.test')).toBeNull();
  });
});
