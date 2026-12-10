// E-mail delivery (lane 8, wave-2 W3). Real Postgres (cm_test_w3, migrations 0001,0002,0003,0009), a fake
// mail transport, and nodemailer's stream transport for raw-header checks.
import nodemailer from 'nodemailer';
import addressparser from 'nodemailer/lib/addressparser';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, ModuleContext, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { QUEUES, createBoss } from '../src/jobs.js';
import { loadDeliveryConfig, type DeliveryConfig } from '../src/modules/delivery/config.js';
import { RESEND_LIMIT_PER_HOUR, createDeliveryQueue, deliveryModule } from '../src/modules/delivery/index.js';
import {
  DEFAULT_BODY,
  DEFAULT_SUBJECT,
  DeliveryRetry,
  fromHeader,
  HOLDER_LINK_DAYS,
  JOB_OPTIONS,
  MAX_ATTEMPTS,
  buildCertificateEmail,
  createMailTransport,
  sendCertificateEmail,
  type MailTransport,
} from '../src/modules/delivery/send.js';
import { identityKey } from '../src/identity.js';
import { holderTokenMatches, newPublicId } from '../src/tokens.js';
import { urls } from './db-urls.js';

const TAMIL = 'கார்த்திகேயன் சுப்பிரமணியம்';
const HINDI = 'प्रिया शर्मा';
const LONG = 'Venkatanarasimharajuvaripeta Subrahmanya '.repeat(3).slice(0, 120);
const ORG = 'Synthetic College <Main>';
const EVENT = 'Hackathon & "Ideas" 2026';

let owner: pg.Client;
let appPool: Pool;
let boss: PgBoss;
let tenantA: string;
let tenantB: string;
const ctx = () => ({ role: 'worker', pool: appPool, services: {} as Services }) as ModuleContext;

const config: DeliveryConfig = loadDeliveryConfig({
  SMTP_URL: 'smtp://127.0.0.1:1125',
  MAIL_FROM: 'Certificates <certificates@certs.example.test>',
  PUBLIC_BASE_URL: 'https://certs.example.test/',
});

/** Records every message; `fail` (if set) is thrown instead of sending. */
function fakeTransport() {
  const sent: Array<{ from: unknown; to: string; subject: string; text: string; html: string; messageId: string }> = [];
  const t: MailTransport & { sent: typeof sent; fail?: unknown } = {
    sent,
    async sendMail(m) {
      if (t.fail) throw t.fail;
      sent.push({ from: m.from, to: String(m.to), subject: String(m.subject), text: String(m.text), html: String(m.html), messageId: String(m.messageId) });
      return {};
    },
  };
  return t;
}
const tokenOf = (text: string) => /#t=([A-Za-z0-9_-]{43})/.exec(text)![1]!;

// ---------- fixtures ----------
type Fixture = { eventId: string; role: string; templateVersionId: string; batchId: string; statusListId: string; row: number };
const fixtures = new Map<string, Fixture>();
type RunText = { role?: string; subject?: string | null; body?: string | null };

async function newBatch(tenantId: string, run: RunText = {}): Promise<Fixture> {
  const role = run.role ?? 'Winner';
  return withTenant(appPool, tenantId, async ({ client }) => {
    const one = async (sql: string, params: unknown[]) => (await client.query<{ id: string }>(sql, params)).rows[0]!.id;
    const eventId = await one(`INSERT INTO events (tenant_id, name, kind) VALUES ($1, $2, 'hackathon') RETURNING id`, [tenantId, EVENT]);
    const templateId = await one(`INSERT INTO templates (tenant_id, name) VALUES ($1, 'T') RETURNING id`, [tenantId]);
    const templateVersionId = await one(
      `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
       VALUES ($1, $2, 1, 'k', 's', 842, 595, '{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
      [tenantId, templateId],
    );
    const batchId = await one(
      `INSERT INTO batches (tenant_id, event_id, template_version_id, role, email_subject, email_body, name, row_count, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'B', 0, 'user-1') RETURNING id`,
      [tenantId, eventId, templateVersionId, role, run.subject ?? null, run.body ?? null],
    );
    const statusListId = await one(`INSERT INTO status_lists (tenant_id, bits) VALUES ($1, $2) RETURNING id`, [tenantId, Buffer.alloc(16384)]);
    return { eventId, role, templateVersionId, batchId, statusListId, row: 1 };
  });
}

async function newCertificate(tenantId: string, fullName: string, email: string | null, f?: Fixture) {
  let fx = f ?? fixtures.get(tenantId);
  if (!fx) fixtures.set(tenantId, (fx = await newBatch(tenantId)));
  const row = ++fx.row;
  const publicId = newPublicId();
  const certificateId = await withTenant(appPool, tenantId, async ({ client }) => {
    const key = identityKey({ email, externalId: `ext-${row}`, fullName });
    const r = await client.query<{ id: string }>(
      `INSERT INTO recipients (tenant_id, batch_id, row_number, external_id, full_name, email, identity_key) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [tenantId, fx.batchId, row, `ext-${row}`, fullName, email, key],
    );
    const c = await client.query<{ id: string }>(
      `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status_list_id, status_index, credential_jwt, kid)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'x.y.z', 'kid-test-1') RETURNING id`,
      [tenantId, fx.batchId, r.rows[0]!.id, fx.eventId, fx.role, key, publicId, fx.statusListId, row],
    );
    return c.rows[0]!.id;
  });
  return { certificateId, publicId, batchId: fx.batchId };
}

