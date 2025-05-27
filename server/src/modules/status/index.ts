// Lane 3: Bitstring Status List v1.0 (DEC-005). Authoritative bits live in status_lists (tenant, RLS);
// the signed public copy lives in public_status_lists and is served at GET /status/:id.
import { Router } from 'express';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { HttpError, type AppModule, type ModuleContext, type StatusLists } from '../../contracts.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { log } from '../../log.js';
import { issuerDid } from '../credentials/did.js';
import { LIST_SIZE, encodeList } from './bitstring.js';

export { LIST_SIZE, decodeList, encodeList, isSet } from './bitstring.js';

const Env = z.object({ PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }) });
let baseUrl: string | undefined;

/** Read on first use, not at import: every role (verify too) builds the services, and the GET route never needs it. */
function publicBaseUrl(): string {
  if (baseUrl === undefined) {
    const parsed = Env.safeParse(process.env);
    if (!parsed.success) throw new Error('PUBLIC_BASE_URL is missing or not an http(s) URL. See .env.example.');
    baseUrl = parsed.data.PUBLIC_BASE_URL.replace(/\/+$/, '');
  }
  return baseUrl;
}

const listUrl = (id: string) => `${publicBaseUrl()}/status/${id}`;

/** Advisory-lock class for "allocating in this tenant's status lists" (the second key is the tenant hash). */
const ALLOCATE_LOCK = 0x5354_4c31;
/**
 * Publish requests for one list within this many seconds coalesce into one job. With singletonNextSlot a
 * request in a slot that already has a job (even a finished one) goes to the next slot, so a revoke is
 * never dropped: at worst it waits about two slots. A bare singletonKey does not dedupe on the queue's
 * 'standard' policy (pg-boss 12 only indexes it for short/singleton/stately/exclusive), so it is not enough.
 */
const PUBLISH_COALESCE_SECONDS = 10;

export function createStatusLists(boss?: PgBoss): StatusLists {
  async function schedulePublish(tx: Tx, statusListId: string): Promise<void> {
    if (!boss) throw new Error('status: schedulePublish needs the job queue (not available in ROLE=verify)');
    const r = await tx.client.query<{ tenant_id: string }>('SELECT tenant_id FROM status_lists WHERE id = $1', [statusListId]);
    const tenantId = r.rows[0]?.tenant_id;
    if (!tenantId) throw new Error('status: unknown status list');
    await boss.send(
      QUEUES.publishStatusList,
      { tenantId, statusListId },
      { db: tx.jobs, singletonKey: statusListId, singletonSeconds: PUBLISH_COALESCE_SECONDS, singletonNextSlot: true },
    );
  }

  return {
    async allocate(tx, tenantId) {
      const base = publicBaseUrl(); // fail before touching the database when it is not configured
      // FOR UPDATE can't lock a row that doesn't exist yet, so "no open list" would race into two new lists.
      await tx.client.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))', [ALLOCATE_LOCK, tenantId]);
      const open = await tx.client.query<{ id: string; next_index: number }>(
        'SELECT id, next_index FROM status_lists WHERE tenant_id = $1 AND next_index < size ORDER BY id LIMIT 1 FOR UPDATE',
        [tenantId],
      );
      let statusListId: string;
      let statusIndex: number;
      if (open.rows[0]) {
        statusListId = open.rows[0].id;
        // shortcut: indexes are sequential; the spec says SHOULD assign randomly (hides issue order). Upgrade with a per-list secret permutation when a customer needs it.
        statusIndex = open.rows[0].next_index;
      } else {
        const created = await tx.client.query<{ id: string }>(
          'INSERT INTO status_lists (tenant_id, size, bits) VALUES ($1, $2, $3) RETURNING id',
          [tenantId, LIST_SIZE, Buffer.alloc(LIST_SIZE / 8)],
        );
        statusListId = created.rows[0]!.id;
        statusIndex = 0;
        await schedulePublish(tx, statusListId); // the first publish: the URL must answer before anyone checks it
      }
      await tx.client.query('UPDATE status_lists SET next_index = $2::int + 1, updated_at = now() WHERE id = $1', [statusListId, statusIndex]);
      return { statusListId, statusIndex, statusListUrl: `${base}/status/${statusListId}` };
    },

    async setRevoked(tx, statusListId, statusIndex) {
      if (!Number.isInteger(statusIndex) || statusIndex < 0) throw new RangeError('status index out of range');
      // Postgres numbers bytea bits from the least significant bit of each byte; the spec puts index 0 at the
      // most significant bit of byte 0. So spec index i is Postgres bit (i / 8) * 8 + 7 - i % 8.
      const r = await tx.client.query(
        `UPDATE status_lists SET bits = set_bit(bits, ($2::int / 8) * 8 + 7 - ($2::int % 8), 1), updated_at = now()
         WHERE id = $1 AND $2::int < next_index`,
        [statusListId, statusIndex],
      );
      if (r.rowCount !== 1) throw new Error('status: unknown status list or unallocated index');
    },

    schedulePublish,
  };
}

