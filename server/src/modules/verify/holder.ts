// Holder routes (web/all only): the e-mail link's token is the only key. Every failure to prove the
// token (unknown id, malformed id, missing, wrong or expired token) gives the same 404, so the route
// is not an oracle for which ids exist.
import { eq } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import express, { type Request, type Router } from 'express';
import { HttpError, type ModuleContext } from '../../contracts.js';
import type { Pool } from '../../db/pool.js';
import * as schema from '../../db/schema.js';
import { batches, certificates, events, publicCredentials, recipients } from '../../db/schema.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { PUBLIC_ID, holderTokenMatches } from '../../tokens.js';
import { formatEventDates, formatIssuedOn } from '../credentials/dates.js';

type HolderCert = typeof certificates.$inferSelect;
type PublicRowFull = typeof publicCredentials.$inferSelect;

const notFound = () => new HttpError(404, 'NOT_FOUND');

/** Runs `fn` in the certificate's tenant transaction, only after the holder token checks out. */
async function withHolder<T>(
  pool: Pool,
  db: NodePgDatabase<typeof schema>,
  req: Request,
  fn: (tx: Tx, cert: HolderCert, pub: PublicRowFull) => Promise<T>): Promise<T> {
  const publicId = String(req.params.publicId);
  const token = req.get('x-holder-token');
  if (!PUBLIC_ID.test(publicId) || !token) throw notFound();
  const [pub] = await db.select().from(publicCredentials).where(eq(publicCredentials.publicId, publicId)).limit(1);
  if (!pub?.tenantId || !pub.certificateId) throw notFound();
  const certificateId = pub.certificateId;
  return withTenant(pool, pub.tenantId, async (tx) => {
    const [cert] = await tx.db.select().from(certificates).where(eq(certificates.id, certificateId)).limit(1);
    if (!cert || !holderTokenMatches(token, cert.holderTokenHash, cert.holderTokenExpiresAt)) throw notFound();
    return fn(tx, cert, pub);
  });
}

export type HolderDetails = {
  publicId: string;
  status: 'VALID' | 'REVOKED' | 'REPLACED';
  issuer: { name: string | null; kind: string | null; website: string | null };
  eventName: string | null;
  role: string | null;
  holderName: string | null;
  issuedOn: string | null;
  replacedByPublicId: string | null;
  /** null when PUBLIC_BASE_URL is not configured. */
  verifyUrl: string | null;
  linkExpiresAt: string | null;
  /** Phase 3 (S1): credential.json (the Data Integrity copy) can be downloaded. */
  hasCredentialJson: boolean;
};

/** The certificate's Data Integrity copy (raw column: db/schema.ts does not list it yet), or null. */
async function credentialDiOf(tx: Tx, certificateId: string): Promise<Record<string, unknown> | null> {
  const r = await tx.client.query<{ credential_di: Record<string, unknown> | null }>('SELECT credential_di FROM certificates WHERE id = $1', [certificateId]);
  return r.rows[0]?.credential_di ?? null;
}

