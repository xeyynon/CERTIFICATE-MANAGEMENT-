// P2: pure rules of the partner API and webhooks (no database): SSRF address table, URL shape, key format,
// event ids, signature, retry schedule, the dev opt-in parsing.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { optionsFromEnv } from '../src/modules/partners/index.js';
import { API_KEY, hashApiKey, newApiKey, newWebhookSecret } from '../src/modules/partners/keys.js';
import { checkUrlShape, isBlockedAddress, resolvePublic, UrlNotAllowed, type Resolver } from '../src/modules/partners/ssrf.js';
import {
  BACKOFF_CAP_SECONDS,
  SEND_TIMEOUT_MS,
  backoffSeconds,
  eventIdFor,
  nextAfterFailure,
  signatureHeader,
} from '../src/modules/partners/webhooks.js';

describe('SSRF address rules', () => {
  it.each([
    '127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '169.254.0.1',
    '100.64.0.1', '0.0.0.0', '0.1.2.3', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255', '192.0.2.10', '198.18.0.1',
    '198.51.100.7', '203.0.113.9', '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1', 'fc00::1', 'fd00:ec2::254', 'fe80::1', 'ff02::1', '2001:db8::1', '2002:7f00:1::1', '2001::1', '3fff::1',
    'not-an-ip', '',
  ])('refuses %s', (addr) => {
    expect(isBlockedAddress(addr)).toBe(true);
  });

  it.each(['93.184.216.34', '8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e'])('allows public %s', (addr) => {
    expect(isBlockedAddress(addr)).toBe(false);
  });
});

describe('webhook URL shape', () => {
  const reason = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return err instanceof UrlNotAllowed ? err.reason : 'other';
    }
    return 'accepted';
  };

  it('must be https; http only with the dev opt-in', () => {
    expect(reason(() => checkUrlShape('http://hooks.example.test/x', false))).toBe('NOT_HTTPS');
    expect(reason(() => checkUrlShape('http://hooks.example.test/x', true))).toBe('accepted');
    expect(reason(() => checkUrlShape('https://hooks.example.test/x', false))).toBe('accepted');
    expect(reason(() => checkUrlShape('ftp://hooks.example.test/x', true))).toBe('NOT_HTTPS');
    expect(reason(() => checkUrlShape('file:///etc/passwd', true))).toBe('NOT_HTTPS');
    expect(reason(() => checkUrlShape('not a url', false))).toBe('BAD_URL');
  });

  it('refuses credentials in the URL', () => {
    expect(reason(() => checkUrlShape('https://user:pw@hooks.example.test/', false))).toBe('CREDENTIALS_IN_URL');
    expect(reason(() => checkUrlShape('https://user@hooks.example.test/', false))).toBe('CREDENTIALS_IN_URL');
  });

  it('IP spellings normalise before the check (decimal, short, hex, IPv6 brackets)', async () => {
    const none: Resolver = async () => {
      throw new Error('no DNS in this test');
    };
    for (const raw of ['https://2130706433/', 'https://127.1/', 'https://0x7f.1/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://169.254.169.254/latest/meta-data']) {
      const url = checkUrlShape(raw, false);
      await expect(resolvePublic(url.hostname.replace(/^\[(.*)\]$/, '$1'), none, false)).rejects.toMatchObject({ reason: 'BLOCKED_ADDRESS' });
    }
  });

  it('a name is refused when any of its addresses is private, and when it does not resolve', async () => {
    const mixed: Resolver = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    await expect(resolvePublic('hooks.example.test', mixed, false)).rejects.toMatchObject({ reason: 'BLOCKED_ADDRESS' });
    await expect(resolvePublic('hooks.example.test', async () => [], false)).rejects.toMatchObject({ reason: 'UNRESOLVABLE' });
    await expect(resolvePublic('hooks.example.test', async () => { throw new Error('ENOTFOUND'); }, false)).rejects.toMatchObject({ reason: 'UNRESOLVABLE' });
    const v6meta: Resolver = async () => [{ address: 'fd00:ec2::254', family: 6 }];
    await expect(resolvePublic('metadata.example.test', v6meta, false)).rejects.toMatchObject({ reason: 'BLOCKED_ADDRESS' });
    await expect(resolvePublic('hooks.example.test', async () => [{ address: '93.184.216.34', family: 4 }], false)).resolves.toHaveLength(1);
  });

  it('the dev opt-in lets private addresses through', async () => {
    await expect(resolvePublic('127.0.0.1', async () => [], true)).resolves.toEqual([{ address: '127.0.0.1', family: 4 }]);
  });
});

