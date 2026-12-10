import { describe, expect, it } from 'vitest';
import { errorFields } from '../src/log.js';

describe('errorFields never logs data', () => {
  it('keeps the Postgres code and constraint from a wrapped query error, drops message, params and detail', () => {
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint "x"'), {
      code: '23505',
      constraint: 'certificates_one_valid',
      table: 'certificates',
      detail: 'Key (holder_name)=(Priya Sharma) already exists.',
    });
    const drizzleError = Object.assign(
      new Error('Failed query: insert into "certificates" values ($1, $2)\nparams: Priya Sharma,+919876543210'),
      { name: 'DrizzleQueryError', cause: pgError },
    );

    const fields = errorFields(drizzleError);
    expect(fields).toEqual({ error: 'DrizzleQueryError', code: '23505', table: 'certificates', constraint: 'certificates_one_valid' });
    const line = JSON.stringify(fields);
    expect(line).not.toContain('Priya');
    expect(line).not.toContain('+91');
  });

  it('handles non-errors', () => {
    expect(errorFields('boom')).toEqual({ error: 'string' });
    expect(errorFields(undefined)).toEqual({ error: 'undefined' });
  });
});
