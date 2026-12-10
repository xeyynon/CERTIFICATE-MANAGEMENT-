// Issue-batch worker (W1, was lane 7): issues every recipient of a batch that has no certificate yet, in chunks.
// P3 (Phase 2): only eligible or overridden recipients are issued, and each certificate emits
// `certificate.issued` to the webhooks service in the same transaction as its insert.
// Safe to run any number of times (pg-boss delivers at least once): recipients.id is UNIQUE on
// certificates, finished recipients are skipped, and the batch row lock makes a duplicate delivery wait.
import { z } from 'zod';
import type { CredentialInput, ModuleContext } from '../../contracts.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { errorFields, log, logError } from '../../log.js';
import { newPublicId } from '../../tokens.js';
import { dataIntegrityFor, storeDataIntegrity } from '../credentials/data-integrity.js';

const CHUNK = 100;
const ACTOR = 'system:issuance';
/** Failed attempts after which the batch is marked FAILED. The job is sent with more pg-boss retries than this (index.ts). */
export const MAX_ATTEMPTS = 3;

const IssueJob = z.object({ tenantId: z.uuid(), batchId: z.uuid() });

/**
 * The certificate date is the calendar date in India, where the issuers and holders are: in UTC a
 * certificate issued between 00:00 and 05:30 IST would carry yesterday's date.
 * shortcut: fixed Asia/Kolkata for every tenant; add a tenant time zone when a non-India issuer signs up.
 */
