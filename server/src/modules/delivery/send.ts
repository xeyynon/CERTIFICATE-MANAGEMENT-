// Lane 8: queue a certificate e-mail, and the worker that sends it.
import { randomUUID } from 'node:crypto';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { z } from 'zod';
import { EMAIL_PLACEHOLDERS, type ModuleContext } from '../../contracts.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { log } from '../../log.js';
import { hashHolderToken, newHolderToken } from '../../tokens.js';
import { logoPath } from '../branding/index.js';
import type { DeliveryConfig } from './config.js';
import type { PgBoss } from 'pg-boss';

/** Attempts per delivery row, counted in the database (deliveries.attempts). */
export const MAX_ATTEMPTS = 5;
/**
 * Holder links stop working after 180 days. The link is a bearer credential that sits in a mailbox and can be
 * forwarded; the expiry bounds that exposure, while 180 days covers the weeks in which people download and
 * share a certificate. The public /v/ link never expires, and the issuer can resend (new token) at any time.
 */
export const HOLDER_LINK_DAYS = 180;

/**
 * pg-boss retries. Delays grow 30 s, 60 s, 120 s, 240 s (with jitter, capped at 10 min), about 8-15 minutes in
 * all, enough to ride out a short SMTP outage. The job may retry twice more than MAX_ATTEMPTS: a crashed or
 * expired run uses up a pg-boss retry without counting an attempt, and the row, not the job, decides FAILED.
 */
export const JOB_OPTIONS = {
  retryLimit: MAX_ATTEMPTS + 1,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 600,
  // A run is bounded by the SMTP timeouts below (~50 s) plus the rate limiter; after this the job is retried.
  expireInSeconds: 300,
} as const;

export type MailTransport = { sendMail(message: SendMailOptions): Promise<unknown> };

