// W1: events (replacing programmes) over HTTP, against real Postgres (RLS on).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { AuthGuard, Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { batchesModule } from '../src/modules/batches/index.js';
import { urls } from './db-urls.js';

let owner: pg.Client;
let pool: Pool;
let app: ReturnType<typeof createApp>;
let tenantA: string;
let tenantB: string;

const guard: AuthGuard = (req, res, next) => {
  const tenantId = req.header('x-test-tenant');
  res.locals.auth = { userId: `user-${tenantId ?? 'none'}`, email: 'staff@example.test', tenantId: tenantId || null };
  next();
};
const as = (tenantId: string) => ({
  get: (path: string) => request(app).get(path).set('x-test-tenant', tenantId),
  post: (path: string, body: unknown) => request(app).post(path).set('x-test-tenant', tenantId).send(body as object),
  patch: (path: string, body: unknown) => request(app).patch(path).set('x-test-tenant', tenantId).send(body as object),
});

const HINDI_EVENT = 'राष्ट्रीय हैकाथॉन 2026';
const full = {
  name: HINDI_EVENT,
  kind: 'hackathon',
  startsOn: '2026-10-06',
  endsOn: '2026-10-11',
  locationKind: 'hybrid',
  location: 'Main Auditorium, Chennai',
  about: 'Two days of building.\r\nOpen to every college.',
};

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  pool = createPool(urls.app, 'cm-test-events');
  const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Events A'), ('Events B') RETURNING id");
  [tenantA, tenantB] = t.rows.map((r) => r.id) as [string, string];
  app = createApp({ role: 'web', pool, modules: [batchesModule], services: {} as Services, authGuard: guard });
});

afterAll(async () => {
  await owner?.end();
  await pool?.end();
});

