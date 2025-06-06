// Lane 3: Bitstring Status List (allocation, revocation, publish worker, GET /status/:id).
import { issuerDid } from '../src/modules/credentials/did.js';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { ModuleContext, Services, Signer } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { QUEUES, createBoss } from '../src/jobs.js';
import { LIST_SIZE, createStatusLists, decodeList, encodeList, isSet, statusModule } from '../src/modules/status/index.js';
import { urls } from './db-urls.js';

const BASE = 'https://certs.example.test';
process.env.PUBLIC_BASE_URL = `${BASE}/`; // trailing slash on purpose: the module must strip it

/** Spec Example 3 (https://www.w3.org/TR/vc-bitstring-status-list/ §2.2): an all-zero 16 KB list. */
const SPEC_EXAMPLE_3 = 'uH4sIAAAAAAAAA-3BMQEAAADCoPVPbQwfoAAAAAAAAAAAAAAAAAAAAIC3AYbSVKsAQAAA';

let owner: pg.Client;
let appPool: Pool;
let verifyPool: Pool;
let boss: PgBoss;
let status: ReturnType<typeof createStatusLists>;

/** Fake lane-2 signer: a JWS-shaped string whose payload is the credential, so tests can read it back. */
const signed: Array<{ tenantId: string; credential: Record<string, unknown> }> = [];
const fakeSigner: Signer = {
  issueCredential: async () => {
    throw new Error('not used');
  },
  signCredential: async (tenantId, credential) => {
    signed.push({ tenantId, credential });
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    return { jwt: `${b64({ alg: 'EdDSA', typ: 'vc+jwt', kid: 'test-kid-1' })}.${b64(credential)}.c2ln`, kid: 'test-kid-1' };
  },
  verifyCredential: async () => {
    throw new Error('not used');
  },
};
const payloadOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()) as Record<string, any>;

let services: Services;
let workerCtx: ModuleContext;
const publish = (data: unknown) => statusModule.workers![0]!.handle(data, workerCtx);

async function newTenant(): Promise<string> {
  const r = await owner.query<{ id: string }>("INSERT INTO tenants (name) VALUES ('Status test tenant') RETURNING id");
  return r.rows[0]!.id;
}
const bitsOf = async (listId: string) => (await owner.query<{ bits: Buffer }>('SELECT bits FROM status_lists WHERE id = $1', [listId])).rows[0]!.bits;
const publishJobs = async (listId: string) =>
  (await owner.query<{ state: string }>('SELECT state FROM pgboss.job WHERE name = $1 AND singleton_key = $2', [QUEUES.publishStatusList, listId])).rows;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-status', 20);
  verifyPool = createPool(urls.verify, 'cm-test-status-verify', 2);
  boss = createBoss(urls.app, { worker: false });
  await boss.start();
  status = createStatusLists(boss);
  services = { signer: fakeSigner, status, templates: {} as never, renderer: {} as never, delivery: {} as never, webhooks: { emit: async () => {} }, staticPublish: { scheduleCertificate: async () => {}, scheduleStatusList: async () => {} } };
  workerCtx = { role: 'worker', pool: appPool, boss, services };
});

afterAll(async () => {
  await boss?.stop({ graceful: false });
  await owner?.end();
  await appPool?.end();
  await verifyPool?.end();
});

describe('bitstring encoding (spec §2.2, §3.3-3.4, §7.1)', () => {
  it('decodes the spec Example 3 encodedList to 16 KB of zero bits', () => {
    const bits = decodeList(SPEC_EXAMPLE_3);
    expect(bits.length).toBe(16384);
    expect(bits.every((b) => b === 0)).toBe(true);
  });

  it('encodes as multibase base64url (u prefix, no padding) of GZIP and round-trips', () => {
    const bits = Buffer.alloc(LIST_SIZE / 8);
    bits[0] = 0x80;
    bits[1000] = 0x24;
    bits[16383] = 0x01;
    const encoded = encodeList(bits);
    expect(encoded).toMatch(/^uH4sI[A-Za-z0-9_-]+$/); // "H4sI" = base64 of the GZIP magic 1f 8b 08
    expect(decodeList(encoded).equals(bits)).toBe(true);
  });

  it('index 0 is the most significant bit of the first byte; the last index is the least significant bit of the last byte', () => {
    const bits = Buffer.alloc(LIST_SIZE / 8);
    bits[0] = 0x80;
    bits[16383] = 0x01;
    expect(isSet(bits, 0)).toBe(true);
    expect(isSet(bits, 1)).toBe(false);
    expect(isSet(bits, 7)).toBe(false);
    expect(isSet(bits, LIST_SIZE - 1)).toBe(true);
    expect(isSet(bits, LIST_SIZE - 2)).toBe(false);
    expect(() => isSet(bits, LIST_SIZE)).toThrow(RangeError);
  });

  it('refuses an encodedList without the multibase "u" prefix', () => {
    expect(() => decodeList(SPEC_EXAMPLE_3.slice(1))).toThrow(/multibase/);
  });
});

