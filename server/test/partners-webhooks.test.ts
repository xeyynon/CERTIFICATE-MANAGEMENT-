// P2: webhook endpoints (SSRF guard, shown-once secret), the emitter, the delivery worker and the delivery log,
// on real Postgres (cm_test_p2) with real pg-boss. Deliveries go to a local http receiver (WEBHOOK_ALLOW_PRIVATE
// on for those tests), and the signature is checked from the receiver's side with node's own HMAC.
import { createHmac, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthContext, ModuleContext, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { QUEUES, createBoss } from '../src/jobs.js';
import { MAX_ENDPOINTS, createPartnersModule, createWebhookEmitter, type PartnersOptions } from '../src/modules/partners/index.js';
import type { Resolver } from '../src/modules/partners/ssrf.js';
import { deliverWebhook, eventIdFor, sendWebhook, type SendOptions } from '../src/modules/partners/webhooks.js';
import { newPublicId } from '../src/tokens.js';
import { urls } from './db-urls.js';

const BASE = 'https://verify.example.test';

// ---------- A local receiver ----------

type Hit = { path: string; headers: http.IncomingHttpHeaders; body: string };
class Receiver {
  hits: Hit[] = [];
  /** What to answer next: a status, 'hang' (never answers) or a redirect target. */
  answer: number | 'hang' | { redirect: string } = 200;
  /** Milliseconds to wait before answering (so concurrent senders overlap). */
  delayMs = 0;
  private server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (body += c));
    req.on('end', () => {
      this.hits.push({ path: req.url ?? '', headers: req.headers, body });
      const a = this.answer;
      if (a === 'hang') return;
      if (typeof a === 'object') {
        res.writeHead(302, { Location: a.redirect }).end();
        return;
      }
      setTimeout(() => res.writeHead(a, { 'Content-Type': 'text/plain' }).end('secret-looking answer body that must never be stored'), this.delayMs);
    });
  });
  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return this;
  }
  get port() {
    return (this.server.address() as AddressInfo).port;
  }
  url(path = '/hook') {
    return `http://127.0.0.1:${this.port}${path}`;
  }
  async stop() {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }
}

/** Independent check of `t=<unix>,v1=<hex>` with node's HMAC (not the code under test). */
function verifySignature(secret: string, header: string | undefined, body: string): { ok: boolean; t: number } {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m) return { ok: false, t: 0 };
  const expected = createHmac('sha256', secret).update(`${m[1]}.${body}`).digest('hex');
  return { ok: expected === m[2], t: Number(m[1]) };
}

// ---------- Fixtures ----------

let owner: pg.Client;
let appPool: Pool;
let boss: PgBoss;
let receiver: Receiver;
let tenantA: string;
let tenantB: string;
let auth: AuthContext;
const as = (tenantId: string): AuthContext => ({ userId: 'user-owner', email: 'owner@example.test', tenantId, memberRole: 'owner' });

const notUsed = async () => {
  throw new Error('not used');
};
const services: Services = {
  signer: { issueCredential: notUsed, signCredential: notUsed, verifyCredential: notUsed },
  status: { allocate: notUsed, setRevoked: notUsed, schedulePublish: notUsed },
  templates: { getVersion: notUsed, readBackground: notUsed },
  renderer: { renderPdf: notUsed },
  delivery: { enqueueCertificateEmail: notUsed },
  webhooks: { emit: notUsed },
  staticPublish: { scheduleCertificate: async () => {}, scheduleStatusList: async () => {} },
};

/** Default resolver for names in these tests: example.test names are public, anything else unknown. */
const publicDns: Resolver = async (host) => {
  if (host.endsWith('.example.test')) return [{ address: '93.184.216.34', family: 4 }];
  throw new Error('ENOTFOUND');
};
const DEV: Partial<PartnersOptions> = { allowPrivate: true, resolve: publicDns };
const PROD: Partial<PartnersOptions> = { allowPrivate: false, resolve: publicDns };

function appFor(opts: Partial<PartnersOptions> = DEV, withBoss = true) {
  return createApp({
    role: 'web',
    pool: appPool,
    boss: withBoss ? boss : undefined,
    modules: [createPartnersModule({ publicBaseUrl: BASE, ...opts })],
    services,
    authGuard: (_req, res, next) => {
      res.locals.auth = auth;
      next();
    },
  });
}
const ctx = (): ModuleContext => ({ role: 'worker', pool: appPool, boss, services });
const DEV_SEND: SendOptions = { resolve: publicDns, allowPrivate: true };