async function enqueue(tenantId: string, certificateId: string) {
  const queue = createDeliveryQueue(boss);
  await withTenant(appPool, tenantId, (tx) => queue.enqueueCertificateEmail(tx, tenantId, certificateId));
}

async function deliveriesOf(certificateId: string) {
  const r = await owner.query(
    `SELECT id, status, attempts, last_error_code, to_address, idempotency_key, sent_at FROM deliveries WHERE certificate_id = $1 ORDER BY created_at, id`,
    [certificateId],
  );
  return r.rows as Array<{ id: string; status: string; attempts: number; last_error_code: string | null; to_address: string; idempotency_key: string; sent_at: Date | null }>;
}

async function certificateToken(certificateId: string) {
  const r = await owner.query('SELECT holder_token_hash, holder_token_expires_at FROM certificates WHERE id = $1', [certificateId]);
  return r.rows[0] as { holder_token_hash: string | null; holder_token_expires_at: Date | null };
}

async function jobsFor(deliveryId: string) {
  const r = await owner.query(`SELECT data, retry_limit, retry_delay, retry_backoff FROM pgboss.job WHERE name = $1 AND data->>'deliveryId' = $2`, [
    QUEUES.sendEmail,
    deliveryId,
  ]);
  return r.rows;
}

/** Captures everything log()/logError() print while `fn` runs. */
async function captureLogs(fn: () => Promise<unknown>) {
  const lines: string[] = [];
  const out = vi.spyOn(console, 'log').mockImplementation((...a) => void lines.push(a.join(' ')));
  const err = vi.spyOn(console, 'error').mockImplementation((...a) => void lines.push(a.join(' ')));
  try {
    await fn();
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return lines.join('\n');
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-w3');
  const t = await owner.query<{ id: string }>(`INSERT INTO tenants (name) VALUES ($1), ('Other Org') RETURNING id`, [ORG]);
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
  boss = createBoss(urls.app, { worker: false });
  await boss.start();
});

afterAll(async () => {
  await boss?.stop({ graceful: false });
  await owner?.end();
  await appPool?.end();
});

afterEach(() => vi.restoreAllMocks());

// ---------- the e-mail itself ----------

describe('certificate e-mail content', () => {
  const base = {
    baseUrl: 'https://certs.example.test',
    publicId: 'AbCdEfGhIjKlMnOpQrStUv',
    token: 'T'.repeat(43),
    issuerName: ORG,
    eventName: EVENT,
    role: 'Winner',
    subject: null,
    body: null,
    linkExpiresAt: new Date('2027-06-07T10:00:00Z'),
  };

  it('links the holder page with the token in the fragment, and the public verify page', () => {
    const m = buildCertificateEmail({ ...base, holderName: TAMIL });
    expect(m.holderUrl).toBe(`https://certs.example.test/h/AbCdEfGhIjKlMnOpQrStUv#t=${'T'.repeat(43)}`);
    expect(m.verifyUrl).toBe('https://certs.example.test/v/AbCdEfGhIjKlMnOpQrStUv');
    expect(m.text).toContain(m.holderUrl);
    expect(m.text).toContain(m.verifyUrl);
    expect(m.html).toContain(`href="${m.holderUrl}"`);
    expect(m.text).toContain(`Hello ${TAMIL},`);
    expect(m.html).toContain(TAMIL);
    expect(m.text).toContain('7 June 2027');
  });

  it('HTML-escapes every value in the HTML part and keeps them readable in the text part', () => {
    const m = buildCertificateEmail({ ...base, holderName: '<img src=x onerror=alert(1)> & "Priya"' });
    expect(m.html).not.toMatch(/<img|<Main>|"Ideas"/);
    expect(m.html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Priya&quot;');
    expect(m.html).toContain('Synthetic College &lt;Main&gt;');
    expect(m.html).toContain('Hackathon &amp; &quot;Ideas&quot; 2026');
    expect(m.text).toContain('<img src=x onerror=alert(1)> & "Priya"');
  });

  it('keeps the subject on one line even when a value has line breaks', () => {
    const m = buildCertificateEmail({ ...base, holderName: HINDI, issuerName: 'Org\r\nBcc: victim@example.test' });
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.subject).toContain('Org Bcc: victim@example.test');
  });
});

