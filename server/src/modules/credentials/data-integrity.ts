// The second proof format (Phase 3, S1; DEC-017): the credential with an embedded Data Integrity proof,
// cryptosuite eddsa-rdfc-2022, signed with the same Ed25519 key as the vc+jwt. Signing and verifying use
// only the static document loader: no network, ever.
import { KeyObject, sign as edSign } from 'node:crypto';
import { DataIntegrityProof } from '@digitalbazaar/data-integrity';
import { cryptosuite } from '@digitalbazaar/eddsa-rdfc-2022-cryptosuite';
import * as vc from '@digitalbazaar/vc';
import type { CryptoKey } from 'jose';
import type { Signer } from '../../contracts.js';
import type { Tx } from '../../db/tenant.js';
import { logError } from '../../log.js';
import { staticDocumentLoader } from './contexts.js';
import { localDidResolver, type PublicKeyRow } from './did.js';

/** Stored documents larger than this are not verified (canonicalisation cost grows with size, arXiv 2611.04461). */
export const MAX_DI_BYTES = 64_000;
/**
 * Credentials carry the certificate's calendar date in India. Older ones say `<date>T00:00:00Z`, up to
 * 5.5 hours after the moment of issue, which the library would call "not yet valid". Our own check allows
 * that; status (revocation) is decided by the row, never by this skew.
 */
const MAX_CLOCK_SKEW_SECONDS = 6 * 3600;

/** What a signer that can add Data Integrity proofs offers besides the Signer contract. */
export type DataIntegritySigner = {
  /**
   * The credential with an embedded eddsa-rdfc-2022 proof by the ACTIVE key. A credential signed before
   * Phase 3 (plain VC 2.0) is first rebuilt as the OB 3.0 credential of the same signed facts.
   */
  addDataIntegrity(tenantId: string, credential: Record<string, unknown>): Promise<Record<string, unknown>>;
};

export function canSignDataIntegrity(signer: Signer): signer is Signer & DataIntegritySigner {
  return typeof (signer as Partial<DataIntegritySigner>).addDataIntegrity === 'function';
}

/** Signs `credential` (its issuer is the DID `did`) with the key `kid`. The input is not changed. */
export async function signDataIntegrity(credential: Record<string, unknown>, did: string, kid: string, key: CryptoKey): Promise<Record<string, unknown>> {
  const keyObject = KeyObject.from(key);
  const suite = new DataIntegrityProof({
    cryptosuite,
    signer: { id: `${did}#${kid}`, algorithm: 'Ed25519', sign: async ({ data }) => new Uint8Array(edSign(null, data, keyObject)) },
  });
  return vc.issue({ credential: structuredClone(credential), suite, documentLoader: staticDocumentLoader() });
}

const statusIsCheckedByTheRow = async () => ({ verified: true });

/**
 * True when the embedded proof verifies against our key registry (`keys`, from public_keys). Says nothing
 * about which certificate the document is for: the caller binds it to its row.
 */
export async function verifyDataIntegrity(document: unknown, keys: PublicKeyRow[]): Promise<boolean> {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return false;
  if (JSON.stringify(document).length > MAX_DI_BYTES) return false;
  try {
    const result = await vc.verifyCredential({
      credential: document as Record<string, unknown>,
      suite: new DataIntegrityProof({ cryptosuite }),
      documentLoader: staticDocumentLoader(localDidResolver(keys)),
      checkStatus: statusIsCheckedByTheRow,
      maxClockSkew: MAX_CLOCK_SKEW_SECONDS,
    });
    return result.verified === true;
  } catch {
    return false; // a malformed document; the keys were read before, so this is never an outage
  }
}

/** Writes the Data Integrity copy to the certificate and its public row (caller's tenant transaction). */
export async function storeDataIntegrity(tx: Tx, certificateId: string, document: Record<string, unknown>): Promise<void> {
  await tx.client.query('UPDATE certificates SET credential_di = $2 WHERE id = $1', [certificateId, document]);
  await tx.client.query('UPDATE public_credentials SET credential_di = $2 WHERE certificate_id = $1', [certificateId, document]);
}

/**
 * For issuance: the Data Integrity copy of a just-signed credential, or null when this signer can't make
 * one (a test fake) or it failed. The vc+jwt is the primary format, so a failure here never stops a
 * certificate; standards.resign adds the copy later.
 */
export async function dataIntegrityFor(signer: Signer, tenantId: string, credential: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  if (!canSignDataIntegrity(signer)) return null;
  try {
    return await signer.addDataIntegrity(tenantId, credential);
  } catch (err) {
    logError('credentials: Data Integrity proof not added; standards.resign will add it', err);
    return null;
  }
}
