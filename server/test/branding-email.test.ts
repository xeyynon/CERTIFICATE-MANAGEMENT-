// Phase 3, lane S3: the brand in certificate e-mails (colour rule + logo), and the worker reading it from the
// organisation. Real Postgres for the worker; a fake mail transport.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModuleContext, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { loadDeliveryConfig } from '../src/modules/delivery/config.js';
import { buildCertificateEmail, sendCertificateEmail, type EmailInput, type MailTransport } from '../src/modules/delivery/send.js';
import { identityKey } from '../src/identity.js';
import { newPublicId } from '../src/tokens.js';
import { urls } from './db-urls.js';

const ORG = 'கார்த்திகேயன் "Coding" Club <Main>';
const base: EmailInput = {
  baseUrl: 'https://certs.example.test',
  publicId: 'AAAAAAAAAAAAAAAAAAAAAA',
  token: 'T'.repeat(43),
  holderName: 'प्रिया शर्मा',
  issuerName: ORG,
  eventName: 'Hackathon 2026',
  role: 'Winner',
  subject: null,
  body: null,
  linkExpiresAt: new Date('2027-06-01T00:00:00Z'),
};
const LOGO = 'https://certs.example.test/api/public/logos/0b9a6f3e-1c2d-4e5f-8a7b-9c0d1e2f3a4b.png';

describe('branded certificate e-mail', () => {
  it('puts the logo (alt = organisation name, escaped) over a rule in the brand colour', () => {
    const m = buildCertificateEmail({ ...base, brand: { color: '#1f5fbf', logoUrl: LOGO } });
    expect(m.html).toContain(`<img src="${LOGO}" alt="கார்த்திகேயன் &quot;Coding&quot; Club &lt;Main&gt;" height="48"`);
    expect(m.html).toContain('border-bottom:4px solid #1f5fbf;');
    // The header comes first, before the text.
    expect(m.html.indexOf('<img')).toBeLessThan(m.html.indexOf('<p>'));
  });

  it('with a colour but no logo, names the organisation in the header instead', () => {
    const m = buildCertificateEmail({ ...base, brand: { color: '#ffd400', logoUrl: null } });
    expect(m.html).toContain('<strong>கார்த்திகேயன் &quot;Coding&quot; Club &lt;Main&gt;</strong>');
    expect(m.html).not.toContain('<img');
  });

  it('leaves an unbranded e-mail exactly as before (no brand, or brand with both values null)', () => {
    const plain = buildCertificateEmail(base);
    expect(buildCertificateEmail({ ...base, brand: { color: null, logoUrl: null } })).toEqual(plain);
    expect(plain.html).not.toMatch(/<img|border-bottom/);
    // Pre-S3 shape: the body opens straight on the first paragraph.
    expect(plain.html.startsWith('<!doctype html><html><body style="font-family:sans-serif;line-height:1.5">\n<p>Hello ')).toBe(true);
  });

  it('changes only the HTML part: subject and plain text are the same with or without a brand', () => {
    const plain = buildCertificateEmail(base);
    const branded = buildCertificateEmail({ ...base, brand: { color: '#1f5fbf', logoUrl: LOGO } });
    expect([branded.subject, branded.text]).toEqual([plain.subject, plain.text]);
  });

  it('ignores a colour that is not #rrggbb (no CSS injection through the style attribute)', () => {
    const m = buildCertificateEmail({ ...base, brand: { color: 'red;background:url(https://evil.example)', logoUrl: null } });
    expect(m.html).toEqual(buildCertificateEmail(base).html);
  });
});

let owner: pg.Client;
let pool: Pool;
let tenantId: string;
const ctx = () => ({ role: 'worker', pool, services: {} as Services }) as ModuleContext;
const config = loadDeliveryConfig({ SMTP_URL: 'smtp://127.0.0.1:1125', MAIL_FROM: 'Certificates <c@certs.example.test>', PUBLIC_BASE_URL: 'https://certs.example.test/' });
function fakeTransport() {
  const sent: string[] = [];
  const t: MailTransport & { sent: string[] } = {
    sent,
    async sendMail(m) {
      sent.push(String(m.html));
      return {};
    },
  };
  return t;
}