export function issuedOnFor(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Append-only audit row. `detail` holds ids and counts only, never names, e-mails or free text. */
export async function audit(tx: Tx, tenantId: string, actor: string, action: string, subjectType: string, subjectId: string, detail: Record<string, unknown> = {}): Promise<void> {
  await tx.client.query(
    'INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
    [tenantId, actor, action, subjectType, subjectId, JSON.stringify(detail)],
  );
}

// shortcut: withheld recipients are recorded only as audit rows ('certificate.withheld', subject = recipient id),
// found by scanning the tenant's audit log; add a withheld table or an index when audit_log grows past ~10^6 rows per tenant.
const WITHHELD = `SELECT 1 FROM audit_log a WHERE a.action = 'certificate.withheld' AND a.subject_type = 'recipient' AND a.subject_id = r.id::text`;
/** Held back by the run's eligibility rules and not overridden: never issued (P3, migrations/0013_rules.sql). */
const INELIGIBLE = 'NOT r.eligible AND r.override_reason IS NULL';

export type BatchCounts = { total: number; issued: number; withheld: number; ineligible: number };
export async function batchCounts(tx: Tx, batchId: string): Promise<BatchCounts> {
  const r = await tx.client.query<BatchCounts>(
    `SELECT (SELECT count(*) FROM recipients r WHERE r.batch_id = $1)::int AS total,
            (SELECT count(*) FROM certificates c WHERE c.batch_id = $1)::int AS issued,
            (SELECT count(*) FROM recipients r WHERE r.batch_id = $1 AND EXISTS (${WITHHELD}))::int AS withheld,
            (SELECT count(*) FROM recipients r WHERE r.batch_id = $1 AND ${INELIGIBLE})::int AS ineligible`,
    [batchId],
  );
  return r.rows[0]!;
}

type BatchInfo = {
  event_id: string;
  role: string;
  issuer: CredentialInput['issuer'];
  event: CredentialInput['event'];
};
type Recipient = { id: string; full_name: string; email: string | null; identity_key: string };

export async function handleIssueBatch(data: unknown, ctx: ModuleContext): Promise<void> {
  const job = IssueJob.safeParse(data);
  if (!job.success) {
    log('warn', 'issue-batch job ignored: bad data');
    return;
  }
  const { tenantId, batchId } = job.data;
  try {
    const issuedOn = issuedOnFor(new Date());
    let more = true;
    while (more) more = await withTenant(ctx.pool, tenantId, (tx) => issueChunk(ctx, tx, tenantId, batchId, issuedOn));
  } catch (err) {
    logError('issue-batch attempt failed', err, { batchId });
    if (!(await recordFailedAttempt(ctx, tenantId, batchId, err))) throw err; // pg-boss retries; finished recipients are skipped
  }
}

/** One transaction: up to CHUNK recipients, or the final ISSUED flip. Returns true while there is more to do. */
async function issueChunk(ctx: ModuleContext, tx: Tx, tenantId: string, batchId: string, issuedOn: string): Promise<boolean> {
  // The row lock serialises chunks of one batch: a second delivery of the job waits, then sees what the first committed.
  // Dates as text: node-postgres would turn a date into a local-midnight Date, a day off outside UTC.
  const b = await tx.client.query<{
    status: string; event_id: string; role: string;
    issuer_name: string; issuer_kind: CredentialInput['issuer']['kind']; issuer_website: string | null;
    event_name: string; event_kind: CredentialInput['event']['kind']; starts_on: string | null; ends_on: string | null;
  }>(
    `SELECT b.status, b.event_id, b.role, t.name AS issuer_name, t.kind AS issuer_kind, t.website AS issuer_website,
            e.name AS event_name, e.kind AS event_kind, e.starts_on::text AS starts_on, e.ends_on::text AS ends_on
       FROM batches b JOIN events e ON e.id = b.event_id JOIN tenants t ON t.id = b.tenant_id
      WHERE b.id = $1 FOR UPDATE OF b`,
    [batchId],
  );
  const row = b.rows[0];
  if (!row || row.status !== 'ISSUING') return false;
  const batch: BatchInfo = {
    event_id: row.event_id,
    role: row.role,
    issuer: { name: row.issuer_name, kind: row.issuer_kind, website: row.issuer_website },
    event: { name: row.event_name, kind: row.event_kind, startsOn: row.starts_on, endsOn: row.ends_on },
  };

  const pending = await tx.client.query<Recipient>(
    `SELECT r.id, r.full_name, r.email, r.identity_key FROM recipients r
      WHERE r.batch_id = $1
        AND NOT EXISTS (SELECT 1 FROM certificates c WHERE c.recipient_id = r.id)
        AND NOT EXISTS (${WITHHELD})
        AND NOT (${INELIGIBLE})
      ORDER BY r.row_number LIMIT $2`,
    [batchId, CHUNK],
  );
  if (pending.rows.length === 0) {
    await tx.client.query("UPDATE batches SET status = 'ISSUED', issued_at = now() WHERE id = $1", [batchId]);
    const { issued, withheld, ineligible } = await batchCounts(tx, batchId);
    await audit(tx, tenantId, ACTOR, 'batch.issued', 'batch', batchId, { issued, withheld, ineligible });
    return false;
  }
  for (const r of pending.rows) await issueOne(ctx, tx, tenantId, batchId, batch, r, issuedOn);
  return true;
}

/** The VALID certificate this person already holds for this event in this role (one allowed: certificates_one_valid). */
async function validCertificateFor(tx: Tx, batch: BatchInfo, identityKey: string): Promise<string | undefined> {
  const r = await tx.client.query<{ id: string }>(
    "SELECT id FROM certificates WHERE event_id = $1 AND role = $2 AND identity_key = $3 AND status = 'VALID'",
    [batch.event_id, batch.role, identityKey],
  );
  return r.rows[0]?.id;
}

async function issueOne(ctx: ModuleContext, tx: Tx, tenantId: string, batchId: string, batch: BatchInfo, r: Recipient, issuedOn: string): Promise<void> {
  const withhold = (existingCertificateId: string) =>
    audit(tx, tenantId, ACTOR, 'certificate.withheld', 'recipient', r.id, { batchId, existingCertificateId });

  const existing = await validCertificateFor(tx, batch, r.identity_key);
  if (existing) return withhold(existing);

  // Allocation, signing and both inserts share this transaction: a crash or throw anywhere before COMMIT
  // rolls the status index back with everything else. Only the conflict path below commits an unused index.
  const publicId = newPublicId();
  const slot = await ctx.services.status.allocate(tx, tenantId);
  // holderName is the recipient's full name exactly as stored; public_credentials.holder_name gets the same string.
  const signed = await ctx.services.signer.issueCredential({
    tenantId,
    issuer: batch.issuer,
    publicId,
    holderName: r.full_name,
    event: batch.event,
    role: batch.role,
    issuedOn,
    statusListUrl: slot.statusListUrl,
    statusIndex: slot.statusIndex,
  });
  // Phase 3 (S1): the same credential with an embedded Data Integrity proof; null if it can't be made now.
  const credentialDi = await dataIntegrityFor(ctx.services.signer, tenantId, signed.credential);
  const ins = await tx.client.query<{ id: string }>(
    `INSERT INTO certificates (tenant_id, batch_id, recipient_id, event_id, role, identity_key, public_id, status_list_id, status_index, credential_jwt, kid)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING RETURNING id`,
    [tenantId, batchId, r.id, batch.event_id, batch.role, r.identity_key, publicId, slot.statusListId, slot.statusIndex, signed.jwt, signed.kid],
  );
  const certificateId = ins.rows[0]?.id;
  if (!certificateId) {
    // Lost a race. The allocated status index stays unused (bit 0, nothing points at it, never handed out
    // again): wasted, harmless. Same recipient already issued (the batch lock should prevent it): nothing to do.
    const mine = await tx.client.query('SELECT 1 FROM certificates WHERE recipient_id = $1', [r.id]);
    if (mine.rowCount) return;
    // Another batch of this event and role issued the same person between the check and the insert: withheld.
    const winner = await validCertificateFor(tx, batch, r.identity_key);
    if (winner) return withhold(winner);
    const err = new Error('certificate insert conflict');
    err.name = 'CertificateInsertConflict'; // e.g. a public id collision; the retry draws a new id
    throw err;
  }
  await tx.client.query(
    `INSERT INTO public_credentials (public_id, status, credential_jwt, tenant_id, certificate_id, issuer_name, issuer_kind, issuer_website, event_name, role, holder_name, issued_on)
     VALUES ($1, 'VALID', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [publicId, signed.jwt, tenantId, certificateId, batch.issuer.name, batch.issuer.kind, batch.issuer.website, batch.event.name, batch.role, r.full_name, issuedOn],
  );
  // Only when there is one, so a database without migration 0014 still issues with a fake signer (lane tests).
  if (credentialDi) await storeDataIntegrity(tx, certificateId, credentialDi);
  // Same transaction as the insert: a rollback takes the webhook delivery with it, and a commit never lacks one.
  await ctx.services.webhooks.emit(tx, tenantId, { type: 'certificate.issued', certificateId, publicId, occurredAt: new Date().toISOString() });
  await ctx.services.staticPublish.scheduleCertificate(tx, tenantId, publicId); // Phase 3 (S2): static verify copy
  if (r.email) await ctx.services.delivery.enqueueCertificateEmail(tx, tenantId, certificateId);
}

/** Records a failed attempt; after MAX_ATTEMPTS marks the batch FAILED. Returns true when no retry is wanted. */
async function recordFailedAttempt(ctx: ModuleContext, tenantId: string, batchId: string, err: unknown): Promise<boolean> {
  return withTenant(ctx.pool, tenantId, async (tx) => {
    const b = await tx.client.query<{ status: string }>('SELECT status FROM batches WHERE id = $1 FOR UPDATE', [batchId]);
    if (b.rows[0]?.status !== 'ISSUING') return true;
    const reason = errorFields(err);
    await audit(tx, tenantId, ACTOR, 'batch.issue_attempt_failed', 'batch', batchId, reason);
    // Only attempts since the current issue request count: a FAILED batch issued again starts afresh.
    const n = await tx.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log a
        WHERE a.action = 'batch.issue_attempt_failed' AND a.subject_type = 'batch' AND a.subject_id = $1
          AND a.at >= COALESCE((SELECT issue_requested_at FROM batches WHERE id = $1::uuid), '-infinity')`,
      [batchId],
    );
    const attempts = n.rows[0]!.n;
    if (attempts < MAX_ATTEMPTS) return false;
    await tx.client.query("UPDATE batches SET status = 'FAILED' WHERE id = $1", [batchId]);
    const { total, issued, withheld, ineligible } = await batchCounts(tx, batchId);
    await audit(tx, tenantId, ACTOR, 'batch.failed', 'batch', batchId, {
      reason: reason.code ?? reason.error,
      attempts,
      issued,
      withheld,
      ineligible,
      notIssued: total - issued - withheld - ineligible,
    });
    log('warn', 'batch marked FAILED', { batchId, attempts });
    return true;
  });
}