async function createEndpoint(url: string, events = ['certificate.issued', 'certificate.revoked'], opts: Partial<PartnersOptions> = DEV, tenantId = tenantA) {
  auth = as(tenantId);
  const res = await request(appFor(opts)).post('/api/webhooks').send({ url, events });
  expect(res.status).toBe(201);
  return res.body as { id: string; secret: string; url: string; events: string[]; active: boolean };
}

const event = (type: 'certificate.issued' | 'certificate.revoked' = 'certificate.issued') => ({
  type,
  certificateId: randomUUID(),
  publicId: newPublicId(),
  occurredAt: '2026-12-10T09:30:00.000Z',
});

async function emit(tenantId: string, e = event()) {
  await withTenant(appPool, tenantId, (tx) => createWebhookEmitter(boss).emit(tx, tenantId, e));
  return e;
}
const deliveriesFor = async (endpointId: string) =>
  (await owner.query('SELECT * FROM webhook_deliveries WHERE endpoint_id = $1 ORDER BY created_at, id', [endpointId])).rows;
const jobsFor = async (deliveryId: string) =>
  (await owner.query("SELECT data, start_after FROM pgboss.job WHERE name = $1 AND data->>'deliveryId' = $2 ORDER BY created_on", [QUEUES.deliverWebhook, deliveryId])).rows;

beforeAll(async () => {
  vi.stubEnv('PUBLIC_BASE_URL', BASE);
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-p2-webhooks');
  boss = createBoss(urls.app, { worker: false });
  await boss.start();
  receiver = await new Receiver().start();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await receiver?.stop();
  await boss?.stop({ graceful: false });
  await owner?.end();
  await appPool?.end();
});

beforeEach(async () => {
  // A fresh pair of organisations per test keeps counts (cap, deliveries) independent.
  const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Webhook Org A'), ('Webhook Org B') RETURNING id");
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
  receiver.hits = [];
  receiver.answer = 200;
  receiver.delayMs = 0;
});

// ---------- Endpoints ----------

