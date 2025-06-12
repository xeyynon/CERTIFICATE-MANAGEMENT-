import { describe, expect, it } from 'vitest';
import { errorSentence, nextStep } from './errors';

describe('error copy', () => {
  it('says what to do for each kind of failure', () => {
    expect(nextStep({ status: 0, reason: '' })).toMatch(/connection/);
    expect(nextStep({ status: 404, reason: '' })).toMatch(/removed/);
    expect(nextStep({ status: 503, reason: '' })).toMatch(/minute/);
    expect(nextStep({ status: 413, reason: '' })).toMatch(/smaller file/);
  });
  it('joins the cause and the next step into one sentence', () => {
    expect(errorSentence({ status: 0, reason: 'The server could not be reached' })).toBe(
      'The server could not be reached. Check the connection, then try again.',
    );
  });
});
