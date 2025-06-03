import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const APP = 'postgres://cm_app:test_pw@127.0.0.1:5442/db';
const VERIFY = 'postgres://cm_verify:test_pw@127.0.0.1:5442/db';

describe('config gives each ROLE only its own credential', () => {
  it('web/worker/all need DATABASE_URL as cm_app', () => {
    expect(loadConfig({ ROLE: 'web', DATABASE_URL: APP }).ROLE).toBe('web');
    expect(() => loadConfig({ ROLE: 'worker' })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ROLE: 'all', DATABASE_URL: 'postgres://cm_owner:x@h/db' })).toThrow(/cm_app/);
  });

  it('verify needs VERIFY_DATABASE_URL as cm_verify and refuses the app URL', () => {
    expect(loadConfig({ ROLE: 'verify', VERIFY_DATABASE_URL: VERIFY }).ROLE).toBe('verify');
    expect(() => loadConfig({ ROLE: 'verify', VERIFY_DATABASE_URL: VERIFY, DATABASE_URL: APP })).toThrow(/least privilege/);
    expect(() => loadConfig({ ROLE: 'verify', VERIFY_DATABASE_URL: APP })).toThrow(/cm_verify/);
  });

  it('error names the variables, never their values', () => {
    try {
      loadConfig({ ROLE: 'all', DATABASE_URL: 'postgres://cm_owner:super_secret_pw@h/db' });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain('super_secret_pw');
    }
  });
});