describe('webhook endpoints', () => {
  it('create returns the whsec_ secret once; list and patch never show it', async () => {
    const e = await createEndpoint(receiver.url(), ['certificate.issued']);
    expect(e.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(e).toMatchObject({ url: receiver.url(), events: ['certificate.issued'], active: true });
    const app = appFor();
    const list = await request(app).get('/api/webhooks');
    expect(list.body).toEqual([{ id: e.id, url: receiver.url(), events: ['certificate.issued'], active: true, createdAt: expect.any(String) }]);
    const patched = await request(app).patch(`/api/webhooks/${e.id}`).send({ active: false });
    expect(patched.status).toBe(200);
    expect(patched.body).not.toHaveProperty('secret');
    expect(JSON.stringify([list.body, patched.body])).not.toContain(e.secret);
    const audit = await owner.query("SELECT action FROM audit_log WHERE subject_id = $1 ORDER BY id", [e.id]);
    expect(audit.rows.map((r) => r.action)).toEqual(['webhook.created', 'webhook.updated']);
  });

  it('SSRF at create: http, private, loopback, link-local, metadata and IPv6 private targets are refused (guard on)', async () => {
    auth = as(tenantA);
    const resolver: Resolver = async (host) => {
      const table: Record<string, string[]> = {
        'internal.example.test': ['10.0.0.8'],
        'metadata.example.test': ['169.254.169.254'],
        'v6.example.test': ['fd00:ec2::254'],
        'mixed.example.test': ['93.184.216.34', '127.0.0.1'],
        'mapped.example.test': ['::ffff:127.0.0.1'],
      };
      const a = table[host];
      if (!a) throw new Error('ENOTFOUND');
      return a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    };
    const app = appFor({ allowPrivate: false, resolve: resolver });
    const cases: Array<[string, string]> = [
      ['http://hooks.example.test/x', 'NOT_HTTPS'],
      ['https://127.0.0.1/x', 'BLOCKED_ADDRESS'],
      ['https://localhost.invalid/x', 'UNRESOLVABLE'],
      ['https://169.254.169.254/latest/meta-data/', 'BLOCKED_ADDRESS'],
      ['https://[::1]/x', 'BLOCKED_ADDRESS'],
      ['https://[fe80::1]/x', 'BLOCKED_ADDRESS'],
      ['https://[::ffff:169.254.169.254]/x', 'BLOCKED_ADDRESS'],
      ['https://2130706433/x', 'BLOCKED_ADDRESS'],
      ['https://internal.example.test/x', 'BLOCKED_ADDRESS'],
      ['https://metadata.example.test/x', 'BLOCKED_ADDRESS'],
      ['https://v6.example.test/x', 'BLOCKED_ADDRESS'],
      ['https://mixed.example.test/x', 'BLOCKED_ADDRESS'],
      ['https://mapped.example.test/x', 'BLOCKED_ADDRESS'],
      ['https://user:pw@hooks.example.test/x', 'CREDENTIALS_IN_URL'],
    ];
    for (const [url, reason] of cases) {
      const res = await request(app).post('/api/webhooks').send({ url, events: ['certificate.issued'] });
      expect({ url, status: res.status, body: res.body }).toEqual({ url, status: 422, body: { error: 'URL_NOT_ALLOWED', detail: { reason } } });
    }
    expect((await owner.query('SELECT count(*)::int AS n FROM webhook_endpoints WHERE tenant_id = $1', [tenantA])).rows[0].n).toBe(0);
  });

  it('a public https URL is accepted with the guard on', async () => {
    const e = await createEndpoint('https://hooks.example.test/cm', ['certificate.revoked'], PROD);
    expect(e.url).toBe('https://hooks.example.test/cm');
  });

  it('PATCH re-checks a new URL', async () => {
    const e = await createEndpoint('https://hooks.example.test/cm', ['certificate.issued'], PROD);
    const res = await request(appFor(PROD)).patch(`/api/webhooks/${e.id}`).send({ url: 'https://169.254.169.254/' });
    expect(res.status).toBe(422);
    expect((await owner.query('SELECT url FROM webhook_endpoints WHERE id = $1', [e.id])).rows[0].url).toBe('https://hooks.example.test/cm');
  });

  it('events must be known, unique and at least one; empty PATCH is 400', async () => {
    auth = as(tenantA);
    const app = appFor();
    for (const events of [[], ['certificate.deleted'], ['certificate.issued', 'certificate.issued'], 'certificate.issued'])
      expect((await request(app).post('/api/webhooks').send({ url: receiver.url(), events })).status).toBe(400);
    const e = await createEndpoint(receiver.url());
    expect((await request(app).patch(`/api/webhooks/${e.id}`).send({})).status).toBe(400);
  });

  it('a URL that grows past 2000 characters when normalised (non-ASCII path) is 422, not a server error', async () => {
    auth = as(tenantA);
    const url = `https://hooks.example.test/${'é'.repeat(700)}`;
    expect(url.length).toBeLessThan(2000);
    const res = await request(appFor(PROD)).post('/api/webhooks').send({ url, events: ['certificate.issued'] });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: 'URL_NOT_ALLOWED', detail: { reason: 'BAD_URL' } });
  });

  it(`at most ${MAX_ENDPOINTS} endpoints per organisation`, async () => {
    for (let i = 0; i < MAX_ENDPOINTS; i++) await createEndpoint(receiver.url(`/h${i}`));
    const res = await request(appFor()).post('/api/webhooks').send({ url: receiver.url('/one-more'), events: ['certificate.issued'] });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('TOO_MANY_ENDPOINTS');
  });

  it('another organisation can not see, change, delete, test or read deliveries of an endpoint (404)', async () => {
    const e = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(e.id);
    auth = as(tenantB);
    const app = appFor();
    expect((await request(app).get('/api/webhooks')).body).toEqual([]);
    expect((await request(app).patch(`/api/webhooks/${e.id}`).send({ active: false })).status).toBe(404);
    expect((await request(app).post(`/api/webhooks/${e.id}/test`)).status).toBe(404);
    expect((await request(app).get(`/api/webhooks/${e.id}/deliveries`)).status).toBe(404);
    expect((await request(app).post(`/api/webhook-deliveries/${d.id}/redeliver`)).status).toBe(404);
    expect((await request(app).delete(`/api/webhooks/${e.id}`)).status).toBe(404);
    expect(receiver.hits).toHaveLength(0);
  });

  it('delete removes the endpoint and its deliveries; a queued job then does nothing', async () => {
    const e = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(e.id);
    expect((await request(appFor()).delete(`/api/webhooks/${e.id}`)).status).toBe(204);
    expect(await deliveriesFor(e.id)).toEqual([]);
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    expect(receiver.hits).toHaveLength(0);
  });
});

