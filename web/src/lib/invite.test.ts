import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetInviteToken, readInviteToken, tokenFromHash } from './invite';

const TOKEN = 'a'.repeat(21) + '_-' + 'Z9'.repeat(10);

describe('tokenFromHash', () => {
  it('reads t= from the fragment', () => {
    expect(tokenFromHash(`#t=${TOKEN}`)).toBe(TOKEN);
    expect(tokenFromHash(`#x=1&t=${TOKEN}`)).toBe(TOKEN);
  });
  it('refuses anything that is not a base64url token', () => {
    expect(tokenFromHash('')).toBeNull();
    expect(tokenFromHash('#t=short')).toBeNull();
    expect(tokenFromHash(`#t=${TOKEN}<script>`)).toBeNull();
  });
});

describe('readInviteToken', () => {
  const mem = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  });
  afterEach(() => mem.clear());

  it('keeps the token across sign-in, when the address no longer has it', () => {
    expect(readInviteToken(`#t=${TOKEN}`)).toBe(TOKEN);
    expect(readInviteToken('')).toBe(TOKEN);
  });
  it('forgets it after accepting or declining', () => {
    readInviteToken(`#t=${TOKEN}`);
    forgetInviteToken();
    expect(readInviteToken('')).toBeNull();
  });
});
