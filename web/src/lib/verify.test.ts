// Run from web/: npx vitest run src/lib/verify.test.ts (node environment; no DOM).
import { describe, expect, it } from 'vitest';
import type { ApiResult } from '../api/client';
import type { VerifyAnswer } from '../api/public';
import { downloadName, formatDate, formatInstantDate, holderErrorOf, parsePublicIdInput, pdfBlockedReason, readHolderToken, safeWebsite, verifyStateOf } from './verify';

const ID = 'AbCdEfGhIjKlMnOpQr_-12';
const TOKEN = 'x'.repeat(43);
const ok = (data: VerifyAnswer): ApiResult<VerifyAnswer> => ({ ok: true, data });
const fail = (status: number, code: string, reason = 'Reason'): ApiResult<VerifyAnswer> => ({ ok: false, error: { status, code, reason } });
const facts = {
  issuer: { name: 'Example Institute', kind: 'institute', website: 'https://institute.example.in' },
  eventName: 'Data Analytics Hackathon 2026',
  role: 'Winner',
  holderName: 'प्रिया शर्मा',
  issuedOn: '2026-12-09',
};
const noFacts = { issuer: null, eventName: null, role: null, holderName: null, issuedOn: null };

describe('parsePublicIdInput', () => {
  it('accepts the bare id, trimmed', () => {
    expect(parsePublicIdInput(`  ${ID} `)).toBe(ID);
  });
  it('accepts a pasted verify link, with a trailing slash, query or fragment', () => {
    expect(parsePublicIdInput(`https://verify.example.in/v/${ID}`)).toBe(ID);
    expect(parsePublicIdInput(`https://verify.example.in/v/${ID}/`)).toBe(ID);
    expect(parsePublicIdInput(`verify.example.in/v/${ID}?utm=x#top`)).toBe(ID);
  });
  it('refuses short numbers, long ids and holder links', () => {
    expect(parsePublicIdInput('CERT-2026-000001')).toBeNull();
    expect(parsePublicIdInput(`${ID}x`)).toBeNull();
    expect(parsePublicIdInput(`https://verify.example.in/v/${ID}x`)).toBeNull();
    expect(parsePublicIdInput(`https://verify.example.in/h/${ID}#t=${TOKEN}`)).toBeNull();
    expect(parsePublicIdInput('')).toBeNull();
  });
});

describe('readHolderToken', () => {
  it('reads t from the fragment', () => {
    expect(readHolderToken(`#t=${TOKEN}`)).toBe(TOKEN);
  });
  it('is null when missing or malformed', () => {
    expect(readHolderToken('')).toBeNull();
    expect(readHolderToken('#t=short')).toBeNull();
    expect(readHolderToken(`#x=${TOKEN}`)).toBeNull();
  });
});

describe('formatDate', () => {
  it('formats a calendar date with no time-zone shift', () => {
    expect(formatDate('2026-12-09')).toBe('9 December 2026');
    expect(formatDate('2027-01-01')).toBe('1 January 2027');
  });
  it('is null for missing or impossible values, never "Invalid Date"', () => {
    expect(formatDate(null)).toBeNull();
    expect(formatDate('2026-13-01')).toBeNull();
    expect(formatDate('yesterday')).toBeNull();
  });
});

describe('formatInstantDate', () => {
  it('shows an instant as the local calendar date (IST is UTC+5:30)', () => {
    expect(formatInstantDate('2026-12-16T20:00:00.000Z', 'Asia/Kolkata')).toBe('17 December 2026');
    expect(formatInstantDate('2026-12-16T20:00:00.000Z', 'UTC')).toBe('16 December 2026');
  });
  it('is null for missing or unreadable values', () => {
    expect(formatInstantDate(null)).toBeNull();
    expect(formatInstantDate('not a date')).toBeNull();
  });
});