describe('e-mail template (batches.email_subject / email_body)', () => {
  const base = {
    baseUrl: 'https://certs.example.test',
    publicId: 'AbCdEfGhIjKlMnOpQrStUv',
    token: 'T'.repeat(43),
    holderName: TAMIL,
    issuerName: ORG,
    eventName: EVENT,
    role: 'Winner',
    subject: null as string | null,
    body: null as string | null,
    linkExpiresAt: new Date('2027-06-07T10:00:00Z'),
  };
  const count = (hay: string, needle: string) => hay.split(needle).length - 1;

  it('the default text names the organisation, the event and the role; subject and body default independently', () => {
    const m = buildCertificateEmail(base);
    expect(m.subject).toBe(`Your certificate from ${ORG}: Winner, ${EVENT}`);
    expect(m.text).toContain(`Hello ${TAMIL},`);
    expect(m.text).toContain(`${ORG} has issued you a certificate: Winner, ${EVENT}.`);
    expect(count(m.text, m.holderUrl)).toBe(1);
    expect(m.text).toContain(m.verifyUrl);
    expect(m.text).toContain('It works until 7 June 2027.');
    expect(DEFAULT_SUBJECT).toContain('{{issuer.name}}');
    expect(DEFAULT_BODY).toContain('{{holder_link}}');
    const onlyBody = buildCertificateEmail({ ...base, body: 'Well done, {{recipient.name}}.' });
    expect(onlyBody.subject).toBe(`Your certificate from ${ORG}: Winner, ${EVENT}`);
    expect(onlyBody.text.startsWith(`Well done, ${TAMIL}.`)).toBe(true);
    const onlySubject = buildCertificateEmail({ ...base, subject: '{{role}} · {{event.name}}' });
    expect(onlySubject.subject).toBe(`Winner · ${EVENT}`);
    expect(onlySubject.text).toContain(`${ORG} has issued you a certificate`);
  });

  it('a custom subject and body fill every placeholder (spaces allowed inside the braces); Indic text intact', () => {
    const m = buildCertificateEmail({
      ...base,
      holderName: HINDI,
      role: 'வெற்றியாளர்',
      subject: 'Your {{ role }} certificate from {{issuer.name}} for {{event.name}}',
      body: 'வணக்கம் {{recipient.name}},\n\n{{issuer.name}} thanks you as {{role}} at {{event.name}}.\nYour link: {{ holder_link }}\nCheck: {{verify_link}}',
    });
    expect(m.subject).toBe(`Your வெற்றியாளர் certificate from ${ORG} for ${EVENT}`);
    expect(m.text.startsWith(`வணக்கம் ${HINDI},\n\n${ORG} thanks you as வெற்றியாளர் at ${EVENT}.\nYour link: ${m.holderUrl}\nCheck: ${m.verifyUrl}\n\n`)).toBe(true);
    expect(count(m.text, m.holderUrl)).toBe(1);
    expect(m.html).toContain(`<p>வணக்கம் ${HINDI},</p>`);
    expect(m.html).toContain(`Your link: <a href="${m.holderUrl}">${m.holderUrl}</a>`);
    expect(m.html).toContain(`Check: <a href="${m.verifyUrl}">${m.verifyUrl}</a>`);
  });

  it("escaping: values and the issuer's own text are HTML-escaped in the HTML part and plain in the text part", () => {
    const m = buildCertificateEmail({ ...base, holderName: '<script>x</script>', body: 'Prize <b>money</b> & "more" for {{recipient.name}}\nSee {{holder_link}}' });
    expect(m.html).not.toMatch(/<script|<b>|"more"/);
    expect(m.html).toContain('Prize &lt;b&gt;money&lt;/b&gt; &amp; &quot;more&quot; for &lt;script&gt;x&lt;/script&gt;<br>');
    expect(m.text).toContain('Prize <b>money</b> & "more" for <script>x</script>\nSee ');
  });

  it('unknown placeholders and half-open braces are left as written', () => {
    const m = buildCertificateEmail({ ...base, subject: '{{date}} {{role}}', body: 'Hi {{name}}, {{ date }} {{role} {{recipient.name}} {{holder_link}}' });
    expect(m.subject).toBe('{{date}} Winner');
    expect(m.text.startsWith(`Hi {{name}}, {{ date }} {{role} ${TAMIL} ${m.holderUrl}`)).toBe(true);
    expect(m.html).toContain(`Hi {{name}}, {{ date }} {{role} ${TAMIL} <a href=`);
  });

  it('adds the holder link when the body leaves it out, and never twice', () => {
    const missing = buildCertificateEmail({ ...base, body: 'Congratulations {{recipient.name}}! Check it at {{verify_link}}.' });
    expect(count(missing.text, missing.holderUrl)).toBe(1);
    expect(missing.text).toContain(`View and download your certificate:\n${missing.holderUrl}\n`);
    expect(count(missing.html, `href="${missing.holderUrl}"`)).toBe(1);
    const present = buildCertificateEmail({ ...base, body: 'Here: {{holder_link}}' });
    expect(count(present.text, present.holderUrl)).toBe(1);
    expect(present.text).not.toContain('View and download your certificate:');
    // Decided on the template: a recipient literally named "{{holder_link}}" does not count, and stays text.
    const named = buildCertificateEmail({ ...base, holderName: '{{holder_link}}', body: 'Congratulations {{recipient.name}}!' });
    expect(named.text.startsWith('Congratulations {{holder_link}}!')).toBe(true);
    expect(count(named.text, named.holderUrl)).toBe(1);
  });

  it('a value is inserted once, never re-scanned or read as a replacement pattern', () => {
    const m = buildCertificateEmail({ ...base, holderName: "$& $1 $' {{verify_link}}" });
    expect(m.text).toContain("Hello $& $1 $' {{verify_link}},");
    expect(count(m.text, m.verifyUrl)).toBe(1);
  });

  it('the subject is one line and never carries the holder link (a bearer token)', () => {
    const m = buildCertificateEmail({
      ...base,
      eventName: 'Event\r\nBcc: victim@example.test',
      role: 'Winner\u2028X\u0085Y',
      subject: 'Line one\r\nBcc: victim2@example.test {{event.name}} {{role}} {{holder_link}} {{verify_link}}',
    });
    expect(m.subject).not.toMatch(/[\r\n\u0085\u2028\u2029]/);
    expect(m.subject).not.toContain(base.token);
    expect(m.subject).toBe(`Line one Bcc: victim2@example.test Event Bcc: victim@example.test Winner X Y {{holder_link}} ${m.verifyUrl}`);
  });

  it('header injection: the raw message has one From address (MAIL_FROM), one Subject and no injected header', async () => {
    const rawHeaders = async (from: ReturnType<typeof fromHeader>, subject: string) => {
      const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
      const info = await t.sendMail({ from, to: 'holder@example.test', subject, text: 'x' });
      const head = String(info.message).split('\n\n')[0]!.replace(/\n[ \t]+/g, ' ');
      return head.split('\n');
    };
    const evil = 'Evil" <attacker@evil.test>, Bcc: victim@example.test\r\nBcc: v2@example.test';
    const mail = buildCertificateEmail({ ...base, issuerName: evil, eventName: 'X\r\nBcc: v3@example.test' });
    for (const lines of [
      await rawHeaders(fromHeader(evil, config.mailAddress), mail.subject),
      await rawHeaders(fromHeader('கார்த்திகேயன் அறக்கட்டளை "Trust"', config.mailAddress), mail.subject),
    ]) {
      expect(lines.filter((l) => /^bcc:/i.test(l))).toEqual([]);
      expect(lines.filter((l) => /^subject:/i.test(l))).toHaveLength(1);
      const from = lines.filter((l) => /^from:/i.test(l));
      expect(from).toHaveLength(1);
      const parsed = addressparser(from[0]!.slice(5).trim(), { flatten: true }) as Array<{ address: string }>;
      expect(parsed.map((a) => a.address)).toEqual(['certificates@certs.example.test']);
    }
  });

  it('From: the organisation name with quotes, brackets, backslashes and line breaks removed; blank falls back to the bare address', () => {
    expect(fromHeader('A "B" <c>\\ d\r\ne', 'certificates@certs.example.test')).toEqual({ name: 'A B c d e', address: 'certificates@certs.example.test' });
    expect(fromHeader(' "<>" \r\n', 'certificates@certs.example.test')).toBe('certificates@certs.example.test');
  });
});

