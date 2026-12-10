// P1 test helpers (team, approvals, permissions). Synthetic people and organisations only.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { expect } from 'vitest';
import type { MemberRole } from '../src/contracts.js';

// Test-only values, set before any auth instance is created (it reads env lazily).
export const BASE = 'http://127.0.0.1:4100';
process.env.BETTER_AUTH_SECRET = 'test-only-secret-for-lane-p1-team-0123456789';
process.env.PUBLIC_BASE_URL = BASE;
delete process.env.AUTH_TRUSTED_ORIGINS;

export const PASSWORD = 'correct horse battery staple';
export const LONG_NAME = 'Venkataraghavan Subramaniam Krishnamurthy Ananthapadmanabhan Lakshminarayanan Raghunathan Seshadri Iyengar Ramaswamy'.slice(0, 120);
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let n = 0;
export const email = (tag: string) => `${tag}.${Date.now()}.${++n}@example.com`;

export type User = { agent: ReturnType<typeof request.agent>; userId: string; email: string; name: string; session: string };

/** Signs up through the real auth routes. Clears the rate-limit table first (3 sign-ups per 10 s per IP). */
export async function signUp(app: Parameters<typeof request.agent>[0], owner: pg.Client, name: string, mail = email('user')): Promise<User> {
  await owner.query('DELETE FROM "rateLimit"');
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/sign-up/email').send({ name, email: mail, password: PASSWORD });
  expect(res.status).toBe(200);
  const session = (res.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]!).find((c) => c.includes('session_token='))!;
  return { agent, userId: res.body.user.id as string, email: mail, name, session };
}

/** Creates an organisation through the route (the user becomes its owner and it becomes active). */
export async function createOrg(u: User, name = `Org ${randomBytes(3).toString('hex')}`): Promise<string> {
  const res = await u.agent.post('/api/organisations').send({ name, kind: 'club' });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

/** Adds a membership directly (owner role, past RLS): the invite flow has its own tests. */
export async function addMember(owner: pg.Client, tenantId: string, userId: string, role: MemberRole): Promise<void> {
  await owner.query('INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, $3)', [userId, tenantId, role]);
}

export async function setPolicy(owner: pg.Client, tenantId: string, approvalsRequired: number): Promise<void> {
  await owner.query('UPDATE tenants SET approvals_required = $2 WHERE id = $1', [tenantId, approvalsRequired]);
}

/** One run with one recipient, created by `createdBy`. */
export async function seedRun(owner: pg.Client, tenantId: string, createdBy: string, status = 'READY'): Promise<string> {
  const ev = await owner.query<{ id: string }>("INSERT INTO events (tenant_id, name, kind) VALUES ($1, 'प्रशिक्षण शिविर 2026', 'workshop') RETURNING id", [tenantId]);
  const tpl = await owner.query<{ id: string }>("INSERT INTO templates (tenant_id, name) VALUES ($1, 'Default') RETURNING id", [tenantId]);
  const tv = await owner.query<{ id: string }>(
    `INSERT INTO template_versions (tenant_id, template_id, version, background_key, background_sha256, page_width_pt, page_height_pt, layout)
     VALUES ($1, $2, 1, 'bg/test.jpg', 'x', 841.89, 595.28, '{"version":1,"fields":[],"showVerifyDomain":true}') RETURNING id`,
    [tenantId, tpl.rows[0]!.id],
  );
  const b = await owner.query<{ id: string }>(
    `INSERT INTO batches (tenant_id, event_id, template_version_id, role, name, status, row_count, created_by)
     VALUES ($1, $2, $3, 'Participant', 'Run', $4, 1, $5) RETURNING id`,
    [tenantId, ev.rows[0]!.id, tv.rows[0]!.id, status, createdBy],
  );
  await owner.query(
    `INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, email, identity_key) VALUES ($1, $2, 2, 'கார்த்திகேயன் சுப்பிரமணியம்', 'k@example.test', 'e:k@example.test')`,
    [tenantId, b.rows[0]!.id],
  );
  return b.rows[0]!.id;
}

export const count = async (owner: pg.Client, sql: string, params: unknown[]) => (await owner.query<{ n: number }>(sql, params)).rows[0]!.n;
export const auditCount = (owner: pg.Client, action: string, subjectId: string) =>
  count(owner, 'SELECT count(*)::int AS n FROM audit_log WHERE action = $1 AND subject_id = $2', [action, subjectId]);
