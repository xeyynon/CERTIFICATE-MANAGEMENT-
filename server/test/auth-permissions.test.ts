// P1: the central permission table (auth/permissions.ts) and the guard that applies it.
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, createOrg, signUp, type User } from './team-helpers.js';
import { createApp } from '../src/app.js';
import type { AppModule, MemberRole, ModuleContext, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { authModule, createAuthGuard } from '../src/modules/auth/index.js';
import { PERMISSIONS } from '../src/modules/auth/permissions.js';
import { modules } from '../src/modules/index.js';
import { urls } from './db-urls.js';

/**
 * The contract's permission table, written out by hand (CONTRACT.md "Permissions"), so a flipped entry in
 * PERMISSIONS fails here. Values: who gets through. signedIn = everyone signed in.
 */
const EXPECTED: Record<string, 'signedIn' | 'member' | 'maker' | 'checker' | 'owner'> = {
  'GET /me': 'signedIn',
  'POST /organisations': 'signedIn',
  'POST /organisations/:id/activate': 'signedIn',
  'PATCH /organisation': 'owner',
  'PATCH /organisation/policy': 'owner',
  'GET /members': 'owner',
  'PATCH /members/:userId': 'owner',
  'DELETE /members/:userId': 'owner',
  'GET /invites': 'owner',
  'POST /invites': 'owner',
  'DELETE /invites/:id': 'owner',
  'POST /invites/accept': 'signedIn',
  'POST /batches/:id/submit': 'maker',
  'POST /batches/:id/approve': 'checker',
  'POST /batches/:id/return': 'checker',
  'POST /batches/:id/reject': 'checker',
  'GET /batches/:id/approvals': 'member',
  'GET /events': 'member',
  'GET /events/:id': 'member',
  'POST /events': 'maker',
  'PATCH /events/:id': 'maker',
  'GET /events/:id/rules': 'member',
  'PUT /events/:id/rules': 'maker',
  'GET /events/:id/rules/versions': 'member',
  'GET /presets': 'member',
  'GET /batches': 'member',
  'POST /batches': 'maker',
  'GET /batches/:id': 'member',
  'PATCH /batches/:id': 'maker',
  'DELETE /batches/:id': 'maker',
  'GET /batches/:id/recipients': 'member',
  'POST /batches/:id/recipients/:recipientId/override': 'maker',
  'GET /templates': 'member',
  'POST /templates': 'maker',
  'GET /templates/:id': 'member',
  'PUT /templates/:id/layout': 'maker',
  'POST /templates/:id/copy': 'maker',
  'GET /template-versions/:id/background': 'member',
  'POST /template-versions/:id/preview': 'member',
  'POST /batches/:id/issue': 'maker',
  'GET /batches/:id/progress': 'member',
  'GET /batches/:id/export/nad': 'maker',
  'GET /certificates': 'member',
  'GET /certificates/:id': 'member',
  'POST /certificates/:id/revoke': 'maker',
  'POST /certificates/:id/resend': 'maker',
  'GET /batches/:id/deliveries': 'member',
  'GET /api-keys': 'owner',
  'POST /api-keys': 'owner',
  'DELETE /api-keys/:id': 'owner',
  'GET /webhooks': 'owner',
  'POST /webhooks': 'owner',
  'PATCH /webhooks/:id': 'owner',
  'DELETE /webhooks/:id': 'owner',
  'POST /webhooks/:id/test': 'owner',
  'GET /webhooks/:id/deliveries': 'owner',
  'POST /webhook-deliveries/:id/redeliver': 'owner',
  'GET /organisation/branding': 'member',
  'PATCH /organisation/branding': 'owner',
  'POST /organisation/logo': 'owner',
};
const PASSES: Record<string, MemberRole[]> = {
  signedIn: ['owner', 'issuer', 'approver'],
  member: ['owner', 'issuer', 'approver'],
  maker: ['owner', 'issuer'],
  checker: ['owner', 'approver'],
  owner: ['owner'],
};

let owner: pg.Client;
let appPool: Pool;
let app: ReturnType<typeof createApp>;
/** The probe is mounted first, so every request the guard lets through reaches it. */
let probeApp: ReturnType<typeof createApp>;
const users = {} as Record<MemberRole, User>;
let lonely: User;
let tenantId: string;

// Stands in for every module: answers 200 { reached: true } to anything the guard lets through.
const probe: AppModule = {
  name: 'probe',
  privateRouter: () => {
    const r = express.Router();
    r.all('/{*rest}', (_req, res) => res.json({ reached: true }));
    return r;
  },
};

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-p1-permissions');
  const authGuard = createAuthGuard({ role: 'web', pool: appPool });
  app = createApp({ role: 'web', pool: appPool, modules: [authModule], services: {} as Services, authGuard });
  probeApp = createApp({ role: 'web', pool: appPool, modules: [probe, authModule], services: {} as Services, authGuard });
  users.owner = await signUp(app, owner, 'प्रिया शर्मा');
  tenantId = await createOrg(users.owner, 'Permissions Club');
  users.issuer = await signUp(app, owner, 'கார்த்திகேயன் சுப்பிரமணியம்');
  users.approver = await signUp(app, owner, 'Approver Asha');
  await addMember(owner, tenantId, users.issuer.userId, 'issuer');
  await addMember(owner, tenantId, users.approver.userId, 'approver');
  lonely = await signUp(app, owner, 'No Organisation Yet');
});

afterAll(async () => {
  await owner?.end();
  await appPool?.end();
});

