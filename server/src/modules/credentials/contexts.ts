// JSON-LD contexts from local copies only (DEC-017): a static document loader. Any URL that is not one of
// these contexts, or a DID the caller resolves itself, throws; nothing is ever fetched. This closes the
// context-injection and SSRF routes research/02 names (arXiv 2611.04461).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contexts as vcContexts } from '@digitalbazaar/credentials-context';
import diContext from '@digitalbazaar/data-integrity-context';
import multikeyContext from '@digitalbazaar/multikey-context';
import { contexts as statusContexts } from '@digitalbazaar/vc-bitstring-status-list-context';
import type { DocumentLoader } from '@digitalbazaar/vc';

export const VC_V2_CONTEXT = 'https://www.w3.org/ns/credentials/v2';
export const OB_CONTEXT = 'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json';
export const DATA_INTEGRITY_CONTEXT = 'https://w3id.org/security/data-integrity/v2';
export const MULTIKEY_CONTEXT = 'https://w3id.org/security/multikey/v1';
export const STATUS_LIST_CONTEXT = 'https://www.w3.org/ns/credentials/status/v1';
/** Named by DID documents; never expanded here (the proof check reads assertionMethod as plain JSON). */
export const DID_CONTEXT = 'https://www.w3.org/ns/did/v1';

// server/src/modules/credentials (or server/dist/modules/credentials) -> server/assets/contexts.
export const CONTEXTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'assets', 'contexts');
export const OB_CONTEXT_FILE = path.join(CONTEXTS_DIR, 'ob-v3p0-context-3.0.3.json');

function from(map: Map<string, unknown>, url: string): unknown {
  const context = map.get(url);
  if (context === undefined) throw new Error(`context package does not hold ${url}`);
  return context;
}

const CONTEXTS = new Map<string, unknown>([
  [VC_V2_CONTEXT, from(vcContexts, VC_V2_CONTEXT)],
  [DATA_INTEGRITY_CONTEXT, from(diContext.contexts, DATA_INTEGRITY_CONTEXT)],
  [MULTIKEY_CONTEXT, from(multikeyContext.contexts, MULTIKEY_CONTEXT)],
  [STATUS_LIST_CONTEXT, from(statusContexts, STATUS_LIST_CONTEXT)],
  [OB_CONTEXT, JSON.parse(readFileSync(OB_CONTEXT_FILE, 'utf8'))],
]);

/** Every context URL the loader answers. */
export const CONTEXT_URLS: readonly string[] = [...CONTEXTS.keys()];

/** Answers a DID or DID URL (`did:...#key`) from local data, or undefined when it is not one it knows. */
export type DidResolver = (url: string) => Promise<unknown>;

/** Thrown for every URL the loader refuses. The URL is not in the message: it may come from a stored document. */
export class DocumentNotAllowed extends Error {
  readonly code = 'DOCUMENT_NOT_ALLOWED';
  constructor() {
    super('DOCUMENT_NOT_ALLOWED');
    this.name = 'DocumentNotAllowed';
  }
}

export function staticDocumentLoader(resolveDid?: DidResolver): DocumentLoader {
  return async (url) => {
    const context = CONTEXTS.get(url);
    if (context !== undefined) return { contextUrl: null, documentUrl: url, document: context };
    if (resolveDid && typeof url === 'string' && url.startsWith('did:')) {
      const document = await resolveDid(url);
      if (document !== undefined) return { contextUrl: null, documentUrl: url, document };
    }
    throw new DocumentNotAllowed();
  };
}
