import { describe, expect, it } from 'vitest';
import { PUBLIC_ID, hashHolderToken, holderTokenMatches, newHolderToken, newPublicId } from '../src/tokens.js';

describe('ids and holder tokens', () => {
  it('public ids are 22 base64url chars and do not repeat', () => {
    const ids = new Set(Array.from({ length: 1000 }, newPublicId));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(id).toMatch(PUBLIC_ID);
  });

  it('a token matches its hash until it expires, and nothing else matches', () => {
    const t = newHolderToken();
    const h = hashHolderToken(t);
    const later = new Date(Date.now() + 60_000);
    expect(holderTokenMatches(t, h, later)).toBe(true);
    expect(holderTokenMatches(newHolderToken(), h, later)).toBe(false);
    expect(holderTokenMatches(t, h, new Date(Date.now() - 1))).toBe(false);
    expect(holderTokenMatches(undefined, h, later)).toBe(false);
    expect(holderTokenMatches(t, null, later)).toBe(false);
    expect(holderTokenMatches('short', h, later)).toBe(false);
  });
});