describe('settings', () => {
  it('requires SMTP_URL, MAIL_FROM and PUBLIC_BASE_URL and names them without printing values', () => {
    expect(() => loadDeliveryConfig({ SMTP_URL: 'smtp://user:s3cret-pass@mail.example.test:587' })).toThrow(/MAIL_FROM, PUBLIC_BASE_URL/);
    try {
      loadDeliveryConfig({ SMTP_URL: 'http://user:s3cret-pass@x', MAIL_FROM: 'a@b.c', PUBLIC_BASE_URL: 'https://x.test' });
    } catch (err) {
      expect(String(err)).toContain('SMTP_URL');
      expect(String(err)).not.toContain('s3cret-pass');
    }
  });

  it('defaults the send rate to 2 per second and rejects a non-integer or zero rate', () => {
    expect(config.MAIL_RATE_PER_SECOND).toBe(2);
    expect(config.PUBLIC_BASE_URL).toBe('https://certs.example.test');
    expect(config.mailDomain).toBe('certs.example.test');
    const env = { SMTP_URL: 'smtp://h:25', MAIL_FROM: 'a@b.c', PUBLIC_BASE_URL: 'https://x.test' };
    expect(loadDeliveryConfig({ ...env, MAIL_RATE_PER_SECOND: '10' }).MAIL_RATE_PER_SECOND).toBe(10);
    expect(() => loadDeliveryConfig({ ...env, MAIL_RATE_PER_SECOND: '0' })).toThrow(/MAIL_RATE_PER_SECOND/);
    expect(() => loadDeliveryConfig({ ...env, MAIL_RATE_PER_SECOND: '1.5' })).toThrow(/MAIL_RATE_PER_SECOND/);
  });

  it('SMTP to a remote host must use TLS (STARTTLS required); the local catcher may stay plain', () => {
    const optionsOf = (smtpUrl: string) => {
      const t = createMailTransport({ ...config, SMTP_URL: smtpUrl }) as unknown as { transporter: { options: Record<string, unknown> }; close(): void };
      const o = t.transporter.options;
      t.close();
      return o;
    };
    expect(optionsOf('smtp://user:pw@smtp.example.test:587')).toMatchObject({ requireTLS: true, rateLimit: 2, rateDelta: 1000, pool: true });
    expect(optionsOf('smtp://127.0.0.1:1125')).toMatchObject({ requireTLS: false });
  });

  it('the worker fetches one job at a time and polls every 0.5 s (2 jobs/s), so one failing e-mail never fails a batch of others', () => {
    expect(deliveryModule.workers?.[0]).toMatchObject({ queue: QUEUES.sendEmail, options: { batchSize: 1, pollingIntervalSeconds: 0.5 } });
  });

  it('MAIL_FROM gives the bare From address, with or without a display name', () => {
    expect(config.mailAddress).toBe('certificates@certs.example.test');
    expect(loadDeliveryConfig({ SMTP_URL: 'smtp://h:25', MAIL_FROM: 'noreply@mail.example.test', PUBLIC_BASE_URL: 'https://x.test' }).mailAddress).toBe('noreply@mail.example.test');
  });
});