/** The unsigned BitstringStatusListCredential (VC 2.0; spec §2.2, Example 3). */
function statusListCredential(tenantId: string, statusListId: string, bits: Buffer, now: Date): Record<string, unknown> {
  const url = listUrl(statusListId);
  return {
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    id: url,
    type: ['VerifiableCredential', 'BitstringStatusListCredential'],
    // The organisation's did:web, the same issuer its certificates name (Phase 3; S2 change request 7), so
    // verifiers that compare a list's issuer with the credential's accept it.
    issuer: issuerDid(publicBaseUrl(), tenantId),
    validFrom: now.toISOString(),
    credentialSubject: { id: `${url}#list`, type: 'BitstringStatusList', statusPurpose: 'revocation', encodedList: encodeList(bits) },
  };
}

const PublishJob = z.object({ tenantId: z.uuid(), statusListId: z.uuid() });

/**
 * Re-signs the public copy from the current bits. Idempotent (an upsert of the latest state). The row lock
 * is held until the upsert commits, so a run never overwrites a newer copy with an older one, and a run
 * waits for an in-flight revoke whose own publish request was coalesced into this job.
 */
async function publishStatusList(data: unknown, ctx: ModuleContext): Promise<void> {
  const job = PublishJob.safeParse(data);
  if (!job.success) {
    log('warn', 'status.publish: job data is not { tenantId, statusListId }; dropped');
    return;
  }
  const { tenantId, statusListId } = job.data;
  await withTenant(ctx.pool, tenantId, async (tx) => {
    const r = await tx.client.query<{ bits: Buffer }>('SELECT bits FROM status_lists WHERE id = $1 FOR UPDATE', [statusListId]);
    const bits = r.rows[0]?.bits;
    if (!bits) {
      log('warn', 'status.publish: status list not found for tenant; dropped', { statusListId });
      return;
    }
    const { jwt } = await ctx.services.signer.signCredential(tenantId, statusListCredential(tenantId, statusListId, bits, new Date()));
    await tx.client.query(
      `INSERT INTO public_status_lists (id, credential_jwt, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (id) DO UPDATE SET credential_jwt = EXCLUDED.credential_jwt, updated_at = now()`,
      [statusListId, jwt],
    );
    await ctx.services.staticPublish.scheduleStatusList(tx, tenantId, statusListId); // Phase 3 (S2): static copy
  });
}

const ListId = z.uuid();

function publicRouter(ctx: ModuleContext): Router {
  const router = Router();
  router.get('/status/:id', async (req, res) => {
    const id = ListId.safeParse(req.params.id);
    if (!id.success) throw new HttpError(404, 'NOT_FOUND');
    // Public projection (no RLS, readable by the verify role): no tenant to set.
    const r = await ctx.pool.query<{ credential_jwt: string }>('SELECT credential_jwt FROM public_status_lists WHERE id = $1', [id.data]);
    const jwt = r.rows[0]?.credential_jwt;
    if (!jwt) throw new HttpError(404, 'NOT_FOUND');
    res.set('Content-Type', 'application/vc+jwt');
    res.set('Cache-Control', 'public, max-age=300');
    res.send(Buffer.from(jwt, 'utf8')); // a Buffer, so Express doesn't append "; charset=utf-8"
  });
  return router;
}

export const statusModule: AppModule = {
  name: 'status',
  publicRouter,
  publicInVerifyRole: true,
  workers: [{ queue: QUEUES.publishStatusList, handle: publishStatusList }],
};
