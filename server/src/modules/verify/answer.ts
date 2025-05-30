// Pure rules for the public verify answer (ported from DIVA's fail-closed verify-result; v2 fields, DEC-014).
import { parseOrgDid } from '../credentials/did.js';
import { achievementName } from '../credentials/index.js';

export type PublicStatus = 'VALID' | 'REVOKED' | 'REPLACED';
export type VerifyStatus = PublicStatus | 'INVALID';

/** The public_credentials columns the answer needs. */
export type PublicRow = {
  publicId: string;
  status: PublicStatus;
  issuerName: string | null;
  issuerKind: string | null;
  issuerWebsite: string | null;
  eventName: string | null;
  role: string | null;
  holderName: string | null;
  issuedOn: string | null; // YYYY-MM-DD
  replacedByPublicId: string | null;
};

/** CONTRACT-v2: exactly these fields; never e-mail, phone, tenant id or certificate id. Facts are null when untrusted. */
export type VerifyAnswer = {
  status: VerifyStatus;
  issuer: { name: string | null; kind: string | null; website: string | null } | null;
  eventName: string | null;
  role: string | null;
  holderName: string | null;
  issuedOn: string | null;
  replacedByPublicId?: string;
};

export type CredentialCheck = { ok: true } | { ok: false; reason: string };

/** Phase 3 (S1): the Data Integrity copy. ABSENT = the certificate has none yet. */
export type DataIntegrityStatus = 'VALID' | 'INVALID' | 'ABSENT';
/** The public verify answer (GET /api/public/verify/:publicId and the typed lookup). */
export type PublicVerifyAnswer = VerifyAnswer & { dataIntegrity: DataIntegrityStatus };

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * After the signature verifies: the signed credential must be the one for this row, and every fact the
 * page shows (except the organisation kind, which is not signed) must be the signed one. So a genuine
 * credential of another certificate pasted onto the row fails, and so does an edited row. Compared
 * exactly, never normalised: issuance writes the row from the same values it signs.
 */
export function credentialMatchesRow(payload: Record<string, unknown>, row: Omit<PublicRow, 'status' | 'issuerKind' | 'replacedByPublicId'>): CredentialCheck {
  const id = payload.id;
  if (typeof id !== 'string' || !id.endsWith(`/v/${row.publicId}`)) return { ok: false, reason: 'credential id does not match' };
  const raw = payload.credentialSubject;
  const subject = obj(Array.isArray(raw) ? raw[0] : raw);
  if (!subject || row.holderName === null || subject.name !== row.holderName) return { ok: false, reason: 'credential subject does not match' };
  const achievement = obj(subject.achievement);
  if (!achievement || row.role === null || row.eventName === null || achievement.name !== achievementName(row.role, row.eventName))
    return { ok: false, reason: 'credential achievement does not match' };
  const issuer = obj(payload.issuer);
  if (!issuer || row.issuerName === null || issuer.name !== row.issuerName || (issuer.url ?? null) !== row.issuerWebsite)
    return { ok: false, reason: 'credential issuer does not match' };
  if (row.issuedOn === null || typeof payload.validFrom !== 'string' || !payload.validFrom.startsWith(`${row.issuedOn}T`))
    return { ok: false, reason: 'credential date does not match' };
  return { ok: true };
}

/**
 * Rules:
 *  - REVOKED / REPLACED are reported as such whatever the signature says (never shown as valid);
 *  - VALID only when the stored credential verifies and matches this row; otherwise INVALID;
 *  - facts only when the credential checks out (a record that can't be trusted shows none);
 *  - `problem` is set when the credential failed, so the caller logs it.
 * The no-row case (404) and outages (503) are the caller's.
 */
export function buildVerifyAnswer(row: PublicRow, check: CredentialCheck): { answer: VerifyAnswer; problem?: string } {
  const facts = check.ok
    ? {
        issuer: { name: row.issuerName, kind: row.issuerKind, website: row.issuerWebsite },
        eventName: row.eventName,
        role: row.role,
        holderName: row.holderName,
        issuedOn: row.issuedOn,
      }
    : { issuer: null, eventName: null, role: null, holderName: null, issuedOn: null };
  const status: VerifyStatus = row.status === 'VALID' && !check.ok ? 'INVALID' : row.status;
  const answer: VerifyAnswer = {
    status,
    ...facts,
    ...(row.status === 'REPLACED' && row.replacedByPublicId ? { replacedByPublicId: row.replacedByPublicId } : {}),
  };
  return check.ok ? { answer } : { answer, problem: check.reason };
}

/**
 * After the Data Integrity proof verifies: the document must be this row's, like the JWS (same facts),
 * and its issuer must be this row's organisation DID. Every organisation's DID lists the same platform
 * keys, so a proof alone does not say which organisation issued.
 */
export function dataIntegrityMatchesRow(
  doc: Record<string, unknown>,
  row: Parameters<typeof credentialMatchesRow>[1] & { tenantId: string | null },
): CredentialCheck {
  const did = parseOrgDid(obj(doc.issuer)?.id);
  if (!did || did.kid !== null || row.tenantId === null || did.tenantId !== row.tenantId) return { ok: false, reason: 'credential issuer is not this organisation' };
  return credentialMatchesRow(doc, row);
}