// ---------- enqueue ----------

describe('enqueueCertificateEmail', () => {
  it('creates a PENDING delivery to the recipient address and a send job with retry settings, in one transaction', async () => {
    const { certificateId } = await newCertificate(tenantA, HINDI, 'priya@example.test');
    await enqueue(tenantA, certificateId);
    const [d] = await deliveriesOf(certificateId);
    expect(d).toMatchObject({ status: 'PENDING', attempts: 0, to_address: 'priya@example.test' });
    const jobs = await jobsFor(d!.id);
    expect(jobs).toEqual([
      {
        data: { tenantId: tenantA, deliveryId: d!.id },
        retry_limit: JOB_OPTIONS.retryLimit,
        retry_delay: JOB_OPTIONS.retryDelay,
        retry_backoff: true,
      },
    ]);
  });

  it('a rolled-back transaction leaves neither the delivery nor the job', async () => {
    const { certificateId } = await newCertificate(tenantA, HINDI, 'rollback@example.test');
    const queue = createDeliveryQueue(boss);
    const countJobs = async () => (await owner.query('SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1', [QUEUES.sendEmail])).rows[0].n as number;
    const before = await countJobs();
    await expect(
      withTenant(appPool, tenantA, async (tx) => {
        await queue.enqueueCertificateEmail(tx, tenantA, certificateId);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await deliveriesOf(certificateId)).toEqual([]);
    expect(await countJobs()).toBe(before);
  });

  it('enqueueing the same certificate twice (issuance retried) gives one delivery and one job', async () => {
    const { certificateId } = await newCertificate(tenantA, LONG, 'twice@example.test');
    await enqueue(tenantA, certificateId);
    await enqueue(tenantA, certificateId);
    const ds = await deliveriesOf(certificateId);
    expect(ds).toHaveLength(1);
    expect(await jobsFor(ds[0]!.id)).toHaveLength(1);
  });

  it('a recipient without an e-mail address gets no delivery', async () => {
    const { certificateId } = await newCertificate(tenantA, TAMIL, null);
    await enqueue(tenantA, certificateId);
    expect(await deliveriesOf(certificateId)).toEqual([]);
  });
});

// ---------- the worker ----------

describe('send worker', () => {
  async function queued(name: string, email: string) {
    const c = await newCertificate(tenantA, name, email);
    await enqueue(tenantA, c.certificateId);
    const [d] = await deliveriesOf(c.certificateId);
    return { ...c, deliveryId: d!.id, idempotencyKey: d!.idempotency_key };
  }

  it('sends the e-mail, marks it SENT, and stores only the hash of the token with a 180-day expiry', async () => {
    const { certificateId, publicId, deliveryId, idempotencyKey } = await queued(TAMIL, 'karthik@example.test');
    const transport = fakeTransport();
    const before = Date.now();
    await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx());

    expect(transport.sent).toHaveLength(1);
    const m = transport.sent[0]!;
    expect(m.to).toBe('karthik@example.test');
    expect(m.text).toContain(`Hello ${TAMIL},`);
    expect(m.text).toMatch(new RegExp(`https://certs\\.example\\.test/h/${publicId}#t=[A-Za-z0-9_-]{43}\\n`));
    expect(m.text).toContain(`https://certs.example.test/v/${publicId}`);
    expect(m.html).toContain('Synthetic College &lt;Main&gt;');
    expect(m.from).toEqual({ name: 'Synthetic College Main', address: 'certificates@certs.example.test' });
    expect(m.messageId).toBe(`<${idempotencyKey}.1@certs.example.test>`);

    const [d] = await deliveriesOf(certificateId);
    expect(d).toMatchObject({ status: 'SENT', attempts: 1 });
    expect(d!.sent_at).toBeInstanceOf(Date);

    const token = tokenOf(m.text);
    const stored = await certificateToken(certificateId);
    expect(stored.holder_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.holder_token_hash).not.toContain(token);
    expect(holderTokenMatches(token, stored.holder_token_hash, stored.holder_token_expires_at)).toBe(true);
    const days = (stored.holder_token_expires_at!.getTime() - before) / 86_400_000;
    expect(days).toBeGreaterThan(HOLDER_LINK_DAYS - 0.01);
    expect(days).toBeLessThan(HOLDER_LINK_DAYS + 0.01);
  });

  it("uses the run's e-mail subject and body with the role and event from the batch, and appends the holder link", async () => {
    const fx = await newBatch(tenantA, { role: 'Runner-up', subject: '{{role}} at {{event.name}}', body: 'Dear {{recipient.name}}, well done.' });
    const { certificateId } = await newCertificate(tenantA, TAMIL, 'custom.run@example.test', fx);
    await enqueue(tenantA, certificateId);
    const [d] = await deliveriesOf(certificateId);
    const transport = fakeTransport();
    await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId: d!.id }, ctx());
    const m = transport.sent[0]!;
    expect(m.subject).toBe(`Runner-up at ${EVENT}`);
    expect(m.text.startsWith(`Dear ${TAMIL}, well done.\n\nView and download your certificate:\n`)).toBe(true);
    const stored = await certificateToken(certificateId);
    expect(holderTokenMatches(tokenOf(m.text), stored.holder_token_hash, stored.holder_token_expires_at)).toBe(true);
  });

  it('the plaintext token never appears in logs or in any database row', async () => {
    const { deliveryId } = await queued(HINDI, 'priya.logs@example.test');
    const transport = fakeTransport();
    const logs = await captureLogs(() => sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx()));
    const token = tokenOf(transport.sent[0]!.text);
    expect(logs).toContain('delivery sent');
    expect(logs).not.toContain(token);
    expect(logs).not.toContain('priya.logs@example.test');
    for (const table of ['certificates', 'deliveries', 'audit_log', 'public_credentials', 'pgboss.job']) {
      const r = await owner.query(`SELECT count(*)::int AS n FROM ${table} t WHERE t::text LIKE '%' || $1 || '%'`, [token]);
      expect(r.rows[0].n, table).toBe(0);
    }
  });

  it('a SENT delivery is not sent again when its job runs twice', async () => {
    const { deliveryId } = await queued(HINDI, 'once@example.test');
    const transport = fakeTransport();
    await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx());
    await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx());
    expect(transport.sent).toHaveLength(1);
  });

  it(`retries a temporary failure and marks FAILED after ${MAX_ATTEMPTS} attempts, storing the error code only`, async () => {
    const { certificateId, deliveryId } = await queued(LONG, 'down@example.test');
    const transport = fakeTransport();
    transport.fail = Object.assign(new Error('Connection refused to mail for down@example.test'), { code: 'ECONNECTION' });
    const logs = await captureLogs(async () => {
      for (let i = 1; i < MAX_ATTEMPTS; i++) {
        await expect(sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx())).rejects.toBeInstanceOf(DeliveryRetry);
        expect((await deliveriesOf(certificateId))[0]).toMatchObject({ status: 'PENDING', attempts: i, last_error_code: 'ECONNECTION' });
      }
      await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx()); // last attempt: no throw
    });
    expect((await deliveriesOf(certificateId))[0]).toMatchObject({ status: 'FAILED', attempts: MAX_ATTEMPTS, last_error_code: 'ECONNECTION' });
    expect(logs).toContain('delivery failed for good');
    expect(logs).not.toContain('down@example.test');
    expect(await certificateToken(certificateId)).toEqual({ holder_token_hash: null, holder_token_expires_at: null });
    // A later run of the job does nothing.
    transport.fail = undefined;
    await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx());
    expect(transport.sent).toHaveLength(0);
  });

  it('the retry error carries the code only, never the SMTP reply (it is stored in the job row)', async () => {
    const { deliveryId } = await queued(HINDI, 'reply@example.test');
    const transport = fakeTransport();
    transport.fail = Object.assign(new Error('421 try later <reply@example.test>'), { code: 'EMESSAGE', responseCode: 421 });
    const err = await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeliveryRetry);
    expect(String(err)).toBe('DeliveryRetry: EMESSAGE_421');
  });

  it('a rejected recipient (5xx) fails at once without retrying', async () => {
    const { certificateId, deliveryId } = await queued(HINDI, 'nobody@example.test');
    const transport = fakeTransport();
    transport.fail = Object.assign(new Error('550 5.1.1 <nobody@example.test>: user unknown'), { code: 'EENVELOPE', responseCode: 550 });
    await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx());
    expect((await deliveriesOf(certificateId))[0]).toMatchObject({ status: 'FAILED', attempts: 1, last_error_code: 'EENVELOPE_550' });
  });

  it('a delivery left SENDING by a crashed worker is sent again with a new Message-ID (at-least-once)', async () => {
    const { certificateId, deliveryId, idempotencyKey } = await queued(TAMIL, 'crash@example.test');
    await owner.query(`UPDATE deliveries SET status = 'SENDING', attempts = 1 WHERE id = $1`, [deliveryId]);
    const transport = fakeTransport();
    const logs = await captureLogs(() => sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx()));
    expect(logs).toContain('delivery resumed after an unconfirmed attempt');
    expect(transport.sent[0]!.messageId).toBe(`<${idempotencyKey}.2@certs.example.test>`);
    expect((await deliveriesOf(certificateId))[0]).toMatchObject({ status: 'SENT', attempts: 2 });
  });

  it('does not send for a certificate revoked after it was queued', async () => {
    const { certificateId, deliveryId } = await queued(HINDI, 'revoked@example.test');
    await owner.query(`UPDATE certificates SET status = 'REVOKED', revoked_at = now(), revoke_reason = 'Issued in error' WHERE id = $1`, [certificateId]);
    const transport = fakeTransport();
    await sendCertificateEmail({ config, transport }, { tenantId: tenantA, deliveryId }, ctx());
    expect(transport.sent).toHaveLength(0);
    expect((await deliveriesOf(certificateId))[0]).toMatchObject({ status: 'FAILED', last_error_code: 'CERTIFICATE_NOT_VALID' });
  });

  it('a job naming another tenant sees nothing (RLS) and sends nothing', async () => {
    const { deliveryId } = await queued(HINDI, 'rls@example.test');
    const transport = fakeTransport();
    await sendCertificateEmail({ config, transport }, { tenantId: tenantB, deliveryId }, ctx());
    expect(transport.sent).toHaveLength(0);
  });

  it('refuses malformed job data', async () => {
    await expect(sendCertificateEmail({ config, transport: fakeTransport() }, { tenantId: 'x', deliveryId: 1 }, ctx())).rejects.toThrow();
  });
});

