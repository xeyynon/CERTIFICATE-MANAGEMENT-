import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { createAuth } from '../src/modules/auth/auth.js';
import { loadAuthConfig } from '../src/modules/auth/config.js';
import { authModule, createAuthGuard } from '../src/modules/auth/index.js';
import { urls } from './db-urls.js';

// Test-only values, set before the auth instance is created (it reads env lazily).
const BASE = 'http://127.0.0.1:4100';
process.env.BETTER_AUTH_SECRET = 'test-only-secret-for-lane-1-auth-0123456789';
process.env.PUBLIC_BASE_URL = BASE;
delete process.env.AUTH_TRUSTED_ORIGINS;

const PASSWORD = 'correct horse battery staple';
const LONG_NAME = 'Venkataraghavan Subramaniam Krishnamurthy Ananthapadmanabhan Lakshminarayanan Raghunathan Seshadri Iyengar Ramaswamy'.slice(0, 120);

let owner: pg.Client;
let appPool: Pool;
let verifyPool: Pool;
let app: ReturnType<typeof createApp>;
let n = 0;
const email = (tag: string) => `${tag}.${Date.now()}.${++n}@example.com`;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-auth');
  verifyPool = createPool(urls.verify, 'cm-test-auth-verify');
  // Auth never calls other lanes' services; an empty fake is enough.
  app = createApp({ role: 'web', pool: appPool, modules: [authModule], services: {} as Services, authGuard: createAuthGuard({ role: 'web', pool: appPool }) });
});

// Each test starts with fresh rate-limit counters (sign-up and sign-in allow 3 per 10 s per IP).
beforeEach(async () => {
  await owner.query('DELETE FROM "rateLimit"');
});

afterAll(async () => {
  await owner?.end();
  await appPool?.end();
  await verifyPool?.end();
});

async function signUp(name: string, mail = email('user')) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/sign-up/email').send({ name, email: mail, password: PASSWORD });
  expect(res.status).toBe(200);
  return { agent, email: mail, userId: res.body.user.id as string, cookies: res.headers['set-cookie'] as unknown as string[] };
}

describe('sign-up, sign-in, sign-out', () => {
  it('signs up, signs out, signs back in, and /api/me returns the user with no organisation', async () => {
    const { agent, email: mail, userId } = await signUp('प्रिया शर्मा');
    expect((await agent.post('/api/auth/sign-out').set('Origin', BASE).send({})).status).toBe(200);
    expect((await agent.get('/api/me')).status).toBe(401);

    const signIn = await agent.post('/api/auth/sign-in/email').set('Origin', BASE).send({ email: mail, password: PASSWORD });
    expect(signIn.status).toBe(200);
    const me = await agent.get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ user: { id: userId, email: mail, name: 'प्रिया शर्मा' }, organisation: null, organisations: [] });
  });

  it('a signed-out session cookie no longer opens private routes', async () => {
    const { agent, cookies } = await signUp('கார்த்திகேயன் சுப்பிரமணியம்');
    expect((await agent.post('/api/auth/sign-out').set('Origin', BASE).send({})).status).toBe(200);
    const replay = await request(app).get('/api/me').set('Cookie', cookies.map((c) => c.split(';')[0]).join('; '));
    expect(replay.status).toBe(401);
  });

  it('a wrong password and an unknown e-mail get the same 401 answer', async () => {
    const { email: mail } = await signUp('Asha Rao');
    const wrong = await request(app).post('/api/auth/sign-in/email').send({ email: mail, password: 'not the password at all' });
    const unknown = await request(app).post('/api/auth/sign-in/email').send({ email: email('nobody'), password: 'not the password at all' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(wrong.headers['set-cookie']).toBeUndefined();
  });

  it('sign-up accepts a 120-character name and refuses a 201-character one', async () => {
    const ok = await signUp(LONG_NAME);
    expect((await ok.agent.get('/api/me')).body.user.name).toBe(LONG_NAME);
    const tooLong = await request(app).post('/api/auth/sign-up/email').send({ name: 'x'.repeat(201), email: email('long'), password: PASSWORD });
    expect(tooLong.status).toBe(400);
  });

  it('an oversized auth request body is refused before Better Auth reads it', async () => {
    const res = await request(app).post('/api/auth/sign-in/email').set('Content-Type', 'application/json').send(JSON.stringify({ email: 'a@example.com', password: 'p'.repeat(20_000) }));
    expect(res.status).toBe(413);
  });
});

