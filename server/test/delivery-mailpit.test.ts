// Delivery integration (lane 8, wave-2 W3): really sends through SMTP to the local Mailpit and reads the
// message back via its API.
// Skipped, with the reason in the test name, when Mailpit is not reachable.
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModuleContext, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { createBoss } from '../src/jobs.js';
import { loadDeliveryConfig } from '../src/modules/delivery/config.js';
import { createDeliveryQueue } from '../src/modules/delivery/index.js';
import { createMailTransport, sendCertificateEmail } from '../src/modules/delivery/send.js';
import { identityKey } from '../src/identity.js';
import { holderTokenMatches, newPublicId } from '../src/tokens.js';
import { urls } from './db-urls.js';

const MAILPIT_API = process.env.MAILPIT_API ?? 'http://127.0.0.1:8125/api/v1';
const MAILPIT_SMTP = process.env.MAILPIT_SMTP ?? 'smtp://127.0.0.1:1125';
const TAMIL = 'கார்த்திகேயன் சுப்பிரமணியம்';
/** Tamil organisation name with a quote: the From display name must come through RFC 2047-encoded and intact. */
const ORG = 'தமிழ் Synthetic Trust "Main"';

const mailpitUp = await fetch(`${MAILPIT_API}/info`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false);
const title = mailpitUp ? 'Mailpit integration' : `Mailpit integration (SKIPPED: Mailpit not reachable at ${MAILPIT_API}; start it with docker compose)`;