describe('WEBHOOK_ALLOW_PRIVATE', () => {
  it('is off unless exactly "true"', () => {
    expect(optionsFromEnv({}).allowPrivate).toBe(false);
    for (const v of ['1', 'TRUE', 'yes', 'true ', '']) expect(optionsFromEnv({ WEBHOOK_ALLOW_PRIVATE: v }).allowPrivate).toBe(false);
    expect(optionsFromEnv({ WEBHOOK_ALLOW_PRIVATE: 'true' }).allowPrivate).toBe(true);
  });

  it('the default rate limit is the contract one: 20 at once, 10 per second', () => {
    expect(optionsFromEnv({}).bucket).toEqual({ capacity: 20, refillPerSec: 10 });
  });
});

describe('API keys and secrets', () => {
  it('cmk_<8 lower-case alphanumerics>_<43 base64url>, stored as the SHA-256 of the whole key', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const { key, prefix, hash } = newApiKey();
      expect(key).toMatch(API_KEY);
      expect(key.startsWith(`cmk_${prefix}_`)).toBe(true);
      expect(prefix).toMatch(/^[a-z0-9]{8}$/);
      expect(hash).toBe(hashApiKey(key));
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      seen.add(key);
    }
    expect(seen.size).toBe(200);
  });

  it('the parser takes secrets containing _ and - and refuses near misses', () => {
    expect(API_KEY.test(`cmk_abcd1234_${'_'.repeat(20)}${'-'.repeat(23)}`)).toBe(true);
    for (const bad of ['', 'cmk_abcd1234', `cmk_ABCD1234_${'a'.repeat(43)}`, `cmk_abcd123_${'a'.repeat(43)}`, `cmk_abcd1234_${'a'.repeat(42)}`, `cmk_abcd1234_${'a'.repeat(43)} `, `xmk_abcd1234_${'a'.repeat(43)}`])
      expect(API_KEY.test(bad)).toBe(false);
  });

  it('webhook secrets are whsec_ + 256 random bits', () => {
    const s = newWebhookSecret();
    expect(s).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(newWebhookSecret()).not.toBe(s);
  });
});

describe('webhook events and signature', () => {
  it('the event id is a stable UUID per (type, certificate)', () => {
    const c = '6f1c8f0e-6d2b-4a53-9a0e-6f7a2b1c3d4e';
    const a = eventIdFor('certificate.issued', c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(eventIdFor('certificate.issued', c)).toBe(a);
    expect(eventIdFor('certificate.revoked', c)).not.toBe(a);
  });

  it('signature is t=<unix>,v1=<hex HMAC-SHA256(secret, t.body)>, checked independently', () => {
    const secret = 'whsec_' + 'A'.repeat(43);
    const body = '{"id":"x","type":"certificate.issued"}';
    const header = signatureHeader(secret, 1_765_000_000, body);
    const expected = createHmac('sha256', secret).update(`1765000000.${body}`).digest('hex');
    expect(header).toBe(`t=1765000000,v1=${expected}`);
  });
});

describe('retry schedule', () => {
  it('doubles from 10 s and caps at 5 minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 50].map(backoffSeconds)).toEqual([10, 20, 40, 80, 160, 300, 300, 300]);
    expect(BACKOFF_CAP_SECONDS).toBe(300);
    expect(SEND_TIMEOUT_MS).toBe(5000);
  });

  it('gives up (FAILED) when the next try would fall past the 24 h window, and takes about 290 attempts to get there', () => {
    const start = 0;
    const until = start + 24 * 3600 * 1000;
    expect(nextAfterFailure(1, start, until)).toEqual({ status: 'PENDING', delaySeconds: 10 });
    expect(nextAfterFailure(9, until - 299_000, until)).toEqual({ status: 'FAILED' });
    expect(nextAfterFailure(9, until - 300_000, until)).toEqual({ status: 'PENDING', delaySeconds: 300 });
    let t = start;
    let attempts = 0;
    for (;;) {
      attempts++;
      const n = nextAfterFailure(attempts, t, until);
      if (n.status === 'FAILED') break;
      t += n.delaySeconds * 1000;
    }
    expect(attempts).toBeGreaterThan(280);
    expect(attempts).toBeLessThan(300);
    expect(until - t).toBeLessThan(300_000);
  });
});
