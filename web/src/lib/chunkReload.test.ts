import { describe, expect, it } from 'vitest';
import { isChunkError, shouldReload } from './chunkReload';

describe('isChunkError', () => {
  it('recognises failed dynamic imports in Chrome, Firefox and Safari wording', () => {
    expect(isChunkError(new TypeError('Failed to fetch dynamically imported module: /assets/x.js'))).toBe(true);
    expect(isChunkError(new TypeError('error loading dynamically imported module'))).toBe(true);
    expect(isChunkError(new TypeError('Importing a module script failed.'))).toBe(true);
  });
  it('ignores ordinary errors', () => {
    expect(isChunkError(new Error('Cannot read properties of undefined'))).toBe(false);
  });
});

describe('shouldReload', () => {
  it('reloads when there is no earlier stamp', () => {
    expect(shouldReload(null, 1_000_000)).toBe(true);
  });
  it('does not reload twice within a minute', () => {
    expect(shouldReload('1000000', 1_030_000)).toBe(false);
    expect(shouldReload('1000000', 1_061_000)).toBe(true);
  });
  it('treats a garbled stamp as no stamp', () => {
    expect(shouldReload('abc', 5)).toBe(true);
  });
});
