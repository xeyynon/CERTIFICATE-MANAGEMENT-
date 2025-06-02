// Lead (integration, 2026-12-10): in docker compose the mail catcher is `mail`, which forced STARTTLS
// and every send failed with ETLS. Plaintext to a non-local host is now an explicit, dev-only opt-in.
import { describe, expect, it } from 'vitest';
import { loadDeliveryConfig } from '../src/modules/delivery/config.js';
import { mustRequireTls } from '../src/modules/delivery/send.js';

describe('SMTP TLS policy', () => {
  it('requires STARTTLS for a non-local smtp:// host by default', () => {
    expect(mustRequireTls('smtp://mail.example.test:587', false)).toBe(true);
    expect(mustRequireTls('smtp://mail:1025', false)).toBe(true);
  });
  it('does not require it for this machine', () => {
    expect(mustRequireTls('smtp://127.0.0.1:1125', false)).toBe(false);
    expect(mustRequireTls('smtp://localhost:1125', false)).toBe(false);
  });
  it('allows plaintext only when SMTP_ALLOW_PLAINTEXT=true is set', () => {
    const base = { SMTP_URL: 'smtp://mail:1025', MAIL_FROM: 'a@b.test', PUBLIC_BASE_URL: 'https://x.test' };
    expect(loadDeliveryConfig(base).SMTP_ALLOW_PLAINTEXT).toBe(false);
    expect(loadDeliveryConfig({ ...base, SMTP_ALLOW_PLAINTEXT: 'true' }).SMTP_ALLOW_PLAINTEXT).toBe(true);
    expect(() => loadDeliveryConfig({ ...base, SMTP_ALLOW_PLAINTEXT: 'yes' })).toThrow(/SMTP_ALLOW_PLAINTEXT/);
    expect(mustRequireTls('smtp://mail:1025', true)).toBe(false);
  });
});