/** One VALID certificate with an e-mail address and its PENDING delivery row; returns the delivery id. */
async function seedDelivery(): Promise<string> {
  return withTenant(pool, tenantId, async ({ client }) => {
    const one = async (sql: string, params: unknown[]) => (await client.query<{ id: string }>(sql, params)).rows[0]!.id;
    const eventId = await one(`INSERT INTO events (tenant_id, name, kind) VALUES ($1, 'Hackathon 2026', 'hackathon') RETURNING id`, [tenantId]);
    const templateId = await one(`INSERT INTO templates (tenant_id, name) VALUES ($1, 'T') RETURNING id`, [tenantId]);
    const tv = await one(
      `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
       VALUES ($1, $2, 1, 'k', 's', 842, 595, '{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
      [tenantId, templateId],
    );
    const batchId = await one(
      `INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, row_count, created_by) VALUES ($1, $2, $3, 'Winner', 'B', 1, 'user-1') RETURNING id`,
      [tenantId, eventId, tv],
    );
    const listId = await one(`INSERT INTO status_lists (tenant_id, bits) VALUES ($1, $2) RETURNING id`, [tenantId, Buffer.alloc(16384)]);
    const key = identityKey({ email: 'priya@example.test', externalId: null, fullName: 'प्रिया शर्मा' });
    const recipientId = await one(
      `INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, email, identity_key) VALUES ($1, $2, 2, 'प्रिया शर्मा', 'priya@example.test', $3) RETURNING id`,
      [tenantId, batchId, key],
    );
    const certId = await one(
      `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status_list_id, status_index, credential_jwt, kid)
       VALUES ($1, $2, $3, $4, 'Winner', $5, $6, $7, 1, 'x.y.z', 'kid-test-1') RETURNING id`,
      [tenantId, batchId, recipientId, eventId, key, newPublicId(), listId],
    );
    return one(`INSERT INTO deliveries (tenant_id, certificate_id, to_address, idempotency_key) VALUES ($1, $2, 'priya@example.test', $3) RETURNING id`, [
      tenantId,
      certId,
      `s3-${certId}`,
    ]);
  });
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  pool = createPool(urls.app, 'cm-test-s3-branding-email');
  tenantId = (await owner.query<{ id: string }>('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [ORG])).rows[0]!.id;
});

afterAll(async () => {
  await owner?.end();
  await pool?.end();
});

describe('send worker reads the brand', () => {
  it("sends the organisation's colour and an absolute logo URL under PUBLIC_BASE_URL", async () => {
    const logoKey = '0b9a6f3e-1c2d-4e5f-8a7b-9c0d1e2f3a4b.png';
    await owner.query('UPDATE tenants SET brand_color = $2, logo_key = $3 WHERE id = $1', [tenantId, '#1f5fbf', logoKey]);
    const transport = fakeTransport();
    await sendCertificateEmail({ config, transport }, { tenantId, deliveryId: await seedDelivery() }, ctx());
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]).toContain(`<img src="https://certs.example.test/api/public/logos/${logoKey}"`);
    expect(transport.sent[0]).toContain('border-bottom:4px solid #1f5fbf;');
  });

  it('sends the unbranded e-mail when the organisation has no brand', async () => {
    await owner.query('UPDATE tenants SET brand_color = NULL, logo_key = NULL WHERE id = $1', [tenantId]);
    const transport = fakeTransport();
    await sendCertificateEmail({ config, transport }, { tenantId, deliveryId: await seedDelivery() }, ctx());
    expect(transport.sent[0]).not.toMatch(/<img|border-bottom/);
  });
});