// ---------- Emitter ----------

describe('emit', () => {
  it('no subscribed endpoint: a no-op, even in a process without a job queue', async () => {
    await expect(withTenant(appPool, tenantA, (tx) => createWebhookEmitter(undefined).emit(tx, tenantA, event()))).resolves.toBeUndefined();
  });

  it('one PENDING delivery + one job per active subscribed endpoint of this organisation only', async () => {
    const both = await createEndpoint(receiver.url('/both'));
    const revokedOnly = await createEndpoint(receiver.url('/revoked'), ['certificate.revoked']);
    const inactive = await createEndpoint(receiver.url('/off'));
    await request(appFor()).patch(`/api/webhooks/${inactive.id}`).send({ active: false });
    const other = await createEndpoint(receiver.url('/other'), undefined, DEV, tenantB);
    const e = await emit(tenantA);
    const [d] = await deliveriesFor(both.id);
    expect(d).toMatchObject({ tenant_id: tenantA, type: 'certificate.issued', status: 'PENDING', attempts: 0, event_id: eventIdFor(e.type, e.certificateId) });
    expect(d.payload).toEqual({ id: d.event_id, type: e.type, occurredAt: e.occurredAt, data: { certificateId: e.certificateId, publicId: e.publicId, verifyUrl: `${BASE}/v/${e.publicId}` } });
    expect(await deliveriesFor(revokedOnly.id)).toEqual([]);
    expect(await deliveriesFor(inactive.id)).toEqual([]);
    expect(await deliveriesFor(other.id)).toEqual([]);
    expect((await jobsFor(d.id)).map((j) => j.data)).toEqual([{ tenantId: tenantA, deliveryId: d.id }]);
  });

  it('a rolled-back caller leaves no delivery and no job', async () => {
    const ep = await createEndpoint(receiver.url());
    const before = (await owner.query('SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1', [QUEUES.deliverWebhook])).rows[0].n;
    await expect(
      withTenant(appPool, tenantA, async (tx) => {
        await createWebhookEmitter(boss).emit(tx, tenantA, event());
        throw new Error('issuance failed later in the transaction');
      }),
    ).rejects.toThrow();
    expect(await deliveriesFor(ep.id)).toEqual([]);
    expect((await owner.query('SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1', [QUEUES.deliverWebhook])).rows[0].n).toBe(before);
  });

  it('the same event emitted twice (an at-least-once caller) gives one delivery and one job', async () => {
    const ep = await createEndpoint(receiver.url());
    const e = event('certificate.revoked');
    await emit(tenantA, e);
    await emit(tenantA, e);
    const rows = await deliveriesFor(ep.id);
    expect(rows).toHaveLength(1);
    expect(await jobsFor(rows[0].id)).toHaveLength(1);
  });

  it('a malformed event fails the caller’s transaction', async () => {
    await createEndpoint(receiver.url());
    await expect(emit(tenantA, { ...event(), publicId: 'bad' })).rejects.toThrow();
    await expect(emit(tenantA, { ...event(), type: 'certificate.deleted' as 'certificate.issued' })).rejects.toThrow();
  });
});

// ---------- Worker ----------