describe('rate limit (Better Auth, database storage)', () => {
  it('blocks the 4th sign-in in 10 seconds from one client, and a spoofed X-Forwarded-For does not reset it', async () => {
    const { email: mail } = await signUp('Rate Limit Tester');
    await owner.query('DELETE FROM "rateLimit"');
    const attempt = (xff?: string) => {
      const r = request(app).post('/api/auth/sign-in/email');
      if (xff) r.set('X-Forwarded-For', xff);
      return r.send({ email: mail, password: 'wrong password here' });
    };
    for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);
    const blocked = await attempt();
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['x-retry-after'])).toBeGreaterThan(0);
    expect((await attempt('203.0.113.7')).status).toBe(429);
    expect((await attempt(`203.0.113.8`)).status).toBe(429);
    const rows = await owner.query('SELECT key FROM "rateLimit" WHERE key LIKE $1', ['%|/sign-in/email']);
    expect(rows.rowCount).toBe(1); // one bucket: the socket address, not the header
  });
});

describe('session cookie', () => {
  it('is HttpOnly and SameSite=Lax, and not Secure on an http base URL', async () => {
    const { cookies } = await signUp('Cookie Http');
    const session = cookies.find((c) => c.startsWith('better-auth.session_token='));
    expect(session).toBeDefined();
    expect(session).toMatch(/;\s*HttpOnly/i);
    expect(session).toMatch(/;\s*SameSite=Lax/i);
    expect(session).not.toMatch(/;\s*Secure/i);
  });

  it('is Secure (with the __Secure- prefix) when PUBLIC_BASE_URL is https', async () => {
    const auth = createAuth(appPool, { ...process.env, PUBLIC_BASE_URL: 'https://certs.example.com' });
    const { headers } = await auth.api.signUpEmail({ body: { name: 'Cookie Https', email: email('https'), password: PASSWORD }, returnHeaders: true });
    const session = headers.getSetCookie().find((c) => c.startsWith('__Secure-better-auth.session_token='));
    expect(session).toBeDefined();
    expect(session).toMatch(/;\s*Secure/i);
    expect(session).toMatch(/;\s*HttpOnly/i);
    expect(session).toMatch(/;\s*SameSite=Lax/i);
  });
});

describe('guard', () => {
  it('answers 401 on private routes without a session, and with a forged cookie', async () => {
    const none = await request(app).get('/api/me');
    expect(none.status).toBe(401);
    expect(none.body).toEqual({ error: 'UNAUTHENTICATED' });
    expect((await request(app).post('/api/organisations').send({ name: 'x', kind: 'club' })).status).toBe(401);
    expect((await request(app).post('/api/organisations/00000000-0000-4000-8000-000000000000/activate').send({})).status).toBe(401);
    expect((await request(app).patch('/api/organisation').send({ name: 'x' })).status).toBe(401);
    const forged = await request(app).get('/api/me').set('Cookie', 'better-auth.session_token=forged.value');
    expect(forged.status).toBe(401);
  });
});

// The session cookie pair(s) from a sign-up, plus any extra cookies, as one Cookie header.
const cookieHeader = (setCookies: string[], ...extra: string[]) => [...setCookies.map((c) => c.split(';')[0]), ...extra].join('; ');
const orgBody = (name: string, over: Record<string, unknown> = {}) => ({ name, kind: 'club', ...over });

