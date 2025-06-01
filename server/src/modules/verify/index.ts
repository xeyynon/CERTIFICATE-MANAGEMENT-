// Lane 9: public verify (also in ROLE=verify, on the read-only verify pool) and the holder routes (web/all).
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import express, { type Router } from 'express';
import { z } from 'zod';
import { HttpError, type AppModule, type ModuleContext } from '../../contracts.js';
import * as schema from '../../db/schema.js';
import { publicCredentials } from '../../db/schema.js';
import { log, logError } from '../../log.js';
import { verifyDataIntegrity } from '../credentials/data-integrity.js';
import { loadPublicKeys } from '../credentials/did.js';
import { CredentialError } from '../credentials/index.js';
import { PUBLIC_ID } from '../../tokens.js';
import {
  buildVerifyAnswer,
  credentialMatchesRow,
  dataIntegrityMatchesRow,
  type CredentialCheck,
  type DataIntegrityStatus,
  type PublicVerifyAnswer,
} from './answer.js';
import { holderRouter } from './holder.js';
import { ipRateLimit, type BucketConfig } from './rate-limit.js';
import { checkTurnstile } from './turnstile.js';

export type VerifyOptions = {
  /** PUBLIC_BASE_URL without a trailing slash; null disables the holder PDF (503) and the holder's verify link. */
  publicBaseUrl: string | null;
  /** Unset = the typed lookup skips the bot check (development). */
  turnstileSecret: string | null;
  rateLimit: BucketConfig & { maxKeys: number };
  fetchFn?: typeof fetch;
  now?: () => number;
};

/** 20 requests at once, then one every 5 s per IP (12/min). Plenty for a person, slow for a scraper. */
export const DEFAULT_RATE_LIMIT = { capacity: 20, refillPerSec: 0.2, maxKeys: 10_000 };

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): VerifyOptions {
  const base = z.url({ protocol: /^https?$/ }).safeParse(env.PUBLIC_BASE_URL);
  return {
    publicBaseUrl: base.success ? base.data.replace(/\/+$/, '') : null,
    turnstileSecret: env.TURNSTILE_SECRET?.trim() || null,
    rateLimit: DEFAULT_RATE_LIMIT,
  };
}

const LookupBody = z.object({ publicId: z.string().max(200), turnstileToken: z.string().min(1).max(2048).optional() });