// ---------- routes ----------

describe('routes', () => {
  const user = { userId: 'user-resend-1', email: 'issuer@example.test' };
  const appFor = (tenantId: string, userId = user.userId) => {
    const guard: AuthGuard = (_req, res, next) => {
      res.locals.auth = { ...user, userId, tenantId };
      next();
    };
    const services = { delivery: createDeliveryQueue(boss) } as unknown as Services;
    return createApp({ role: 'web', pool: appPool, modules: [deliveryModule], services, boss, authGuard: guard });
  };
  async function sentCertificate(name: string, email: string | null) {
    const c = await newCertificate(tenantA, name, email);
    if (email) {
      await enqueue(tenantA, c.certificateId);
      const [d] = await deliveriesOf(c.certificateId);
      await sendCertificateEmail({ config, transport: fakeTransport() }, { tenantId: tenantA, deliveryId: d!.id }, ctx());
    }
    return c;
  }

  it('resend queues a new delivery (202), audits certificate.resent, and the new e-mail rotates the token', async () => {
    const c = await newCertificate(tenantA, TAMIL, 'rotate@example.test');
    await enqueue(tenantA, c.certificateId);
    const first = fakeTransport();
    await sendCertificateEmail({ config, transport: first }, { tenantId: tenantA, deliveryId: (await deliveriesOf(c.certificateId))[0]!.id }, ctx());
    const oldToken = tokenOf(first.sent[0]!.text);

    const res = await request(appFor(tenantA)).post(`/api/certificates/${c.certificateId}/resend`);
    expect(res.status).toBe(202);
    const ds = await deliveriesOf(c.certificateId);
    expect(ds).toHaveLength(2);
    expect(ds[1]).toMatchObject({ id: res.body.deliveryId, status: 'PENDING', to_address: 'rotate@example.test' });
    expect(ds[1]!.idempotency_key).not.toBe(ds[0]!.idempotency_key);
    expect(await jobsFor(res.body.deliveryId)).toHaveLength(1);
    const audit = await owner.query(`SELECT actor, subject_type, subject_id, detail FROM audit_log WHERE action = 'certificate.resent' AND subject_id = $1`, [c.certificateId]);
    expect(audit.rows).toEqual([{ actor: user.userId, subject_type: 'certificate', subject_id: c.certificateId, detail: { deliveryId: res.body.deliveryId } }]);

    const second = fakeTransport();
    await sendCertificateEmail({ config, transport: second }, { tenantId: tenantA, deliveryId: res.body.deliveryId }, ctx());
    const newToken = tokenOf(second.sent[0]!.text);
    const stored = await certificateToken(c.certificateId);
    expect(holderTokenMatches(oldToken, stored.holder_token_hash, stored.holder_token_expires_at)).toBe(false);
    expect(holderTokenMatches(newToken, stored.holder_token_hash, stored.holder_token_expires_at)).toBe(true);
  });

  it('resend answers 409 NOT_VALID for a revoked certificate', async () => {
    const c = await sentCertificate(HINDI, 'rv@example.test');
    await owner.query(`UPDATE certificates SET status = 'REVOKED', revoked_at = now(), revoke_reason = 'Issued in error' WHERE id = $1`, [c.certificateId]);
    const res = await request(appFor(tenantA)).post(`/api/certificates/${c.certificateId}/resend`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'NOT_VALID' });
  });

  it('resend answers 409 NO_EMAIL when the recipient has no address', async () => {
    const c = await sentCertificate(TAMIL, null);
    const res = await request(appFor(tenantA)).post(`/api/certificates/${c.certificateId}/resend`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'NO_EMAIL' });
  });

  it('resend answers 409 DELIVERY_IN_PROGRESS while an earlier e-mail is still queued', async () => {
    const c = await newCertificate(tenantA, HINDI, 'busy@example.test');
    await enqueue(tenantA, c.certificateId);
    const res = await request(appFor(tenantA)).post(`/api/certificates/${c.certificateId}/resend`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'DELIVERY_IN_PROGRESS' });
  });

  it('resend answers 404 for an unknown id or another tenant’s certificate, and 400 for a malformed id', async () => {
    const c = await sentCertificate(HINDI, 'mine@example.test');
    expect((await request(appFor(tenantB)).post(`/api/certificates/${c.certificateId}/resend`)).status).toBe(404);
    expect((await request(appFor(tenantA)).post(`/api/certificates/00000000-0000-4000-8000-000000000000/resend`)).status).toBe(404);
    expect((await request(appFor(tenantA)).post(`/api/certificates/not-a-uuid/resend`)).body).toEqual({ error: 'BAD_REQUEST' });
  });

  it(`resend is limited to ${RESEND_LIMIT_PER_HOUR} per user per hour (429), other users unaffected`, async () => {
    const userId = 'user-rate-limited';
    await withTenant(appPool, tenantA, async ({ client }) => {
      for (let i = 0; i < RESEND_LIMIT_PER_HOUR; i++)
        await client.query(`INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id) VALUES ($1, $2, 'certificate.resent', 'certificate', 'x')`, [
          tenantA,
          userId,
        ]);
    });
    const c = await sentCertificate(HINDI, 'limit@example.test');
    const res = await request(appFor(tenantA, userId)).post(`/api/certificates/${c.certificateId}/resend`);
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'RATE_LIMITED' });
    expect((await request(appFor(tenantA, 'another-user')).post(`/api/certificates/${c.certificateId}/resend`)).status).toBe(202);
  });

  it('batch deliveries counts the latest delivery per certificate as pending / sent / failed', async () => {
    const fx = await newBatch(tenantA);
    const sent = await newCertificate(tenantA, TAMIL, 'b1@example.test', fx);
    const pending = await newCertificate(tenantA, HINDI, 'b2@example.test', fx);
    const failed = await newCertificate(tenantA, LONG, 'b3@example.test', fx);
    await newCertificate(tenantA, HINDI, null, fx); // no e-mail: not counted
    for (const c of [sent, pending, failed]) await enqueue(tenantA, c.certificateId);
    await sendCertificateEmail({ config, transport: fakeTransport() }, { tenantId: tenantA, deliveryId: (await deliveriesOf(sent.certificateId))[0]!.id }, ctx());
    const bad = fakeTransport();
    bad.fail = Object.assign(new Error('x'), { code: 'EENVELOPE', responseCode: 550 });
    await sendCertificateEmail({ config, transport: bad }, { tenantId: tenantA, deliveryId: (await deliveriesOf(failed.certificateId))[0]!.id }, ctx());
    // A resend of the sent one: its latest delivery is pending again.
    expect((await request(appFor(tenantA)).post(`/api/certificates/${sent.certificateId}/resend`)).status).toBe(202);

    const res = await request(appFor(tenantA)).get(`/api/batches/${fx.batchId}/deliveries`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ pending: 2, sent: 0, failed: 1 });
    expect((await request(appFor(tenantB)).get(`/api/batches/${fx.batchId}/deliveries`)).status).toBe(404);
  });
});
