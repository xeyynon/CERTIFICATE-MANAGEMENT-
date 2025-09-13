import { describe, expect, it } from 'vitest';
import { columnKey, fieldLabel } from './fieldKeys';

describe('field keys', () => {
  it('names built-in keys in plain words', () => {
    expect(fieldLabel('recipient.full_name')).toBe('Recipient name');
    expect(fieldLabel('qr')).toBe('QR code (verify link)');
    expect(fieldLabel('event.dates')).toBe('Event dates');
    expect(fieldLabel('programme.credential_title')).toBe('programme.credential_title');
  });
  it('names sheet columns by their column', () => {
    expect(fieldLabel('fields.grade')).toBe('Sheet column: grade');
    expect(columnKey('  grade ')).toBe('fields.grade');
    expect(columnKey('   ')).toBeNull();
  });
});