const SAMPLE_ID = '0b9a6f3e-1c2d-4e5f-8a7b-9c0d1e2f3a4b';
const concrete = (path: string) => `/api${path.replace(/:\w+/g, SAMPLE_ID)}`;
const call = (u: User, method: string, path: string, cookie = '') =>
  request(probeApp)
    [method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](path)
    .set('Cookie', `${u.session}${cookie}`)
    .send({});

/** Every route a module mounts behind the guard, as "METHOD /path". Fails on anything it can't list. */
function mountedPrivateRoutes(): string[] {
  const ctx = { role: 'web', pool: appPool, services: {} as Services } as ModuleContext;
  const out: string[] = [];
  for (const m of modules) {
    if (!m.privateRouter) continue;
    const router = m.privateRouter(ctx) as unknown as { stack: Array<{ route?: { path: unknown; methods: Record<string, boolean> }; handle: { stack?: unknown } }> };
    for (const layer of router.stack) {
      // A nested router would hide its routes from this list: refuse it (mount routes on the module router).
      expect(layer.handle.stack, `${m.name}: nested router`).toBeUndefined();
      if (!layer.route) continue;
      expect(typeof layer.route.path, `${m.name}: route path must be a string`).toBe('string');
      for (const method of Object.keys(layer.route.methods)) out.push(`${method.toUpperCase()} ${layer.route.path as string}`);
    }
  }
  return out;
}

describe('permission table', () => {
  it('matches the contract entry for entry', () => {
    const table = Object.fromEntries(PERMISSIONS.map(([m, p, a]) => [`${m} ${p}`, a]));
    expect(PERMISSIONS.length).toBe(Object.keys(table).length); // no duplicate entries
    expect(table).toEqual(EXPECTED);
  });

  it('has an entry for every mounted private route (a new route without one fails here)', () => {
    const mounted = mountedPrivateRoutes();
    // The registry mounts auth, templates, batches, issuance, delivery and team routes today (P2/P3 add more).
    expect(mounted.length).toBeGreaterThanOrEqual(40);
    const table = new Set(PERMISSIONS.map(([m, p]) => `${m} ${p}`));
    const unmapped = mounted.filter((r) => !table.has(r));
    expect(unmapped).toEqual([]);
  });
});

describe('guard applies the table by role', () => {
  it('lets exactly the listed roles through on every entry, and answers 403 FORBIDDEN to the rest', async () => {
    const wrong: string[] = [];
    for (const [route, audience] of Object.entries(EXPECTED)) {
      const [method, path] = route.split(' ') as [string, string];
      for (const role of ['owner', 'issuer', 'approver'] as const) {
        const res = await call(users[role], method, concrete(path));
        const passed = res.status === 200 && res.body.reached === true;
        if (passed !== PASSES[audience]!.includes(role)) wrong.push(`${role} ${route} → ${res.status}`);
        if (!passed && res.status === 403) expect(res.body).toEqual({ error: 'FORBIDDEN', detail: { role, allowed: PASSES[audience] } });
      }
    }
    expect(wrong).toEqual([]);
  });

  it('matches the way Express routes: other letter case and a trailing slash meet the same entry', async () => {
    const { issuer, approver } = users;
    expect((await call(approver, 'GET', '/api/MEMBERS')).status).toBe(403);
    expect((await call(approver, 'GET', '/api/members/')).status).toBe(403);
    expect((await call(issuer, 'POST', `/api/Batches/${SAMPLE_ID}/APPROVE`)).status).toBe(403);
    expect((await call(issuer, 'POST', `/api/batches/${SAMPLE_ID}/approve/`)).status).toBe(403);
    expect((await call(approver, 'POST', `/api/batches/${SAMPLE_ID}/Issue/`)).status).toBe(403);
    expect((await call(issuer, 'POST', '/api/INVITES')).status).toBe(403);
  });

  it('an unlisted route is owner and issuer only, for every method (fails closed for approvers)', async () => {
    expect((await call(users.approver, 'POST', '/api/not-a-route')).status).toBe(403);
    expect((await call(users.approver, 'GET', '/api/not-a-route')).status).toBe(403);
    expect((await call(users.issuer, 'POST', '/api/not-a-route')).body).toEqual({ reached: true });
    expect((await call(users.owner, 'DELETE', '/api/not-a-route')).body).toEqual({ reached: true });
  });

  it('a user without an organisation reaches every route (the route itself answers 403 NO_ORGANISATION)', async () => {
    for (const route of ['GET /me', 'POST /organisations', 'POST /invites/accept', 'GET /members', 'POST /batches/:id/approve']) {
      const [method, path] = route.split(' ') as [string, string];
      expect((await call(lonely, method, concrete(path))).body, route).toEqual({ reached: true });
    }
  });

  it('the role follows the active organisation: owner in one, approver in another', async () => {
    const other = await signUp(app, owner, LONG_NAME_OWNER);
    const otherOrg = await createOrg(other, 'Second Club');
    await addMember(owner, otherOrg, users.owner.userId, 'approver');
    const asOwnerOf = (org: string) => call(users.owner, 'GET', '/api/members', `; cm_org=${org}`);
    expect((await asOwnerOf(tenantId)).body).toEqual({ reached: true });
    const res = await asOwnerOf(otherOrg);
    expect(res.status).toBe(403);
    expect(res.body.detail.role).toBe('approver');
  });

  it('answers 401 before any permission check without a session', async () => {
    expect((await request(probeApp).post('/api/members')).status).toBe(401);
    expect((await request(probeApp).get('/api/me').set('Cookie', 'better-auth.session_token=forged')).status).toBe(401);
  });
});

const LONG_NAME_OWNER = 'Lakshminarayanan Raghunathan Seshadri Iyengar Ramaswamy Venkataraghavan Subramaniam Krishnamurthy Ananthapadmanabhan'.slice(0, 120);