/** One pooled SMTP connection per process; `rateLimit` messages per second is the throttle. */
export function createMailTransport(config: DeliveryConfig): MailTransport {
  return nodemailer.createTransport({
    url: config.SMTP_URL,
    pool: true,
    maxConnections: 1,
    rateDelta: 1000,
    rateLimit: config.MAIL_RATE_PER_SECOND,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    requireTLS: mustRequireTls(config.SMTP_URL, config.SMTP_ALLOW_PLAINTEXT),
    // Message content never reads local files or fetches URLs.
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

/**
 * smtp:// to anything but this machine must upgrade with STARTTLS (no silent plaintext), unless the
 * operator opted out for a local dev catcher (SMTP_ALLOW_PLAINTEXT=true). smtps:// is TLS anyway.
 */
export function mustRequireTls(smtpUrl: string, allowPlaintext: boolean): boolean {
  if (allowPlaintext) return false;
  return !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(smtpUrl).hostname);
}

/**
 * Inserts a delivery row and enqueues its send, in the caller's transaction. Returns null when there is
 * nothing to send: no such VALID certificate, no e-mail address, or this idempotency key was already used.
 */
export async function enqueueDelivery(boss: PgBoss, tx: Tx, tenantId: string, certificateId: string, idempotencyKey: string): Promise<string | null> {
  const r = await tx.client.query<{ id: string }>(
    `INSERT INTO deliveries (tenant_id, certificate_id, to_address, idempotency_key)
     SELECT c.tenant_id, c.id, btrim(r.email), $3
       FROM certificates c JOIN recipients r ON r.id = c.recipient_id
      WHERE c.id = $1 AND c.tenant_id = $2 AND c.status = 'VALID' AND btrim(coalesce(r.email, '')) <> ''
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [certificateId, tenantId, idempotencyKey],
  );
  const deliveryId = r.rows[0]?.id;
  if (!deliveryId) return null;
  await boss.send(QUEUES.sendEmail, { tenantId, deliveryId }, { db: tx.jobs, ...JOB_OPTIONS });
  return deliveryId;
}

/** Key of the first e-mail for a certificate: issuance may call twice (its job is at-least-once), one row results. */
export const initialKey = (certificateId: string) => `cert-${certificateId}-initial`;
/** Every resend is a new attempt series with its own key. */
export const resendKey = (certificateId: string) => `cert-${certificateId}-resend-${randomUUID()}`;

// ---------- The e-mail ----------

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** Control characters (CR, LF, tab, NEL, line/paragraph separators, ...) become one space: header-safe. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
const formatDate = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

type Placeholder = (typeof EMAIL_PLACEHOLDERS)[number];
/** Same syntax as the web app's check (web/src/lib/email.ts): `{{name}}`, spaces inside allowed. */
const PLACEHOLDER = /\{\{\s*([^}]*?)\s*\}\}/g;
const isPlaceholder = (k: string): k is Placeholder => (EMAIL_PLACEHOLDERS as readonly string[]).includes(k);

/** Used when the run's email_subject / email_body is null (each independently). */
export const DEFAULT_SUBJECT = 'Your certificate from {{issuer.name}}: {{role}}, {{event.name}}';
export const DEFAULT_BODY = [
  'Hello {{recipient.name}},',
  '',
  '{{issuer.name}} has issued you a certificate: {{role}}, {{event.name}}.',
  '',
  'View and download it here:',
  '{{holder_link}}',
  '',
  'Anyone can check that the certificate is genuine at:',
  '{{verify_link}}',
].join('\n');

/**
 * One pass over the template: literal text goes through `literal`, each known placeholder is replaced by
 * `value(key)`, an unknown one (or one `value` declines) is kept as written. A value is never re-scanned, so a
 * recipient literally named "{{holder_link}}" stays text, and no `$&`-style replacement patterns apply.
 */
function fill(template: string, value: (key: Placeholder) => string | undefined, literal: (s: string) => string): string {
  let out = '';
  let last = 0;
  for (const m of template.matchAll(PLACEHOLDER)) {
    out += literal(template.slice(last, m.index));
    const key = m[1]!;
    const v = isPlaceholder(key) ? value(key) : undefined;
    out += v ?? literal(m[0]);
    last = m.index + m[0].length;
  }
  return out + literal(template.slice(last));
}

export type EmailInput = {
  baseUrl: string;
  publicId: string;
  token: string;
  holderName: string;
  issuerName: string;
  eventName: string;
  role: string;
  /** batches.email_subject / email_body; null = the default text. */
  subject: string | null;
  body: string | null;
  linkExpiresAt: Date;
  /** S3: the organisation's colour (#rrggbb) and absolute logo URL; absent or both null = the unbranded e-mail. */
  brand?: { color: string | null; logoUrl: string | null };
};

/** S3: letterhead above the text: the logo (or the organisation's name) over a rule in the brand colour. */
function brandHeader(issuerName: string, brand: EmailInput['brand']): string | null {
  const color = brand?.color && /^#[0-9a-f]{6}$/i.test(brand.color) ? brand.color : null;
  const logoUrl = brand?.logoUrl ?? null;
  if (!color && !logoUrl) return null;
  const name = escapeHtml(oneLine(issuerName));
  const inner = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" alt="${name}" height="48" style="display:block;height:48px;width:auto;max-width:240px;border:0">`
    : `<strong>${name}</strong>`;
  return `<div style="padding:0 0 12px;margin:0 0 16px;${color ? `border-bottom:4px solid ${color};` : ''}">${inner}</div>`;
}

export function buildCertificateEmail(i: EmailInput): { subject: string; text: string; html: string; holderUrl: string; verifyUrl: string } {
  // The token sits in the fragment, so browsers never send it to a server or in a Referer header.
  const holderUrl = `${i.baseUrl}/h/${i.publicId}#t=${i.token}`;
  const verifyUrl = `${i.baseUrl}/v/${i.publicId}`;
  const values: Record<Placeholder, string> = {
    'recipient.name': oneLine(i.holderName),
    'event.name': oneLine(i.eventName),
    role: oneLine(i.role),
    'issuer.name': oneLine(i.issuerName),
    holder_link: holderUrl,
    verify_link: verifyUrl,
  };
  // The holder link is a bearer secret: never in the subject (subjects end up in mail logs and previews).
  const subject = oneLine(fill(i.subject ?? DEFAULT_SUBJECT, (k) => (k === 'holder_link' ? undefined : values[k]), (s) => s));

  let body = i.body ?? DEFAULT_BODY;
  // Decided on the template, not the output: a value that happens to contain the URL does not count.
  if (![...body.matchAll(PLACEHOLDER)].some((m) => m[1] === 'holder_link')) body += '\n\nView and download your certificate:\n{{holder_link}}';
  body += `\n\nYour certificate link is personal; please do not share it. It works until ${formatDate(i.linkExpiresAt)}.`;

  const text = `${fill(body, (k) => values[k], (s) => s)}\n`;
  // HTML: the issuer's text is plain text, so its literal parts are escaped as well as every value.
  const e = escapeHtml;
  const htmlBody = fill(
    body,
    (k) => (k === 'holder_link' || k === 'verify_link' ? `<a href="${e(values[k])}">${e(values[k])}</a>` : e(values[k])),
    e,
  )
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, '<br>\n')}</p>`)
    .join('\n');
  const header = brandHeader(i.issuerName, i.brand);
  const html = ['<!doctype html><html><body style="font-family:sans-serif;line-height:1.5">', ...(header ? [header] : []), htmlBody, '</body></html>'].join('\n');
  return { subject, text, html, holderUrl, verifyUrl };
}

/**
 * From: the organisation's name as the display name, with the configured MAIL_FROM address (the one SPF,
 * DKIM and DMARC are set up for). Quotes, backslashes, angle brackets and control characters are removed;
 * nodemailer then quotes or RFC 2047-encodes the name, so the header always names exactly one address.
 */
export function fromHeader(issuerName: string, address: string): { name: string; address: string } | string {
  const name = oneLine(issuerName).replace(/["\\<>]/g, '').replace(/\s+/g, ' ').trim();
  return name ? { name, address } : address;
}

// ---------- The worker ----------

const Job = z.object({ tenantId: z.uuid(), deliveryId: z.uuid() });

/** Thrown to make pg-boss retry. Its message is the error code only: pg-boss stores it in the job row. */
export class DeliveryRetry extends Error {
  constructor(code: string) {
    super(code);
    this.name = 'DeliveryRetry';
  }
}

/**
 * Error code only, never the message: SMTP replies quote the recipient address. A rejected envelope with no
 * reply or a 5xx reply (unknown mailbox, bad address) is permanent: retrying it only hurts sender reputation.
 */
export function smtpErrorCode(err: unknown): { code: string; permanent: boolean } {
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown };
  const base = typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{0,30}$/.test(e.code) ? e.code : 'SEND_ERROR';
  const rc = typeof e.responseCode === 'number' && e.responseCode >= 200 && e.responseCode < 600 ? e.responseCode : undefined;
  return { code: rc ? `${base}_${rc}` : base, permanent: base === 'EENVELOPE' && (rc === undefined || rc >= 500) };
}

type Claimed = {
  prev_status: string;
  attempts: number;
  to_address: string;
  idempotency_key: string;
  certificate_id: string;
  public_id: string;
  cert_status: string;
  full_name: string;
  role: string;
  event_name: string;
  issuer_name: string;
  email_subject: string | null;
  email_body: string | null;
  brand_color: string | null;
  logo_key: string | null;
};

export type SendDeps = { config: DeliveryConfig; transport: MailTransport; now?: () => Date };

/**
 * Sends one delivery. Idempotent: SENT and FAILED rows are skipped. Order:
 *  1. claim: PENDING|SENDING -> SENDING, attempts + 1 (committed before SMTP is touched);
 *  2. send with a fresh holder token (only in memory);
 *  3. on acceptance: store the token hash + expiry on the certificate and mark SENT, in one transaction.
 * The hash is stored only after SMTP accepted, so a send that never succeeds leaves the previous link working.
 * Crash window: between SMTP accepting (2) and the commit of (3). The row stays SENDING; the retry sends again
 * with a new token, so the holder may get two e-mails and only the second link works. SENDING makes these
 * cases visible (log 'delivery resumed after an unconfirmed attempt'); nothing can close the window over plain
 * SMTP, which has no idempotency key. Each attempt has its own Message-ID (`<key>.<attempt>@domain>`), so a
 * duplicate is traceable to its delivery, and Gmail cannot hide the newer copy as a same-Message-ID duplicate.
 */
export async function sendCertificateEmail(deps: SendDeps, data: unknown, ctx: ModuleContext): Promise<void> {
  const { tenantId, deliveryId } = Job.parse(data);
  const now = deps.now ?? (() => new Date());

  const claimed = await withTenant(ctx.pool, tenantId, async (tx) => {
    const r = await tx.client.query<Claimed>(
      `SELECT d.status AS prev_status, d.attempts, d.to_address, d.idempotency_key, d.certificate_id,
              c.public_id, c.status AS cert_status, r.full_name, b.role, b.email_subject, b.email_body,
              e.name AS event_name, t.name AS issuer_name, t.brand_color, t.logo_key
         FROM deliveries d
         JOIN certificates c ON c.id = d.certificate_id
         JOIN recipients r ON r.id = c.recipient_id
         JOIN batches b ON b.id = c.batch_id
         JOIN events e ON e.id = b.event_id
         JOIN tenants t ON t.id = d.tenant_id
        WHERE d.id = $1
          FOR UPDATE OF d`,
      [deliveryId],
    );
    const row = r.rows[0];
    if (!row || row.prev_status === 'SENT' || row.prev_status === 'FAILED') return null;
    if (row.cert_status !== 'VALID') {
      await tx.client.query(`UPDATE deliveries SET status = 'FAILED', last_error_code = 'CERTIFICATE_NOT_VALID' WHERE id = $1`, [deliveryId]);
      return null;
    }
    await tx.client.query(`UPDATE deliveries SET status = 'SENDING', attempts = attempts + 1 WHERE id = $1`, [deliveryId]);
    return { ...row, attempts: row.attempts + 1 };
  });
  if (!claimed) return;
  if (claimed.prev_status === 'SENDING') log('warn', 'delivery resumed after an unconfirmed attempt', { deliveryId, attempt: claimed.attempts });

  const token = newHolderToken();
  const linkExpiresAt = new Date(now().getTime() + HOLDER_LINK_DAYS * 86_400_000);
  const mail = buildCertificateEmail({
    baseUrl: deps.config.PUBLIC_BASE_URL,
    publicId: claimed.public_id,
    token,
    holderName: claimed.full_name,
    issuerName: claimed.issuer_name,
    eventName: claimed.event_name,
    role: claimed.role,
    subject: claimed.email_subject,
    body: claimed.email_body,
    linkExpiresAt,
    brand: { color: claimed.brand_color, logoUrl: claimed.logo_key ? `${deps.config.PUBLIC_BASE_URL}${logoPath(claimed.logo_key)}` : null },
  });

  try {
    await deps.transport.sendMail({
      from: fromHeader(claimed.issuer_name, deps.config.mailAddress),
      to: claimed.to_address,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      messageId: `<${claimed.idempotency_key}.${claimed.attempts}@${deps.config.mailDomain}>`,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
  } catch (err) {
    const { code, permanent } = smtpErrorCode(err);
    const final = permanent || claimed.attempts >= MAX_ATTEMPTS;
    await withTenant(ctx.pool, tenantId, (tx) =>
      tx.client.query(`UPDATE deliveries SET status = $2, last_error_code = $3 WHERE id = $1 AND status = 'SENDING'`, [
        deliveryId,
        final ? 'FAILED' : 'PENDING',
        code,
      ]),
    );
    log('warn', final ? 'delivery failed for good' : 'delivery attempt failed, will retry', { deliveryId, attempt: claimed.attempts, code });
    if (final) return;
    throw new DeliveryRetry(code);
  }

  await withTenant(ctx.pool, tenantId, async (tx) => {
    await tx.client.query('UPDATE certificates SET holder_token_hash = $2, holder_token_expires_at = $3 WHERE id = $1', [
      claimed.certificate_id,
      hashHolderToken(token),
      linkExpiresAt,
    ]);
    await tx.client.query(`UPDATE deliveries SET status = 'SENT', sent_at = now() WHERE id = $1`, [deliveryId]);
  });
  log('info', 'delivery sent', { deliveryId, attempt: claimed.attempts });
}