describe('allocate', () => {
  it('creates a zeroed 131,072-entry list on first use, answers index 0 with the public URL, and schedules its first publish', async () => {
    const tenant = await newTenant();
    const a = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    expect(a.statusIndex).toBe(0);
    expect(a.statusListUrl).toBe(`${BASE}/status/${a.statusListId}`);
    const row = (await owner.query('SELECT tenant_id, size, next_index, length(bits) AS bytes FROM status_lists WHERE id = $1', [a.statusListId])).rows[0];
    expect(row).toEqual({ tenant_id: tenant, size: 131072, next_index: 1, bytes: 16384 });
    expect((await bitsOf(a.statusListId)).every((b) => b === 0)).toBe(true);
    expect(await publishJobs(a.statusListId)).toHaveLength(1);
  });

  it('50 parallel transactions get 50 distinct indexes from one list (no duplicates, no extra lists)', async () => {
    const tenant = await newTenant();
    const results = await Promise.all(Array.from({ length: 50 }, () => withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant))));
    expect(new Set(results.map((r) => r.statusListId)).size).toBe(1);
    expect(results.map((r) => r.statusIndex).sort((x, y) => x - y)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    const lists = await owner.query('SELECT next_index FROM status_lists WHERE tenant_id = $1', [tenant]);
    expect(lists.rows).toEqual([{ next_index: 50 }]);
  });

  it('50 parallel transactions on an existing list never get the same index twice', async () => {
    const tenant = await newTenant();
    await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    const results = await Promise.all(Array.from({ length: 50 }, () => withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant))));
    expect(new Set(results.map((r) => `${r.statusListId}/${r.statusIndex}`)).size).toBe(50);
    expect(results.map((r) => r.statusIndex).sort((x, y) => x - y)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it('a rolled-back allocation hands its index out again', async () => {
    const tenant = await newTenant();
    await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    await expect(
      withTenant(appPool, tenant, async (tx) => {
        await status.allocate(tx, tenant);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    const again = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    expect(again.statusIndex).toBe(1);
  });

  it('when the list is full, the next allocation starts a new list at index 0 and schedules its publish', async () => {
    const tenant = await newTenant();
    const first = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    await owner.query('UPDATE status_lists SET next_index = $2 WHERE id = $1', [first.statusListId, LIST_SIZE - 1]);
    const last = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    expect(last).toMatchObject({ statusListId: first.statusListId, statusIndex: LIST_SIZE - 1 });
    const next = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    expect(next.statusListId).not.toBe(first.statusListId);
    expect(next.statusIndex).toBe(0);
    expect(await publishJobs(next.statusListId)).toHaveLength(1);
    const lists = await owner.query('SELECT next_index FROM status_lists WHERE tenant_id = $1 ORDER BY next_index', [tenant]);
    expect(lists.rows).toEqual([{ next_index: 1 }, { next_index: LIST_SIZE }]);
  });

  it('tenants never share a list', async () => {
    const [t1, t2] = [await newTenant(), await newTenant()];
    const a = await withTenant(appPool, t1, (tx) => status.allocate(tx, t1));
    const b = await withTenant(appPool, t2, (tx) => status.allocate(tx, t2));
    expect(a.statusListId).not.toBe(b.statusListId);
    expect(b.statusIndex).toBe(0);
  });
});

describe('setRevoked', () => {
  it('sets exactly the spec bit (MSB-first), is idempotent, and leaves every other bit alone', async () => {
    const tenant = await newTenant();
    const lists = await withTenant(appPool, tenant, async (tx) => {
      for (let i = 0; i < 10; i++) await status.allocate(tx, tenant);
      return tx.client.query<{ id: string }>('SELECT id FROM status_lists');
    });
    const listId = lists.rows[0]!.id;

    await withTenant(appPool, tenant, (tx) => status.setRevoked(tx, listId, 0));
    let bits = await bitsOf(listId);
    expect(bits[0]).toBe(0x80);
    expect(bits.subarray(1).every((b) => b === 0)).toBe(true);

    await withTenant(appPool, tenant, (tx) => status.setRevoked(tx, listId, 9));
    await withTenant(appPool, tenant, (tx) => status.setRevoked(tx, listId, 9)); // again: no change
    bits = await bitsOf(listId);
    expect([bits[0], bits[1]]).toEqual([0x80, 0x40]);
    expect(bits.subarray(2).every((b) => b === 0)).toBe(true);
    expect([0, 9].every((i) => isSet(bits, i))).toBe(true);
    expect(Array.from({ length: 10 }, (_, i) => i).filter((i) => isSet(bits, i))).toEqual([0, 9]);
  });

  it('refuses an index that was never allocated, a negative index, and another tenant\'s list', async () => {
    const [t1, t2] = [await newTenant(), await newTenant()];
    const a = await withTenant(appPool, t1, (tx) => status.allocate(tx, t1));
    await expect(withTenant(appPool, t1, (tx) => status.setRevoked(tx, a.statusListId, 1))).rejects.toThrow(/unallocated/);
    await expect(withTenant(appPool, t1, (tx) => status.setRevoked(tx, a.statusListId, -1))).rejects.toThrow(RangeError);
    await expect(withTenant(appPool, t2, (tx) => status.setRevoked(tx, a.statusListId, 0))).rejects.toThrow(/unknown status list/);
    expect((await bitsOf(a.statusListId)).every((b) => b === 0)).toBe(true);
  });
});

describe('schedulePublish', () => {
  it('a burst of publish requests for one list coalesces into at most a couple of jobs', async () => {
    const tenant = await newTenant();
    const a = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant)); // job 1 (first publish)
    for (let i = 0; i < 20; i++) await withTenant(appPool, tenant, (tx) => status.schedulePublish(tx, a.statusListId));
    const jobs = await publishJobs(a.statusListId);
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs.length).toBeLessThanOrEqual(3); // this slot + the next (+1 if the burst crossed a slot edge)
  });

  it('a request after a finished publish still leaves a job waiting (a revoke is never dropped)', async () => {
    const tenant = await newTenant();
    const a = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    await owner.query("UPDATE pgboss.job SET state = 'completed', completed_on = now() WHERE name = $1 AND singleton_key = $2", [
      QUEUES.publishStatusList,
      a.statusListId,
    ]);
    await withTenant(appPool, tenant, (tx) => status.schedulePublish(tx, a.statusListId));
    const jobs = await publishJobs(a.statusListId);
    expect(jobs.filter((j) => j.state === 'created')).toHaveLength(1);
  });

  it('carries { tenantId, statusListId } and is sent in the caller\'s transaction (rollback = no job)', async () => {
    const tenant = await newTenant();
    const a = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    const r = await owner.query<{ data: unknown }>('SELECT data FROM pgboss.job WHERE name = $1 AND singleton_key = $2', [QUEUES.publishStatusList, a.statusListId]);
    expect(r.rows[0]!.data).toEqual({ tenantId: tenant, statusListId: a.statusListId });

    const t2 = await newTenant();
    let rolledBackList = '';
    await expect(
      withTenant(appPool, t2, async (tx) => {
        rolledBackList = (await status.allocate(tx, t2)).statusListId;
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await publishJobs(rolledBackList)).toHaveLength(0);
  });
});

describe('publish worker (status.publish)', () => {
  it('signs a VC 2.0 BitstringStatusListCredential of the current bits and stores it in public_status_lists', async () => {
    const tenant = await newTenant();
    const a = await withTenant(appPool, tenant, async (tx) => {
      const x = await status.allocate(tx, tenant);
      await status.allocate(tx, tenant);
      await status.allocate(tx, tenant);
      await status.setRevoked(tx, x.statusListId, 2);
      return x;
    });
    signed.length = 0;
    await publish({ tenantId: tenant, statusListId: a.statusListId });

    expect(signed).toHaveLength(1);
    expect(signed[0]!.tenantId).toBe(tenant);
    const url = `${BASE}/status/${a.statusListId}`;
    const cred = signed[0]!.credential as Record<string, any>;
    expect(cred).toMatchObject({
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      id: url,
      type: ['VerifiableCredential', 'BitstringStatusListCredential'],
      issuer: issuerDid(BASE, tenant),
      credentialSubject: { id: `${url}#list`, type: 'BitstringStatusList', statusPurpose: 'revocation' },
    });
    expect(Number.isNaN(Date.parse(cred.validFrom))).toBe(false);
    const bits = decodeList(cred.credentialSubject.encodedList);
    expect(bits.length).toBe(16384);
    expect([0, 1, 2, 3].map((i) => isSet(bits, i))).toEqual([false, false, true, false]);

    const row = await owner.query<{ credential_jwt: string }>('SELECT credential_jwt FROM public_status_lists WHERE id = $1', [a.statusListId]);
    expect(payloadOf(row.rows[0]!.credential_jwt).credentialSubject.encodedList).toBe(cred.credentialSubject.encodedList);
  });

  it('is idempotent: running again (after a revoke) replaces the one public row with the latest bits', async () => {
    const tenant = await newTenant();
    const a = await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant));
    await publish({ tenantId: tenant, statusListId: a.statusListId });
    await publish({ tenantId: tenant, statusListId: a.statusListId });
    await withTenant(appPool, tenant, (tx) => status.setRevoked(tx, a.statusListId, 0));
    await publish({ tenantId: tenant, statusListId: a.statusListId });
    const rows = await owner.query<{ credential_jwt: string }>('SELECT credential_jwt FROM public_status_lists WHERE id = $1', [a.statusListId]);
    expect(rows.rowCount).toBe(1);
    expect(isSet(decodeList(payloadOf(rows.rows[0]!.credential_jwt).credentialSubject.encodedList), 0)).toBe(true);
  });

  it('drops bad job data and a list that is not the job tenant\'s, without signing anything', async () => {
    const [t1, t2] = [await newTenant(), await newTenant()];
    const a = await withTenant(appPool, t1, (tx) => status.allocate(tx, t1));
    signed.length = 0;
    await publish({ tenantId: 'nope', statusListId: a.statusListId });
    await publish(null);
    await publish({ tenantId: t2, statusListId: a.statusListId });
    expect(signed).toHaveLength(0);
    expect((await owner.query('SELECT 1 FROM public_status_lists WHERE id = $1', [a.statusListId])).rowCount).toBe(0);
  });
});

