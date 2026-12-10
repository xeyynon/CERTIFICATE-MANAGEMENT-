// standards.resign (Phase 3, S1): adds the Data Integrity copy to certificates that have none (issued before
// Phase 3, or whose proof failed at issue time). One job = one chunk of one organisation, in id order; it
// queues the next chunk in its own transaction. Idempotent: only rows with credential_di IS NULL are touched,
// and their credential_jwt is never written. The copy is built from the stored JWS payload after it verifies,
// so the signed facts are the ones already signed, never today's organisation or event rows.
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import type { ModuleContext } from '../../contracts.js';
import { withTenant } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { log } from '../../log.js';
import { canSignDataIntegrity, storeDataIntegrity } from './data-integrity.js';
import { CredentialError } from './errors.js';

export const RESIGN_CHUNK = 100;
const ResignJob = z.object({ tenantId: z.uuid(), cursor: z.uuid().optional() });

export async function handleResign(data: unknown, ctx: ModuleContext): Promise<void> {
  const job = ResignJob.safeParse(data);
  if (!job.success) {
    log('warn', 'standards.resign job ignored: bad data');
    return;
  }
  const { tenantId, cursor } = job.data;
  const { signer } = ctx.services;
  if (!canSignDataIntegrity(signer)) throw new Error('standards.resign: this signer cannot add Data Integrity proofs');
  const boss = ctx.boss;
  if (!boss) throw new Error('standards.resign: needs the job queue');

  await withTenant(ctx.pool, tenantId, async (tx) => {
    // FOR UPDATE: a second delivery of the same job waits, then re-reads and skips what this one signed.
    const { rows } = await tx.client.query<{ id: string; public_id: string; credential_jwt: string }>(
      `SELECT id, public_id, credential_jwt FROM certificates
        WHERE credential_di IS NULL AND ($1::uuid IS NULL OR id > $1::uuid)
        ORDER BY id LIMIT $2 FOR UPDATE`,
      [cursor ?? null, RESIGN_CHUNK],
    );
    let signed = 0;
    let skipped = 0;
    for (const r of rows) {
      try {
        const { payload } = await signer.verifyCredential(r.credential_jwt);
        if (typeof payload.id !== 'string' || !payload.id.endsWith(`/v/${r.public_id}`)) throw new CredentialError('NOT_THIS_CERTIFICATE');
        await storeDataIntegrity(tx, r.id, await signer.addDataIntegrity(tenantId, payload));
        await ctx.services.staticPublish.scheduleCertificate(tx, tenantId, r.public_id); // S2's static copy gains credential_di
        signed++;
      } catch (err) {
        if (!(err instanceof CredentialError)) throw err; // an outage: pg-boss retries the whole chunk
        // A stored JWS that does not verify (or has an unknown shape) is never re-signed: that would vouch for it.
        skipped++;
        log('warn', 'standards.resign: certificate left without Data Integrity', { certificateId: r.id, code: err.code });
      }
    }
    const more = rows.length === RESIGN_CHUNK;
    if (more) await boss.send(QUEUES.resignCredentials, { tenantId, cursor: rows.at(-1)!.id }, { db: tx.jobs });
    log('info', 'standards.resign chunk done', { tenantId, signed, skipped, more });
  });
}

/** Queues the first chunk for each organisation (the keys CLI `resign` command). */
export async function enqueueResign(boss: Pick<PgBoss, 'send'>, tenantIds: string[]): Promise<number> {
  for (const tenantId of tenantIds) await boss.send(QUEUES.resignCredentials, { tenantId });
  return tenantIds.length;
}