describe('delivery worker', () => {
  it('POSTs the signed payload; the receiver verifies the signature; DELIVERED; no personal data', async () => {
    const ep = await createEndpoint(receiver.url());
    const e = await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    expect(receiver.hits).toHaveLength(1);
    const hit = receiver.hits[0]!;
    expect(hit.headers['content-type']).toBe('application/json');
    const sig = verifySignature(ep.secret, hit.headers['x-webhook-signature'] as string, hit.body);
    expect(sig.ok).toBe(true);
    expect(Math.abs(sig.t - Date.now() / 1000)).toBeLessThan(60);
    // A different secret or a changed body does not verify.
    expect(verifySignature(`${ep.secret}x`, hit.headers['x-webhook-signature'] as string, hit.body).ok).toBe(false);
    expect(verifySignature(ep.secret, hit.headers['x-webhook-signature'] as string, hit.body.replace('issued', 'revoked')).ok).toBe(false);
    const body = JSON.parse(hit.body);
    expect(hit.headers['x-webhook-id']).toBe(body.id);
    // Exactly these keys: ids only, never a name, e-mail, phone, tenant id or anything from the recipient.
    expect(Object.keys(body).sort()).toEqual(['data', 'id', 'occurredAt', 'type']);
    expect(Object.keys(body.data).sort()).toEqual(['certificateId', 'publicId', 'verifyUrl']);
    expect(body).toEqual({ id: eventIdFor(e.type, e.certificateId), type: e.type, occurredAt: e.occurredAt, data: { certificateId: e.certificateId, publicId: e.publicId, verifyUrl: `${BASE}/v/${e.publicId}` } });
    expect(hit.body).not.toContain(tenantA);
    expect(hit.body).not.toContain('@');
    const [after] = await deliveriesFor(ep.id);
    expect(after).toMatchObject({ status: 'DELIVERED', attempts: 1, last_status_code: 200, last_error: null });
    expect(after.delivered_at).not.toBeNull();
    // Delivered is final: a duplicate job sends nothing.
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    expect(receiver.hits).toHaveLength(1);
  });

  it('a failure stays PENDING and schedules the next try with backoff (10 s, then 20 s); the answer body is not stored', async () => {
    const ep = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    receiver.answer = 500;
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    let [row] = await deliveriesFor(ep.id);
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, last_status_code: 500, last_error: 'HTTP_STATUS' });
    const delay1 = (row.next_attempt_at.getTime() - row.last_attempt_at.getTime()) / 1000;
    expect(delay1).toBeGreaterThan(9);
    expect(delay1).toBeLessThan(15);
    const jobs = await jobsFor(d.id);
    expect(jobs).toHaveLength(2);
    // The retry job itself waits the backoff (pg-boss startAfter), it is not picked up at once.
    const wait = (jobs[1].start_after.getTime() - row.last_attempt_at.getTime()) / 1000;
    expect(wait).toBeGreaterThan(8);
    expect(wait).toBeLessThan(16);
    expect(JSON.stringify(row)).not.toContain('secret-looking');

    // Not due yet: a job that arrives early sends nothing.
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    expect(receiver.hits).toHaveLength(1);

    await owner.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1', [d.id]);
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    [row] = await deliveriesFor(ep.id);
    expect(row).toMatchObject({ status: 'PENDING', attempts: 2 });
    const delay2 = (row.next_attempt_at.getTime() - row.last_attempt_at.getTime()) / 1000;
    expect(delay2).toBeGreaterThan(19);
    expect(delay2).toBeLessThan(25);
  });

  it('past the 24 h window a failure is FAILED (kept, no new job)', async () => {
    const ep = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    await owner.query("UPDATE webhook_deliveries SET retry_until = now() + interval '5 seconds' WHERE id = $1", [d.id]);
    receiver.answer = 503;
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    const [row] = await deliveriesFor(ep.id);
    expect(row).toMatchObject({ status: 'FAILED', attempts: 1, last_status_code: 503, last_error: 'HTTP_STATUS' });
    expect(await jobsFor(d.id)).toHaveLength(1);
  });

  it('redirects are not followed: a 302 is a failure and the target gets nothing', async () => {
    const target = await new Receiver().start();
    try {
      const ep = await createEndpoint(receiver.url());
      await emit(tenantA);
      const [d] = await deliveriesFor(ep.id);
      receiver.answer = { redirect: target.url('/stolen') };
      await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
      expect(target.hits).toHaveLength(0);
      const [row] = await deliveriesFor(ep.id);
      expect(row).toMatchObject({ status: 'PENDING', last_status_code: 302, last_error: 'HTTP_STATUS' });
    } finally {
      await target.stop();
    }
  });

  it('a receiver that never answers times out (TIMEOUT)', async () => {
    receiver.answer = 'hang';
    const started = Date.now();
    const r = await sendWebhook(receiver.url(), 'whsec_x', { id: randomUUID(), type: 'webhook.test', occurredAt: new Date().toISOString(), data: {} }, { ...DEV_SEND, timeoutMs: 300 });
    expect(r).toEqual({ ok: false, statusCode: null, error: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('the connection goes to the address the guard checked (pinned lookup, no second DNS query)', async () => {
    // "receiver.example.test" exists only in this resolver; system DNS would fail.
    const pinned: Resolver = async (host) => (host === 'receiver.example.test' ? [{ address: '127.0.0.1', family: 4 }] : Promise.reject(new Error('ENOTFOUND')));
    const ep = await createEndpoint(`http://receiver.example.test:${receiver.port}/hook`, undefined, { allowPrivate: true, resolve: pinned });
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), { resolve: pinned, allowPrivate: true });
    expect(receiver.hits).toHaveLength(1);
    expect(receiver.hits[0]!.headers.host).toBe(`receiver.example.test:${receiver.port}`);
  });

  it('re-checked before every delivery: a name that turned private (DNS rebinding) is refused, the receiver gets nothing', async () => {
    let answer = '93.184.216.34';
    const flipping: Resolver = async () => [{ address: answer, family: 4 }];
    const ep = await createEndpoint(`https://rebind.example.test:${receiver.port}/hook`, undefined, { allowPrivate: false, resolve: flipping });
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    answer = '127.0.0.1';
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), { resolve: flipping, allowPrivate: false });
    expect(receiver.hits).toHaveLength(0);
    const [row] = await deliveriesFor(ep.id);
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, last_error: 'BLOCKED_ADDRESS', last_status_code: null });
    answer = '169.254.169.254';
    await owner.query('UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1', [d.id]);
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), { resolve: flipping, allowPrivate: false });
    expect((await deliveriesFor(ep.id))[0]).toMatchObject({ attempts: 2, last_error: 'BLOCKED_ADDRESS' });
  });

  it('an endpoint saved with the dev opt-in is refused once the opt-in is off (http, loopback)', async () => {
    const ep = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), { resolve: publicDns, allowPrivate: false });
    expect(receiver.hits).toHaveLength(0);
    expect((await deliveriesFor(ep.id))[0]).toMatchObject({ status: 'PENDING', last_error: 'NOT_HTTPS' });
    const ip = await sendWebhook(`https://127.0.0.1:${receiver.port}/hook`, 'whsec_x', { id: randomUUID(), type: 'webhook.test', occurredAt: new Date().toISOString(), data: {} }, { resolve: publicDns, allowPrivate: false });
    expect(ip).toEqual({ ok: false, statusCode: null, error: 'BLOCKED_ADDRESS' });
  });

  it('a disabled endpoint stops its pending deliveries (FAILED, ENDPOINT_DISABLED, nothing sent)', async () => {
    const ep = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    await request(appFor()).patch(`/api/webhooks/${ep.id}`).send({ active: false });
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    expect(receiver.hits).toHaveLength(0);
    expect((await deliveriesFor(ep.id))[0]).toMatchObject({ status: 'FAILED', last_error: 'ENDPOINT_DISABLED' });
  });

  it('two jobs for one due delivery at the same time send it once', async () => {
    const ep = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    // The receiver is slow, so the other jobs arrive while the first send is still in flight.
    receiver.delayMs = 1500;
    const first = deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    for (let i = 0; i < 300 && receiver.hits.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(receiver.hits).toHaveLength(1);
    await Promise.all([first, ...Array.from({ length: 4 }, () => deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND))]);
    expect(receiver.hits).toHaveLength(1);
    expect((await deliveriesFor(ep.id))[0]).toMatchObject({ status: 'DELIVERED', attempts: 1 });
  });

  it('malformed job data is skipped without a throw', async () => {
    await expect(deliverWebhook({ tenantId: 'x' }, ctx(), DEV_SEND)).resolves.toBeUndefined();
  });
});