type MailpitMessage = {
  ID: string;
  MessageID: string;
  Subject: string;
  Text: string;
  HTML: string;
  From: { Name: string; Address: string };
  To: Array<{ Address: string }>;
  Bcc: Array<{ Address: string }> | null;
};
async function findMessage(to: string): Promise<MailpitMessage> {
  for (let i = 0; i < 50; i++) {
    const s = (await (await fetch(`${MAILPIT_API}/search?query=${encodeURIComponent(`to:"${to}"`)}`)).json()) as { messages: Array<{ ID: string }> };
    if (s.messages.length > 0) return (await (await fetch(`${MAILPIT_API}/message/${s.messages[0]!.ID}`)).json()) as MailpitMessage;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no message to ${to} in Mailpit`);
}

describe.skipIf(!mailpitUp)(title, () => {
  let owner: pg.Client;
  let appPool: Pool;
  let boss: PgBoss;
  let tenantId: string;
  const config = loadDeliveryConfig({ SMTP_URL: MAILPIT_SMTP, MAIL_FROM: 'Certificates <certificates@localhost>', PUBLIC_BASE_URL: 'http://127.0.0.1:4100', MAIL_RATE_PER_SECOND: '1' });

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: urls.owner });
    await owner.connect();
    appPool = createPool(urls.app, 'cm-test-w3-mailpit');
    tenantId = (await owner.query<{ id: string }>(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [ORG])).rows[0]!.id;
    boss = createBoss(urls.app, { worker: false });
    await boss.start();
  });
  afterAll(async () => {
    await boss?.stop({ graceful: false });
    await owner?.end();
    await appPool?.end();
  });

  /** One VALID certificate in a fresh run (event + role + e-mail text), queued for delivery. */
  async function queued(to: string, run: { role: string; subject: string | null; body: string | null }) {
    const publicId = newPublicId();
    const ids = await withTenant(appPool, tenantId, async (tx) => {
      const one = async (sql: string, p: unknown[]) => (await tx.client.query<{ id: string }>(sql, p)).rows[0]!.id;
      const eventId = await one(`INSERT INTO events (tenant_id, name, kind) VALUES ($1, 'Winter School 2026', 'course') RETURNING id`, [tenantId]);
      const templateId = await one(`INSERT INTO templates (tenant_id, name) VALUES ($1, 'T') RETURNING id`, [tenantId]);
      const tv = await one(
        `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
         VALUES ($1, $2, 1, 'k', 's', 842, 595, '{}') RETURNING id`,
        [tenantId, templateId],
      );
      const batchId = await one(
        `INSERT INTO batches (tenant_id, event_id, template_version_id, role, email_subject, email_body, name, row_count, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'B', 1, 'u') RETURNING id`,
        [tenantId, eventId, tv, run.role, run.subject, run.body],
      );
      const sl = await one(`INSERT INTO status_lists (tenant_id, bits) VALUES ($1, $2) RETURNING id`, [tenantId, Buffer.alloc(16384)]);
      const key = identityKey({ email: to, fullName: TAMIL });
      const rid = await one(
        `INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, email, identity_key) VALUES ($1, $2, 2, $3, $4, $5) RETURNING id`,
        [tenantId, batchId, TAMIL, to, key],
      );
      const cid = await one(
        `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status_list_id, status_index, credential_jwt, kid)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 'x.y.z', 'kid-test-1') RETURNING id`,
        [tenantId, batchId, rid, eventId, run.role, key, publicId, sl],
      );
      await createDeliveryQueue(boss).enqueueCertificateEmail(tx, tenantId, cid);
      return { certificateId: cid, deliveryId: (await tx.client.query<{ id: string }>('SELECT id FROM deliveries WHERE certificate_id = $1', [cid])).rows[0]!.id };
    });
    return { ...ids, publicId };
  }
  const newAddress = () => `holder-${newPublicId().toLowerCase().replace(/[^a-z0-9]/g, '')}@example.test`;
  async function send(deliveryId: string) {
    const transport = createMailTransport(config);
    await sendCertificateEmail({ config, transport }, { tenantId, deliveryId }, { role: 'worker', pool: appPool, services: {} as Services } as ModuleContext);
    (transport as unknown as { close(): void }).close();
  }
  async function storedToken(certificateId: string) {
    return (await owner.query('SELECT holder_token_hash, holder_token_expires_at FROM certificates WHERE id = $1', [certificateId])).rows[0];
  }

  it('sends a real e-mail (default text) whose holder link token matches the stored hash; From is the organisation; Tamil name intact', async () => {
    const to = newAddress();
    const { certificateId, deliveryId, publicId } = await queued(to, { role: 'Participant', subject: null, body: null });
    await send(deliveryId);

    const m = await findMessage(to);
    expect(m.Subject).toBe(`Your certificate from ${ORG}: Participant, Winter School 2026`);
    expect(m.From).toEqual({ Name: 'தமிழ் Synthetic Trust Main', Address: 'certificates@localhost' }); // quotes removed
    expect(m.Text).toContain(`Hello ${TAMIL},`);
    expect(m.Text).toContain(`${ORG} has issued you a certificate: Participant, Winter School 2026.`);
    expect(m.HTML).toContain(TAMIL);
    expect(m.Text).toContain(`http://127.0.0.1:4100/v/${publicId}`);
    const token = new RegExp(`http://127\\.0\\.0\\.1:4100/h/${publicId}#t=([A-Za-z0-9_-]{43})`).exec(m.Text)?.[1];
    expect(token).toBeTruthy();
    const c = await storedToken(certificateId);
    expect(holderTokenMatches(token, c.holder_token_hash, c.holder_token_expires_at)).toBe(true);
    const d = (await owner.query('SELECT status, idempotency_key FROM deliveries WHERE id = $1', [deliveryId])).rows[0];
    expect(d.status).toBe('SENT');
    expect(m.MessageID).toBe(`${d.idempotency_key}.1@localhost`);
  });

  it("sends the run's custom subject and body: placeholders filled, HTML escaped, holder link appended, no injected header", async () => {
    const to = newAddress();
    const { certificateId, deliveryId, publicId } = await queued(to, {
      role: 'Winner <1st>',
      subject: '{{role}} certificate: {{event.name}}',
      body: 'வணக்கம் {{recipient.name}},\n\nCongratulations on <b>{{role}}</b> & thanks from {{issuer.name}}. {{unknown}}',
    });
    await send(deliveryId);

    const m = await findMessage(to);
    expect(m.Subject).toBe('Winner <1st> certificate: Winter School 2026');
    expect(m.From).toEqual({ Name: 'தமிழ் Synthetic Trust Main', Address: 'certificates@localhost' }); // quotes removed
    expect(m.Bcc ?? []).toEqual([]);
    expect(m.Text.replace(/\r\n/g, '\n').startsWith(`வணக்கம் ${TAMIL},\n\nCongratulations on <b>Winner <1st></b> & thanks from ${ORG}. {{unknown}}`)).toBe(true);
    expect(m.HTML).toContain('Congratulations on &lt;b&gt;Winner &lt;1st&gt;&lt;/b&gt; &amp; thanks from');
    expect(m.HTML).not.toContain('<b>');
    const token = new RegExp(`View and download your certificate:\\r?\\nhttp://127\\.0\\.0\\.1:4100/h/${publicId}#t=([A-Za-z0-9_-]{43})`).exec(m.Text)?.[1];
    expect(token).toBeTruthy();
    const c = await storedToken(certificateId);
    expect(holderTokenMatches(token, c.holder_token_hash, c.holder_token_expires_at)).toBe(true);
  });

  it('the SMTP pool holds the send rate: 3 messages at 1 per second take about 2 seconds', async () => {
    const transport = createMailTransport(config);
    const started = Date.now();
    await Promise.all(
      [1, 2, 3].map((n) => transport.sendMail({ from: config.MAIL_FROM, to: `rate-${n}@example.test`, subject: `rate ${n}`, text: 'x' })),
    );
    (transport as unknown as { close(): void }).close();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });
});
