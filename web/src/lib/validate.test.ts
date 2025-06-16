import { describe, expect, it } from 'vitest';
import { emailError, fileTypeError, passwordError, requiredError, revokeReasonError, SHEET_FORMATS, sheetLinkError, TEMPLATE_FORMATS, webhookUrlError } from './validate';

describe('revokeReasonError', () => {
  it('needs at least 3 characters after trimming', () => {
    expect(revokeReasonError('ab')).toMatch(/at least 3/);
    expect(revokeReasonError('  ab  ')).toMatch(/at least 3/);
    expect(revokeReasonError('abc')).toBeNull();
  });
});

describe('sign-up checks', () => {
  it('requires an e-mail address with an @ and a dot', () => {
    expect(emailError('')).toMatch(/Enter/);
    expect(emailError('name@college')).toMatch(/like/);
    expect(emailError('name@college.edu')).toBeNull();
  });
  it('requires 8 to 128 characters of password', () => {
    expect(passwordError('1234567')).toMatch(/at least 8/);
    expect(passwordError('12345678')).toBeNull();
    expect(passwordError('x'.repeat(129))).toMatch(/at most/);
  });
  it('requires non-blank text', () => {
    expect(requiredError('  ', 'a name')).toBe('Enter a name');
    expect(requiredError('கார்த்திகேயன் சுப்பிரமணியம்', 'a name')).toBeNull();
  });
});

describe('fileTypeError', () => {
  it('accepts CSV and XLSX sheets in any letter case', () => {
    expect(fileTypeError('students.CSV', SHEET_FORMATS)).toBeNull();
    expect(fileTypeError('students.xlsx', SHEET_FORMATS)).toBeNull();
  });
  it('refuses other files with the accepted formats in words', () => {
    expect(fileTypeError('students.xls', SHEET_FORMATS)).toBe('This file is not a CSV or Excel (.xlsx) file');
    expect(fileTypeError('certificate.docx', TEMPLATE_FORMATS)).toMatch(/PNG or JPEG/);
    expect(fileTypeError('certificate.pdf', TEMPLATE_FORMATS)).toMatch(/PNG or JPEG/);
    expect(fileTypeError(undefined, TEMPLATE_FORMATS)).toBe('Choose a file');
  });
});

describe('organisation profile checks', () => {
  it('accepts an empty or https website and refuses http or bare names', async () => {
    const { websiteError, optionalEmailError } = await import('./validate');
    expect(websiteError('')).toBeNull();
    expect(websiteError('https://club.example.org')).toBeNull();
    expect(websiteError('http://club.example.org')).toMatch(/https/);
    expect(websiteError('https://localhost')).toMatch(/like/);
    expect(optionalEmailError('')).toBeNull();
    expect(optionalEmailError('hello@')).toMatch(/like/);
  });
});

describe('sheetLinkError', () => {
  it('accepts only https Google Sheets links', () => {
    expect(sheetLinkError('https://docs.google.com/spreadsheets/d/e/2PACX-1vT/pub?output=csv')).toBeNull();
    expect(sheetLinkError('http://docs.google.com/spreadsheets/d/x/pub?output=csv')).toMatch(/Only Google Sheets/);
    expect(sheetLinkError('https://example.com/spreadsheets/x.csv')).toMatch(/Only Google Sheets/);
    expect(sheetLinkError('https://docs.google.com/document/d/x')).toMatch(/not a Google Sheets link/);
    expect(sheetLinkError('docs.google.com/spreadsheets/d/x')).toMatch(/full link/);
    expect(sheetLinkError('  ')).toMatch(/Paste the link/);
  });
});

describe('webhookUrlError', () => {
  it('refuses plain http and anything that is not an address', () => {
    expect(webhookUrlError('https://hr.example.com/hooks')).toBeNull();
    expect(webhookUrlError('http://hr.example.com/hooks')).toMatch(/https/);
    expect(webhookUrlError('hr.example.com')).toMatch(/full address/);
    expect(webhookUrlError('')).toMatch(/Enter the address/);
  });
});