describe('GET /status/:id', () => {
  // application/vc+jwt is not a type supertest parses, so read the raw bytes.
  const get = (app: Parameters<typeof request>[0], path: string) => request(app).get(path).responseType('blob');
  let listId: string;
  let jwt: string;

  beforeAll(async () => {
    const tenant = await newTenant();
    listId = (await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant))).statusListId;
    await publish({ tenantId: tenant, statusListId: listId });
    jwt = (await owner.query<{ credential_jwt: string }>('SELECT credential_jwt FROM public_status_lists WHERE id = $1', [listId])).rows[0]!.credential_jwt;
  });

  it('answers the signed credential from the projection as application/vc+jwt, cacheable for 5 minutes', async () => {
    const app = createApp({ role: 'web', pool: appPool, modules: [statusModule], services, boss });
    const res = await get(app, `/status/${listId}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/vc+jwt');
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect((res.body as Buffer).toString('utf8')).toBe(jwt);
  });

  it('also answers in ROLE=verify with the read-only verify pool', async () => {
    const app = createApp({ role: 'verify', pool: verifyPool, modules: [statusModule], services });
    const res = await get(app, `/status/${listId}`);
    expect(res.status).toBe(200);
    expect((res.body as Buffer).toString('utf8')).toBe(jwt);
  });

  it('answers 404 NOT_FOUND for an unknown id, a malformed id, and a list not yet published', async () => {
    const app = createApp({ role: 'verify', pool: verifyPool, modules: [statusModule], services });
    const tenant = await newTenant();
    const unpublished = (await withTenant(appPool, tenant, (tx) => status.allocate(tx, tenant))).statusListId;
    for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid', "1' OR '1'='1", unpublished]) {
      const res = await request(app).get(`/status/${encodeURIComponent(id)}`);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'NOT_FOUND' });
    }
  });
});