/** `base` is PUBLIC_BASE_URL without a trailing slash, or null when it is not configured. */
export function holderRouter(ctx: ModuleContext, base: string | null): Router {
  const r = express.Router();
  const { pool, services } = ctx;
  const db = drizzle({ client: pool, schema });
  const verifyUrlOf = (publicId: string) => (base ? `${base}/v/${publicId}` : null);

  r.get('/api/public/holder/:publicId', async (req, res) => {
    const details = await withHolder(pool, db, req, async (tx, cert, pub): Promise<HolderDetails> => ({
      publicId: cert.publicId,
      status: cert.status,
      issuer: { name: pub.issuerName, kind: pub.issuerKind, website: pub.issuerWebsite },
      eventName: pub.eventName,
      role: pub.role,
      holderName: pub.holderName,
      issuedOn: pub.issuedOn,
      replacedByPublicId: pub.replacedByPublicId,
      verifyUrl: verifyUrlOf(cert.publicId),
      linkExpiresAt: cert.holderTokenExpiresAt?.toISOString() ?? null,
      hasCredentialJson: (await credentialDiOf(tx, cert.id)) !== null,
    }));
    res.json(details);
  });

  r.get('/api/public/holder/:publicId/certificate.pdf', async (req, res) => {
    // Gather inside the transaction; render after it, so a slow render does not hold a database connection.
    const input = await withHolder(pool, db, req, async (tx, cert, pub) => {
      if (cert.status !== 'VALID') throw new HttpError(409, cert.status === 'REVOKED' ? 'CERTIFICATE_REVOKED' : 'CERTIFICATE_REPLACED');
      if (!base) throw new HttpError(503, 'NOT_CONFIGURED');
      const [row] = await tx.db
        .select({
          templateVersionId: batches.templateVersionId,
          fullName: recipients.fullName,
          fields: recipients.fields,
          startsOn: events.startsOn,
          endsOn: events.endsOn,
        })
        .from(certificates)
        .innerJoin(batches, eq(batches.id, certificates.batchId))
        .innerJoin(recipients, eq(recipients.id, certificates.recipientId))
        .innerJoin(events, eq(events.id, certificates.eventId))
        .where(eq(certificates.id, cert.id))
        .limit(1);
      if (!row) throw notFound();
      const version = await services.templates.getVersion(tx, row.templateVersionId);
      return { row, version, cert, pub };
    });
    const { row, version, cert, pub } = input;
    // Role, event name and issuer are what was signed (the certificate and its public row), so a later
    // rename can't contradict the credential. Dates exist only on the event (not snapshotted).
    const values: Record<string, string> = {
      'recipient.full_name': row.fullName,
      role: cert.role,
      'certificate.public_id': cert.publicId,
    };
    // A missing value is left out (the renderer then draws nothing), never filled with a placeholder.
    if (pub.eventName) values['event.name'] = pub.eventName;
    const dates = formatEventDates(row.startsOn, row.endsOn);
    if (dates) values['event.dates'] = dates;
    if (pub.issuerName) values['issuer.name'] = pub.issuerName;
    const issuedOn = pub.issuedOn ? formatIssuedOn(pub.issuedOn) : null;
    if (issuedOn) values.issued_on = issuedOn;
    for (const [k, v] of Object.entries(row.fields ?? {})) if (typeof v === 'string') values[`fields.${k}`] = v;

    const pdf = await services.renderer.renderPdf({
      pageWidthPt: version.pageWidthPt,
      pageHeightPt: version.pageHeightPt,
      backgroundJpeg: await services.templates.readBackground(version.backgroundKey),
      layout: version.layout,
      values,
      verifyUrl: verifyUrlOf(cert.publicId)!,
      verifyDomain: new URL(base!).host,
    });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="certificate-${cert.publicId}.pdf"`);
    res.send(pdf);
  });

  r.get('/api/public/holder/:publicId/credential.jwt', async (req, res) => {
    const cert = await withHolder(pool, db, req, async (_tx, c) => c);
    res.set('Content-Type', 'application/vc+jwt');
    res.set('Content-Disposition', `attachment; filename="credential-${cert.publicId}.jwt"`);
    res.send(cert.credentialJwt);
  });

  // The same credential with an embedded Data Integrity proof (eddsa-rdfc-2022), for wallets.
  r.get('/api/public/holder/:publicId/credential.json', async (req, res) => {
    const { publicId, doc } = await withHolder(pool, db, req, async (tx, c) => ({ publicId: c.publicId, doc: await credentialDiOf(tx, c.id) }));
    // The token checked out, so saying "not yet" reveals nothing; standards.resign adds it to older certificates.
    if (!doc) throw new HttpError(404, 'CREDENTIAL_JSON_NOT_READY');
    res.set('Content-Type', 'application/vc');
    res.set('Content-Disposition', `attachment; filename="credential-${publicId}.json"`);
    res.send(JSON.stringify(doc));
  });

  return r;
}