describe('organisations and tenancy', () => {
  it('creates an organisation with its profile (201), makes it active, and writes one audit row', async () => {
    const { agent, userId } = await signUp('Owner One');
    const name = 'கார்த்திகேயன் சுப்பிரமணியம் பயிற்சி மையம்';
    const created = await agent
      .post('/api/organisations')
      .send({ name: `  ${name}  `, kind: 'institute', website: 'https://training.example.org', contactEmail: 'office@example.org' });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ id: expect.any(String), name, kind: 'institute' });

    const me = await agent.get('/api/me');
    expect(me.body.organisation).toEqual({
      id: created.body.id,
      name,
      kind: 'institute',
      website: 'https://training.example.org',
      contactEmail: 'office@example.org',
      approvalsRequired: 0,
      memberRole: 'owner',
    });
    expect(me.body.organisations).toEqual([{ id: created.body.id, name, kind: 'institute' }]);

    const audit = await owner.query('SELECT actor, action, subject_type, subject_id FROM audit_log WHERE tenant_id = $1', [created.body.id]);
    expect(audit.rows).toEqual([{ actor: userId, action: 'organisation.created', subject_type: 'tenant', subject_id: created.body.id }]);
  });

  it('a user may create a second organisation; it becomes active and both are listed oldest first', async () => {
    const { agent, userId } = await signUp('Two Orgs Owner');
    const first = (await agent.post('/api/organisations').send(orgBody('First Club'))).body.id as string;
    const second = await agent.post('/api/organisations').send(orgBody('दूसरा समुदाय', { kind: 'community' }));
    expect(second.status).toBe(201);
    const me = (await agent.get('/api/me')).body;
    expect(me.organisation.id).toBe(second.body.id);
    expect(me.organisations).toEqual([
      { id: first, name: 'First Club', kind: 'club' },
      { id: second.body.id, name: 'दूसरा समुदाय', kind: 'community' },
    ]);
    const members = await owner.query('SELECT tenant_id FROM memberships WHERE user_id = $1 ORDER BY created_at', [userId]);
    expect(members.rows.map((r) => r.tenant_id)).toEqual([first, second.body.id]);
  });

  it('activate switches the active organisation (204), and tenant-scoped writes follow it', async () => {
    const { agent } = await signUp('Switching Owner');
    const a = (await agent.post('/api/organisations').send(orgBody('Org Alpha'))).body.id as string;
    const b = (await agent.post('/api/organisations').send(orgBody('Org Beta'))).body.id as string;

    expect((await agent.post(`/api/organisations/${a}/activate`).send({})).status).toBe(204);
    expect((await agent.get('/api/me')).body.organisation.id).toBe(a);
    expect((await agent.patch('/api/organisation').send({ name: 'Alpha Renamed' })).body.id).toBe(a);

    expect((await agent.post(`/api/organisations/${b}/activate`).send({})).status).toBe(204);
    expect((await agent.patch('/api/organisation').send({ website: 'https://beta.example.org' })).body.id).toBe(b);

    const rows = await owner.query('SELECT id, name, website FROM tenants WHERE id = ANY($1) ORDER BY name', [[a, b]]);
    expect(rows.rows).toEqual([
      { id: a, name: 'Alpha Renamed', website: null },
      { id: b, name: 'Org Beta', website: 'https://beta.example.org' },
    ]);
    const audit = await owner.query("SELECT tenant_id FROM audit_log WHERE action = 'organisation.updated' AND tenant_id = ANY($1) ORDER BY id", [[a, b]]);
    expect(audit.rows.map((r) => r.tenant_id)).toEqual([a, b]);
  });

  it('activate answers 404 for an organisation the user is not a member of, or a malformed id, and the active one stays', async () => {
    const mine = await signUp('Member Owner');
    const other = await signUp('Other Owner');
    const own = (await mine.agent.post('/api/organisations').send(orgBody('Mine'))).body.id as string;
    const foreign = (await other.agent.post('/api/organisations').send(orgBody('Not Mine'))).body.id as string;
    for (const id of [foreign, '00000000-0000-4000-8000-000000000000', 'not-a-uuid', `${own}x`]) {
      const res = await mine.agent.post(`/api/organisations/${id}/activate`).send({});
      expect(res.status, id).toBe(404);
      expect(res.body).toEqual({ error: 'NOT_FOUND' });
      expect(res.headers['set-cookie'], id).toBeUndefined();
    }
    expect((await mine.agent.get('/api/me')).body.organisation.id).toBe(own);
  });

  it('a cm_org cookie naming a foreign organisation is ignored: the oldest own membership is used, and writes stay there', async () => {
    const a = await signUp('Cookie Victim Owner');
    const b = await signUp('Cookie Attacker');
    const orgA = (await a.agent.post('/api/organisations').send(orgBody('Org A'))).body.id as string;
    const orgB1 = (await b.agent.post('/api/organisations').send(orgBody('Org B1'))).body.id as string;
    await b.agent.post('/api/organisations').send(orgBody('Org B2'));

    const forged = cookieHeader(b.cookies, `cm_org=${orgA}`);
    const me = await request(app).get('/api/me').set('Cookie', forged);
    expect(me.status).toBe(200);
    expect(me.body.organisation.id).toBe(orgB1); // B's oldest, never A's
    expect(me.body.organisations.map((o: { id: string }) => o.id)).not.toContain(orgA);
    const patched = await request(app).patch('/api/organisation').set('Cookie', forged).send({ name: 'Hijacked?' });
    expect(patched.body.id).toBe(orgB1);
    expect((await owner.query('SELECT name FROM tenants WHERE id = $1', [orgA])).rows[0].name).toBe('Org A');
  });

  it('a malformed cm_org cookie falls back to the oldest membership and never errors; with no membership there is none', async () => {
    const u = await signUp('Garbage Cookie Owner');
    const org = (await u.agent.post('/api/organisations').send(orgBody('Only Org'))).body.id as string;
    for (const value of ["x' OR 1=1 --", '', 'null', `${org}0`, '%00']) {
      const res = await request(app).get('/api/me').set('Cookie', cookieHeader(u.cookies, `cm_org=${value}`));
      expect(res.status, value).toBe(200);
      expect(res.body.organisation.id, value).toBe(org);
    }
    const none = await signUp('No Org Yet');
    const res = await request(app).get('/api/me').set('Cookie', cookieHeader(none.cookies, `cm_org=${org}`));
    expect(res.body).toMatchObject({ organisation: null, organisations: [] });
    expect((await request(app).patch('/api/organisation').set('Cookie', cookieHeader(none.cookies, `cm_org=${org}`)).send({ name: 'x' })).status).toBe(403);
  });

  it('the cm_org cookie is HttpOnly, SameSite=Lax, Path=/ and not Secure on an http base URL', async () => {
    const { agent } = await signUp('Org Cookie Http');
    const created = await agent.post('/api/organisations').send(orgBody('Cookie Org'));
    const c = (created.headers['set-cookie'] as unknown as string[]).find((s) => s.startsWith('cm_org='));
    expect(c).toBeDefined();
    expect(c).toContain(`cm_org=${created.body.id};`);
    expect(c).toMatch(/;\s*HttpOnly/i);
    expect(c).toMatch(/;\s*SameSite=Lax/i);
    expect(c).toMatch(/;\s*Path=\//i);
    expect(c).not.toMatch(/;\s*Secure/i);
    const again = await agent.post(`/api/organisations/${created.body.id}/activate`).send({});
    expect((again.headers['set-cookie'] as unknown as string[]).find((s) => s.startsWith('cm_org='))).toMatch(/HttpOnly.*SameSite=Lax|SameSite=Lax.*HttpOnly/i);
  });

  it('the cm_org cookie is Secure when PUBLIC_BASE_URL is https', async () => {
    const { userId } = await signUp('Org Cookie Https');
    const fakeGuard: AuthGuard = (_req, res, next) => {
      res.locals.auth = { userId, email: 'x@example.com', tenantId: null };
      next();
    };
    process.env.PUBLIC_BASE_URL = 'https://certs.example.com';
    let httpsApp: ReturnType<typeof createApp>;
    try {
      httpsApp = createApp({ role: 'web', pool: appPool, modules: [authModule], services: {} as Services, authGuard: fakeGuard });
    } finally {
      process.env.PUBLIC_BASE_URL = BASE;
    }
    const res = await request(httpsApp).post('/api/organisations').send(orgBody('Secure Org'));
    expect(res.status).toBe(201);
    const c = (res.headers['set-cookie'] as unknown as string[]).find((s) => s.startsWith('cm_org='));
    expect(c).toMatch(/;\s*Secure/i);
    expect(c).toMatch(/;\s*HttpOnly/i);
  });

  it('refuses bad organisation input with 400: name, kind, a non-https website, a bad e-mail', async () => {
    const { agent } = await signUp('Bad Input');
    const bad = [
      { name: '   ', kind: 'club' },
      { name: 'x'.repeat(201), kind: 'club' },
      { kind: 'club' },
      { name: 'No kind' },
      { name: 'Bad kind', kind: 'school' },
      { name: 'Plain http', kind: 'club', website: 'http://example.org' },
      { name: 'Script', kind: 'club', website: 'javascript:alert(1)' },
      { name: 'Upper', kind: 'club', website: 'HTTPS://example.org' },
      { name: 'Too long', kind: 'club', website: `https://example.org/${'a'.repeat(181)}` },
      { name: 'Mail', kind: 'club', contactEmail: 'not-an-email' },
    ];
    for (const body of bad) expect((await agent.post('/api/organisations').send(body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    expect((await agent.get('/api/me')).body).toMatchObject({ organisation: null, organisations: [] });
    // Blank optional fields mean "none".
    const ok = await agent.post('/api/organisations').send({ name: 'Blank Optional', kind: 'other', website: '  ', contactEmail: '' });
    expect(ok.status).toBe(201);
    expect((await agent.get('/api/me')).body.organisation).toMatchObject({ website: null, contactEmail: null });
  });

  it('PATCH /organisation updates the active profile, clears with null, and audits field names only', async () => {
    const { agent, userId } = await signUp('Profile Owner');
    const id = (await agent.post('/api/organisations').send(orgBody('Profile Org', { website: 'https://old.example.org', contactEmail: 'old@example.org' }))).body.id;
    const res = await agent.patch('/api/organisation').send({ kind: 'nonprofit', website: null, contactEmail: 'new.contact@example.org' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id, name: 'Profile Org', kind: 'nonprofit', website: null, contactEmail: 'new.contact@example.org' });
    const audit = await owner.query("SELECT actor, subject_id, detail FROM audit_log WHERE tenant_id = $1 AND action = 'organisation.updated'", [id]);
    expect(audit.rows).toEqual([{ actor: userId, subject_id: id, detail: { fields: ['kind', 'website', 'contactEmail'] } }]);
    expect(JSON.stringify(audit.rows)).not.toContain('new.contact');
  });

  it('PATCH /organisation refuses an http website, an unknown kind and an empty body with 400, and changes nothing', async () => {
    const { agent } = await signUp('Strict Profile');
    const id = (await agent.post('/api/organisations').send(orgBody('Strict Org', { website: 'https://strict.example.org' }))).body.id;
    for (const body of [{ website: 'http://strict.example.org' }, { kind: 'school' }, {}, { name: '' }, { name: null }])
      expect((await agent.patch('/api/organisation').send(body)).status, JSON.stringify(body)).toBe(400);
    expect((await owner.query('SELECT name, kind, website FROM tenants WHERE id = $1', [id])).rows[0]).toEqual({ name: 'Strict Org', kind: 'club', website: 'https://strict.example.org' });
  });

  it('the database refuses an http website even past the route, keeping nothing', async () => {
    const { userId } = await signUp('Past The Route');
    await expect(appPool.query('SELECT create_organisation($1, $2, $3, $4, $5)', ['Http Org', 'club', 'http://x.example.org', null, userId])).rejects.toMatchObject({ code: '23514' });
    expect((await owner.query('SELECT count(*)::int AS n FROM tenants WHERE name = $1', ['Http Org'])).rows[0].n).toBe(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM memberships WHERE user_id = $1', [userId])).rows[0].n).toBe(0);
  });

  it("user A's session never sees tenant B", async () => {
    const a = await signUp('Tenant A Owner');
    const b = await signUp('Tenant B Owner');
    const orgA = (await a.agent.post('/api/organisations').send(orgBody('Org A'))).body.id as string;
    const orgB = (await b.agent.post('/api/organisations').send(orgBody('Org B'))).body.id as string;
    expect(orgA).not.toBe(orgB);

    expect((await a.agent.get('/api/me')).body.organisations).toEqual([{ id: orgA, name: 'Org A', kind: 'club' }]);
    expect((await b.agent.get('/api/me')).body.organisations).toEqual([{ id: orgB, name: 'Org B', kind: 'club' }]);

    // A's tenant scope sees only A's tenant, membership and audit rows.
    const seen = await withTenant(appPool, orgA, async ({ client }) => ({
      tenants: (await client.query('SELECT id FROM tenants')).rows.map((r) => r.id),
      members: (await client.query('SELECT user_id FROM memberships')).rows.map((r) => r.user_id),
      audit: (await client.query('SELECT DISTINCT tenant_id FROM audit_log')).rows.map((r) => r.tenant_id),
    }));
    expect(seen).toEqual({ tenants: [orgA], members: [a.userId], audit: [orgA] });
  });

  it('the app role cannot add a membership directly, even inside its own tenant, and sees none without a tenant', async () => {
    const ownerUser = await signUp('Org Owner');
    const outsider = await signUp('Outsider');
    const org = (await ownerUser.agent.post('/api/organisations').send(orgBody('Own Org'))).body.id as string;
    // Inside the tenant RLS would allow the row, so only the missing INSERT grant can refuse it.
    await expect(
      withTenant(appPool, org, ({ client }) => client.query('INSERT INTO memberships (user_id, tenant_id) VALUES ($1, $2)', [outsider.userId, org])),
    ).rejects.toMatchObject({ code: '42501' });
    expect((await appPool.query('SELECT * FROM memberships')).rowCount).toBe(0);
    expect((await appPool.query('SELECT * FROM tenants')).rowCount).toBe(0);
  });
});

describe('verify role', () => {
  it('is refused on every auth and tenancy table and function', async () => {
    for (const table of ['"user"', 'session', 'account', 'verification', '"rateLimit"', 'memberships']) {
      await expect(verifyPool.query(`SELECT * FROM ${table} LIMIT 1`), table).rejects.toMatchObject({ code: '42501' });
    }
    await expect(verifyPool.query("SELECT membership_tenant('x', NULL)")).rejects.toMatchObject({ code: '42501' });
    await expect(verifyPool.query("SELECT * FROM user_organisations('x')")).rejects.toMatchObject({ code: '42501' });
    await expect(verifyPool.query("SELECT create_organisation('x', 'club', NULL, NULL, 'y')")).rejects.toMatchObject({ code: '42501' });
    // Phase 2 (0011)
    for (const table of ['invites', 'batch_approvals']) {
      await expect(verifyPool.query(`SELECT * FROM ${table} LIMIT 1`), table).rejects.toMatchObject({ code: '42501' });
    }
    await expect(verifyPool.query("SELECT * FROM active_membership('x', NULL)")).rejects.toMatchObject({ code: '42501' });
    await expect(verifyPool.query("SELECT accept_invite('x', 'y', 'z')")).rejects.toMatchObject({ code: '42501' });
  });
});

describe('auth settings', () => {
  it('refuse to start without BETTER_AUTH_SECRET, naming the variable and never a value', () => {
    expect(() => loadAuthConfig({ PUBLIC_BASE_URL: BASE })).toThrow(/BETTER_AUTH_SECRET/);
    const short = 'short-secret-value';
    let text = '';
    try {
      loadAuthConfig({ PUBLIC_BASE_URL: BASE, BETTER_AUTH_SECRET: short });
    } catch (e) {
      text = String(e);
    }
    expect(text).toMatch(/BETTER_AUTH_SECRET/);
    expect(text).not.toContain(short);
  });

  it('refuse a missing PUBLIC_BASE_URL and the .env.example placeholder secret on https', () => {
    expect(() => loadAuthConfig({ BETTER_AUTH_SECRET: 'x'.repeat(40) })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => loadAuthConfig({ PUBLIC_BASE_URL: 'https://certs.example.com', BETTER_AUTH_SECRET: 'test_dev_only_change_me_0123456789abcdef' })).toThrow(/BETTER_AUTH_SECRET/);
    expect(loadAuthConfig({ PUBLIC_BASE_URL: BASE, BETTER_AUTH_SECRET: 'x'.repeat(40), AUTH_TRUSTED_ORIGINS: 'http://127.0.0.1:5180, http://localhost:5180' }).AUTH_TRUSTED_ORIGINS).toEqual([
      'http://127.0.0.1:5180',
      'http://localhost:5180',
    ]);
  });
});