describe('events', () => {
  it('creates an event with every field, answers it exactly, reads it back, and audits event.created', async () => {
    const res = await as(tenantA).post('/api/events', { ...full, name: `  ${HINDI_EVENT}  ` });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(String),
      ...full,
      about: 'Two days of building.\nOpen to every college.',
      archivedAt: null,
      createdAt: expect.any(String),
    });
    // Dates stay calendar days (no time zone shift), on the way in and out.
    const got = await as(tenantA).get(`/api/events/${res.body.id}`);
    expect(got.body).toEqual(res.body);
    const db = await owner.query("SELECT starts_on::text, ends_on::text FROM events WHERE id = $1", [res.body.id]);
    expect(db.rows[0]).toEqual({ starts_on: '2026-10-06', ends_on: '2026-10-11' });
    const a = await owner.query('SELECT actor, detail FROM audit_log WHERE action = $1 AND subject_id = $2', ['event.created', res.body.id]);
    expect(a.rows).toEqual([{ actor: `user-${tenantA}`, detail: {} }]);
  });

  it('creates an event with only a name and kind; the rest is null', async () => {
    const res = await as(tenantA).post('/api/events', { name: 'Monthly meetup', kind: 'meetup' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ startsOn: null, endsOn: null, locationKind: null, location: null, about: null, archivedAt: null });
  });

  it.each([
    ['a missing name', { kind: 'webinar' }],
    ['a blank name', { name: '   ', kind: 'webinar' }],
    ['a 201-character name', { name: 'n'.repeat(201), kind: 'webinar' }],
    ['a name with a line break', { name: 'a\nb', kind: 'webinar' }],
    ['a name with a bidi override', { name: 'Hack\u202Eathon', kind: 'webinar' }],
    ['a missing kind', { name: 'x' }],
    ['an unknown kind', { name: 'x', kind: 'party' }],
    ['a date not in YYYY-MM-DD', { name: 'x', kind: 'webinar', startsOn: '06/10/2026' }],
    ['a date with a time', { name: 'x', kind: 'webinar', startsOn: '2026-10-06T10:00:00Z' }],
    ['a day that does not exist', { name: 'x', kind: 'webinar', startsOn: '2026-02-30' }],
    ['29 February in a non-leap year', { name: 'x', kind: 'webinar', endsOn: '2027-02-29' }],
    ['an end before the start', { name: 'x', kind: 'webinar', startsOn: '2026-10-11', endsOn: '2026-10-06' }],
    ['an unknown location kind', { name: 'x', kind: 'webinar', locationKind: 'moon' }],
    ['a 301-character location', { name: 'x', kind: 'webinar', location: 'l'.repeat(301) }],
    ['a 2,001-character about', { name: 'x', kind: 'webinar', about: 'a'.repeat(2001) }],
    ['an about with a control character', { name: 'x', kind: 'webinar', about: 'line\u0000' }],
    ['archivedAt on create', { name: 'x', kind: 'webinar', archivedAt: '2026-12-10T00:00:00Z' }],
    ['an unknown key', { name: 'x', kind: 'webinar', credentialTitle: 'x' }],
  ])('refuses %s with 400 INVALID_INPUT and saves nothing', async (_l, body) => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM events WHERE tenant_id = $1', [tenantA])).rows[0].n;
    const res = await as(tenantA).post('/api/events', body);
    expect([res.status, res.body.error]).toEqual([400, 'INVALID_INPUT']);
    expect((await owner.query('SELECT count(*)::int AS n FROM events WHERE tenant_id = $1', [tenantA])).rows[0].n).toBe(before);
  });

  it('accepts a one-day event (end = start) and 29 February in a leap year', async () => {
    const res = await as(tenantA).post('/api/events', { name: 'Leap', kind: 'workshop', startsOn: '2028-02-29', endsOn: '2028-02-29' });
    expect([res.status, res.body.startsOn, res.body.endsOn]).toEqual([201, '2028-02-29', '2028-02-29']);
  });

  it('updates fields, records which changed, and accepts the full object the web app sends', async () => {
    const created = (await as(tenantA).post('/api/events', full)).body;
    const res = await as(tenantA).patch(`/api/events/${created.id}`, { location: 'Online', locationKind: 'online', about: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: HINDI_EVENT, location: 'Online', locationKind: 'online', about: null });
    const a = await owner.query('SELECT detail FROM audit_log WHERE action = $1 AND subject_id = $2', ['event.updated', created.id]);
    expect(a.rows).toEqual([{ detail: { changed: ['locationKind', 'location', 'about'] } }]);
    const { id: _, archivedAt: __, createdAt: ___, ...whole } = res.body;
    const again = await as(tenantA).patch(`/api/events/${created.id}`, { ...whole, kind: 'competition' });
    expect([again.status, again.body.kind]).toEqual([200, 'competition']);
  });

  it('a PATCH of one date is checked against the stored other date: 400, never a database error', async () => {
    const created = (await as(tenantA).post('/api/events', { name: 'Course', kind: 'course', startsOn: '2026-06-01', endsOn: '2026-06-30' })).body;
    const early = await as(tenantA).patch(`/api/events/${created.id}`, { endsOn: '2026-05-31' });
    expect([early.status, early.body]).toEqual([400, { error: 'INVALID_INPUT', detail: [{ path: 'endsOn', code: 'dates_out_of_order' }] }]);
    const late = await as(tenantA).patch(`/api/events/${created.id}`, { startsOn: '2026-07-01' });
    expect(late.status).toBe(400);
    const cleared = await as(tenantA).patch(`/api/events/${created.id}`, { startsOn: null });
    expect([cleared.status, cleared.body.startsOn, cleared.body.endsOn]).toEqual([200, null, '2026-06-30']);
  });

  it('refuses an empty PATCH and a malformed id; answers 404 for an unknown event', async () => {
    const created = (await as(tenantA).post('/api/events', { name: 'x', kind: 'other' })).body;
    expect((await as(tenantA).patch(`/api/events/${created.id}`, {})).status).toBe(400);
    expect((await as(tenantA).patch('/api/events/123', { name: 'y' })).status).toBe(400);
    expect((await as(tenantA).get('/api/events/123')).status).toBe(400);
    expect((await as(tenantA).patch(`/api/events/${crypto.randomUUID()}`, { name: 'y' })).status).toBe(404);
    expect((await as(tenantA).get(`/api/events/${crypto.randomUUID()}`)).status).toBe(404);
  });

  it('archives with the server clock (keeping the first archive time), hides archived events from the default list, and un-archives', async () => {
    const created = (await as(tenantA).post('/api/events', { name: 'Old webinar', kind: 'webinar' })).body;
    const before = Date.now();
    const arch = await as(tenantA).patch(`/api/events/${created.id}`, { archivedAt: '1999-01-01T00:00:00Z' });
    expect(arch.status).toBe(200);
    const at = new Date(arch.body.archivedAt).getTime();
    expect(at).toBeGreaterThan(before - 60_000); // not the client's 1999
    const again = await as(tenantA).patch(`/api/events/${created.id}`, { archivedAt: new Date().toISOString() });
    expect(again.body.archivedAt).toBe(arch.body.archivedAt);
    const a = await owner.query('SELECT detail FROM audit_log WHERE action = $1 AND subject_id = $2 ORDER BY id', ['event.updated', created.id]);
    expect(a.rows[0]).toEqual({ detail: { changed: ['archivedAt'] } });

    const ids = async (query: Record<string, string>) => (await as(tenantA).get('/api/events').query({ limit: '100', ...query })).body.items.map((e: { id: string }) => e.id);
    expect(await ids({})).not.toContain(created.id);
    expect(await ids({ archived: 'false' })).not.toContain(created.id);
    expect(await ids({ archived: 'true' })).toContain(created.id);
    expect(await ids({ archived: 'true' })).not.toContain((await as(tenantA).post('/api/events', { name: 'Live', kind: 'webinar' })).body.id);
    expect((await as(tenantA).get('/api/events?archived=yes')).status).toBe(400);

    const back = await as(tenantA).patch(`/api/events/${created.id}`, { archivedAt: null });
    expect(back.body.archivedAt).toBeNull();
    expect(await ids({})).toContain(created.id);
  });

  it('pages newest first with a cursor, also when rows share a created_at', async () => {
    const t = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Paging') RETURNING id");
    const tid = t.rows[0]!.id;
    // One statement: all five share now(), so only the id tie-breaker orders them.
    await owner.query("INSERT INTO events (tenant_id, name) SELECT $1, 'E' || g FROM generate_series(1, 5) g", [tid]);
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const res: request.Response = await as(tid).get('/api/events').query(cursor ? { limit: 2, cursor } : { limit: 2 });
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeLessThanOrEqual(2);
      seen.push(...res.body.items.map((p: { id: string }) => p.id));
      cursor = res.body.nextCursor;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toEqual([...seen].sort().reverse());
  });

  it('refuses a tampered cursor and a limit over 100', async () => {
    expect((await as(tenantA).get('/api/events?cursor=bm9wZQ')).status).toBe(400);
    const wellFormedButWrong = Buffer.from(JSON.stringify(['yesterday', 'not-a-uuid'])).toString('base64url');
    const res = await as(tenantA).get('/api/events').query({ cursor: wellFormedButWrong });
    expect([res.status, res.body.error]).toEqual([400, 'INVALID_CURSOR']);
    expect((await as(tenantA).get('/api/events?limit=101')).status).toBe(400);
  });

  it('answers 403 NO_ORGANISATION to a user without a tenant', async () => {
    const res = await request(app).get('/api/events');
    expect([res.status, res.body.error]).toEqual([403, 'NO_ORGANISATION']);
  });

  it("tenant isolation: B can't list, read or change A's events", async () => {
    const created = (await as(tenantA).post('/api/events', { name: 'A only', kind: 'conference' })).body;
    const list = await as(tenantB).get('/api/events?limit=100');
    expect(list.body.items.map((e: { id: string }) => e.id)).not.toContain(created.id);
    expect((await as(tenantB).get(`/api/events/${created.id}`)).status).toBe(404);
    expect((await as(tenantB).patch(`/api/events/${created.id}`, { name: 'Hijacked' })).status).toBe(404);
    expect((await as(tenantB).patch(`/api/events/${created.id}`, { archivedAt: new Date().toISOString() })).status).toBe(404);
    const row = await owner.query('SELECT name, archived_at FROM events WHERE id = $1', [created.id]);
    expect(row.rows[0]).toEqual({ name: 'A only', archived_at: null });
  });
});