export function createVerifyRouter(ctx: ModuleContext, opts: VerifyOptions): Router {
  const r = express.Router();
  const db = drizzle({ client: ctx.pool, schema });
  const limit = ipRateLimit(opts.rateLimit, opts.now);

  // Every answer of this module, errors and 429s included: never indexed, never cached (a revoke shows at once).
  const privateHeaders: express.RequestHandler = (_req, res, next) => {
    res.set('X-Robots-Tag', 'noindex');
    res.set('Cache-Control', 'no-store');
    next();
  };
  // Scoped to our paths: this router is mounted at `/`, so an unscoped use() would limit the whole app.
  r.use(['/api/public/verify', '/api/public/holder'], privateHeaders, limit);

  async function answerFor(publicId: string): Promise<PublicVerifyAnswer> {
    // Malformed ids never reach the database.
    if (!PUBLIC_ID.test(publicId)) throw new HttpError(404, 'NOT_FOUND');
    let row;
    try {
      [row] = await db
        .select({
          publicId: publicCredentials.publicId,
          status: publicCredentials.status,
          credentialJwt: publicCredentials.credentialJwt,
          certificateId: publicCredentials.certificateId,
          issuerName: publicCredentials.issuerName,
          issuerKind: publicCredentials.issuerKind,
          issuerWebsite: publicCredentials.issuerWebsite,
          eventName: publicCredentials.eventName,
          role: publicCredentials.role,
          holderName: publicCredentials.holderName,
          issuedOn: publicCredentials.issuedOn,
          replacedByPublicId: publicCredentials.replacedByPublicId,
          tenantId: publicCredentials.tenantId,
          // shortcut: raw column until the lead adds credential_di to db/schema.ts (change request in s1-standards.md).
          credentialDi: sql<Record<string, unknown> | null>`credential_di`,
        })
        .from(publicCredentials)
        .where(eq(publicCredentials.publicId, publicId))
        .limit(1);
    } catch (err) {
      // An outage says nothing about the certificate: never answer INVALID or NOT_FOUND for it.
      logError('verify: cannot read public credentials', err);
      throw new HttpError(503, 'UNAVAILABLE');
    }
    if (!row) throw new HttpError(404, 'NOT_FOUND');

    let check: CredentialCheck;
    try {
      const { payload } = await ctx.services.signer.verifyCredential(row.credentialJwt);
      check = credentialMatchesRow(payload, row);
    } catch (err) {
      // Only a fault in the credential itself makes it INVALID; a key lookup that can't reach the database is 503.
      if (!(err instanceof CredentialError)) {
        logError('verify: cannot check the signature', err, { certificateId: row.certificateId });
        throw new HttpError(503, 'UNAVAILABLE');
      }
      check = { ok: false, reason: `signature: ${err.code}` };
    }
    const { answer, problem } = buildVerifyAnswer(row, check);
    // The certificate id is internal (never in the answer) and names the row without personal data.
    if (problem) log('warn', 'stored credential does not verify', { certificateId: row.certificateId, problem });
    return { ...answer, dataIntegrity: await dataIntegrityOf(row) };
  }

  /** The status still comes from the row and the JWS; this only reports the second proof. */
  async function dataIntegrityOf(row: Parameters<typeof dataIntegrityMatchesRow>[1] & { credentialDi: unknown; certificateId: string | null }): Promise<DataIntegrityStatus> {
    if (row.credentialDi === null || row.credentialDi === undefined) return 'ABSENT';
    let keys;
    try {
      keys = await loadPublicKeys(ctx.pool);
    } catch (err) {
      logError('verify: cannot read public keys', err, { certificateId: row.certificateId });
      throw new HttpError(503, 'UNAVAILABLE');
    }
    const check: CredentialCheck = (await verifyDataIntegrity(row.credentialDi, keys))
      ? dataIntegrityMatchesRow(row.credentialDi as Record<string, unknown>, row)
      : { ok: false, reason: 'proof does not verify' };
    if (check.ok) return 'VALID';
    log('warn', 'stored Data Integrity credential does not verify', { certificateId: row.certificateId, problem: check.reason });
    return 'INVALID';
  }

  r.get('/api/public/verify/:publicId', async (req, res) => {
    res.json(await answerFor(req.params.publicId));
  });

  r.post('/api/public/verify/lookup', express.json({ limit: '4kb' }), async (req, res) => {
    const body = LookupBody.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'BAD_REQUEST');
    if (opts.turnstileSecret) {
      if (!body.data.turnstileToken) throw new HttpError(403, 'TURNSTILE_REQUIRED');
      const result = await checkTurnstile(opts.turnstileSecret, body.data.turnstileToken, req.ip, opts.fetchFn);
      if (result === 'failed') throw new HttpError(403, 'TURNSTILE_FAILED');
      if (result === 'unavailable') throw new HttpError(503, 'TURNSTILE_UNAVAILABLE');
    }
    res.json(await answerFor(body.data.publicId.trim()));
  });

  if (ctx.role !== 'verify') r.use(holderRouter(ctx, opts.publicBaseUrl));
  return r;
}

export const verifyModule: AppModule = {
  name: 'verify',
  publicInVerifyRole: true,
  publicRouter: (ctx) => {
    const opts = optionsFromEnv();
    // Said once at start, never per request.
    if (!opts.turnstileSecret) log('info', 'verify: TURNSTILE_SECRET unset, typed lookup runs without a bot check');
    if (!opts.publicBaseUrl && ctx.role !== 'verify') log('warn', 'verify: PUBLIC_BASE_URL unset or invalid, holder PDF answers 503');
    return createVerifyRouter(ctx, opts);
  },
};