describe('verifyStateOf: one distinct state per outcome', () => {
  it('VALID shows the facts: organisation, event and role', () => {
    const s = verifyStateOf(ok({ status: 'VALID', ...facts }));
    expect(s).toMatchObject({ kind: 'VALID', word: 'Valid', canRetry: false });
    expect(s.facts).toEqual(facts);
  });
  it('REVOKED and REPLACED are never shown as valid; REPLACED carries the new id', () => {
    expect(verifyStateOf(ok({ status: 'REVOKED', ...facts })).word).toBe('Revoked');
    const r = verifyStateOf(ok({ status: 'REPLACED', ...facts, replacedByPublicId: ID }));
    expect(r).toMatchObject({ kind: 'REPLACED', word: 'Replaced', replacedByPublicId: ID });
  });
  it('INVALID shows no facts even if some were sent', () => {
    expect(verifyStateOf(ok({ status: 'INVALID', ...facts })).facts).toBeNull();
  });
  it('a revoked record whose signature failed (null facts) shows no facts', () => {
    const s = verifyStateOf(ok({ status: 'REVOKED', ...noFacts }));
    expect(s).toMatchObject({ kind: 'REVOKED', facts: null });
  });
  it('a record without an issuer is never shown as trusted facts', () => {
    expect(verifyStateOf(ok({ status: 'VALID', ...facts, issuer: null })).facts).toBeNull();
  });
  it('503 (the service is down) is a failure to check with Try again, never an answer about the certificate', () => {
    const s = verifyStateOf(fail(503, 'UNAVAILABLE'));
    expect(s).toMatchObject({ kind: 'ERROR', facts: null, canRetry: true });
    expect(s.meaning).toMatch(/briefly unavailable.*says nothing about whether the certificate is valid/);
  });
  it('an unknown status is never presented as a certificate', () => {
    const s = verifyStateOf(ok({ status: 'MAYBE' as VerifyAnswer['status'], ...facts }));
    expect(s).toMatchObject({ kind: 'ERROR', facts: null, canRetry: true });
  });
  it('404, 429, network, bot check and other errors each get their own state', () => {
    const kinds = [fail(404, 'NOT_FOUND'), fail(429, 'RATE_LIMITED'), fail(0, 'NETWORK'), fail(403, 'TURNSTILE_REQUIRED'), fail(500, 'INTERNAL')].map(
      (r) => verifyStateOf(r).kind,
    );
    expect(kinds).toEqual(['NOT_FOUND', 'RATE_LIMITED', 'NETWORK', 'BOT_CHECK', 'ERROR']);
    expect(new Set(kinds.map((k) => k)).size).toBe(5);
  });
  it('NOT_FOUND is an answer (no retry); a network failure is not (retry)', () => {
    expect(verifyStateOf(fail(404, 'NOT_FOUND')).canRetry).toBe(false);
    expect(verifyStateOf(fail(0, 'NETWORK')).canRetry).toBe(true);
  });
  it('an unexpected error says it is not a judgement on the certificate', () => {
    expect(verifyStateOf(fail(500, 'INTERNAL', 'The server answered 500')).meaning).toMatch(/says nothing about whether the certificate is valid/);
  });
});

describe('safeWebsite', () => {
  it('links only https addresses', () => {
    expect(safeWebsite('https://institute.example.in/about')).toBe('https://institute.example.in/about');
    for (const bad of ['http://institute.example.in', 'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', '//evil.example', 'https://', ' https://x.example', '', null, undefined])
      expect(safeWebsite(bad), String(bad)).toBeNull();
  });
});

describe('holder messages', () => {
  it('an expired or wrong link tells the holder to ask the issuer to resend', () => {
    expect(holderErrorOf({ status: 404, code: 'NOT_FOUND', reason: 'Not found' })).toMatch(/Ask the issuer to resend/);
  });
  it('revoked and replaced PDFs say why', () => {
    expect(holderErrorOf({ status: 409, code: 'CERTIFICATE_REVOKED', reason: 'x' })).toMatch(/revoked/);
    expect(holderErrorOf({ status: 409, code: 'CERTIFICATE_REPLACED', reason: 'x' })).toMatch(/replaced/);
    expect(pdfBlockedReason('VALID')).toBeNull();
    expect(pdfBlockedReason('REVOKED')).toMatch(/revoked/);
  });
  it('download file names carry the public id', () => {
    expect(downloadName(ID, 'certificate.pdf')).toBe(`certificate-${ID}.pdf`);
    expect(downloadName(ID, 'credential.jwt')).toBe(`credential-${ID}.jwt`);
  });
});