// ---------- Redeliver, test-send, log ----------

describe('redeliver, test-send and the delivery log', () => {
  it('redeliver: FAILED goes out again with a fresh window; PENDING is 409; unknown is 404', async () => {
    const ep = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    const app = appFor();
    expect((await request(app).post(`/api/webhook-deliveries/${d.id}/redeliver`)).status).toBe(409);
    await owner.query("UPDATE webhook_deliveries SET status = 'FAILED', attempts = 290, last_error = 'TIMEOUT', retry_until = now() - interval '1 hour' WHERE id = $1", [d.id]);
    const res = await request(app).post(`/api/webhook-deliveries/${d.id}/redeliver`);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ id: d.id, status: 'PENDING' });
    const [row] = await deliveriesFor(ep.id);
    expect(row).toMatchObject({ status: 'PENDING', attempts: 0, last_error: null });
    expect(row.retry_until.getTime() - Date.now()).toBeGreaterThan(23 * 3600 * 1000);
    expect(await jobsFor(d.id)).toHaveLength(2);
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    expect((await deliveriesFor(ep.id))[0]).toMatchObject({ status: 'DELIVERED', attempts: 1 });
    // A DELIVERED one can be sent again too (the partner lost it); same X-Webhook-Id, so it can deduplicate.
    expect((await request(app).post(`/api/webhook-deliveries/${d.id}/redeliver`)).status).toBe(202);
    await deliverWebhook({ tenantId: tenantA, deliveryId: d.id }, ctx(), DEV_SEND);
    expect(receiver.hits.map((h) => h.headers['x-webhook-id'])).toEqual([d.event_id, d.event_id]);
    expect((await request(app).post(`/api/webhook-deliveries/${randomUUID()}/redeliver`)).status).toBe(404);
    expect((await owner.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'webhook.redelivered' AND subject_id = $1", [d.id])).rows[0].n).toBe(2);
  });

  it('redeliver needs a job queue (503 without one)', async () => {
    const ep = await createEndpoint(receiver.url());
    await emit(tenantA);
    const [d] = await deliveriesFor(ep.id);
    await owner.query("UPDATE webhook_deliveries SET status = 'FAILED' WHERE id = $1", [d.id]);
    auth = as(tenantA);
    expect((await request(appFor(DEV, false)).post(`/api/webhook-deliveries/${d.id}/redeliver`)).status).toBe(503);
  });

  it('test-send: one signed webhook.test call now, result returned, nothing stored', async () => {
    const ep = await createEndpoint(receiver.url());
    const app = appFor();
    const ok = await request(app).post(`/api/webhooks/${ep.id}/test`);
    expect(ok.body).toEqual({ delivered: true, statusCode: 200, error: null });
    const hit = receiver.hits[0]!;
    expect(verifySignature(ep.secret, hit.headers['x-webhook-signature'] as string, hit.body).ok).toBe(true);
    expect(JSON.parse(hit.body)).toEqual({ id: hit.headers['x-webhook-id'], type: 'webhook.test', occurredAt: expect.any(String), data: {} });
    receiver.answer = 500;
    expect((await request(app).post(`/api/webhooks/${ep.id}/test`)).body).toEqual({ delivered: false, statusCode: 500, error: 'HTTP_STATUS' });
    expect(await deliveriesFor(ep.id)).toEqual([]);
  });

  it('test-send obeys the SSRF guard too', async () => {
    const ep = await createEndpoint(receiver.url());
    auth = as(tenantA);
    const res = await request(appFor(PROD)).post(`/api/webhooks/${ep.id}/test`);
    expect(res.body).toEqual({ delivered: false, statusCode: null, error: 'NOT_HTTPS' });
    expect(receiver.hits).toHaveLength(0);
  });

  it('the delivery log lists deliveries newest first, pages by cursor, and never shows the secret', async () => {
    const ep = await createEndpoint(receiver.url());
    for (let i = 0; i < 55; i++) await emit(tenantA);
    const app = appFor();
    const first = await request(app).get(`/api/webhooks/${ep.id}/deliveries`);
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(50);
    expect(Object.keys(first.body.items[0]).sort()).toEqual(
      ['attempts', 'createdAt', 'deliveredAt', 'eventId', 'id', 'lastAttemptAt', 'lastError', 'lastStatusCode', 'nextAttemptAt', 'payload', 'status', 'type'].sort(),
    );
    expect(first.body.items[0]).toMatchObject({ status: 'PENDING', attempts: 0, type: 'certificate.issued' });
    const second = await request(app).get(`/api/webhooks/${ep.id}/deliveries`).query({ cursor: first.body.nextCursor });
    expect(second.body.items).toHaveLength(5);
    expect(second.body.nextCursor).toBeNull();
    const ids = [...first.body.items, ...second.body.items].map((x: { id: string }) => x.id);
    expect(new Set(ids).size).toBe(55);
    const created = [...first.body.items, ...second.body.items].map((x: { createdAt: string }) => x.createdAt);
    expect([...created].sort().reverse()).toEqual(created);
    expect(JSON.stringify([first.body, second.body])).not.toContain(ep.secret);
    expect((await request(app).get(`/api/webhooks/${ep.id}/deliveries`).query({ cursor: 'nope' })).status).toBe(400);
    expect((await request(app).get(`/api/webhooks/${randomUUID()}/deliveries`)).status).toBe(404);
  });
});
