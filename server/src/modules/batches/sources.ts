// P3: recipients from a Google Sheets link (multipart field `sourceUrl`, source = 'url').
// Only https "publish to web" or "export" CSV links on docs.google.com are fetched, and a redirect may lead
// only to docs.google.com or *.googleusercontent.com (where Google serves the CSV). Every hop is re-checked;
// one 10 s deadline covers the whole chain and the body; at most 3 redirects; at most 5 MB, counted as it
// streams; no cookies or credentials are sent. The link is never logged, audited or stored: a published
// link works for anyone who has it.
import { HttpError } from '../../contracts.js';
import { log } from '../../log.js';

export const SOURCE_LIMITS = { timeoutMs: 10_000, maxBytes: 5 * 1024 * 1024, maxRedirects: 3 } as const;

const PUBLISHED = /^\/spreadsheets\/d\/e\/[A-Za-z0-9_-]{10,200}\/pub$/; // File > Share > Publish to web > CSV
const EXPORT = /^\/spreadsheets\/d\/[A-Za-z0-9_-]{10,200}\/export$/; // .../export?format=csv
const REDIRECT = new Set([301, 302, 303, 307, 308]);

/** Why this URL may not be fetched, or null. `first`: the link as given; later hops are redirect targets. */
export function urlRefusal(url: URL, first: boolean): string | null {
  if (url.protocol !== 'https:') return 'not_https';
  if (url.username !== '' || url.password !== '') return 'credentials_in_url';
  if (url.port !== '') return 'port_not_allowed';
  const host = url.hostname; // lower-cased by URL; an IP literal never equals an allowed name
  // shortcut: names only, DNS is not resolved to refuse private addresses (Google's hosts are trusted to resolve
  // publicly); reuse P2's SSRF resolver check here if a host outside Google is ever allowed.
  if (first) {
    if (host !== 'docs.google.com') return 'host_not_allowed';
    const q = url.searchParams;
    const csv = (PUBLISHED.test(url.pathname) && q.get('output') === 'csv') || (EXPORT.test(url.pathname) && q.get('format') === 'csv');
    return csv ? null : 'not_a_csv_link';
  }
  return host === 'docs.google.com' || host.endsWith('.googleusercontent.com') ? null : 'host_not_allowed';
}

const invalid = (reason: string) => new HttpError(400, 'INVALID_SOURCE_URL', { reason });
const unreadable = (reason: string, extra: Record<string, unknown> = {}) => new HttpError(422, 'SOURCE_UNREADABLE', { reason, ...extra });
const tooLarge = () => new HttpError(413, 'FILE_TOO_LARGE', { maxBytes: SOURCE_LIMITS.maxBytes });

type Deps = { fetch?: typeof fetch; timeoutMs?: number };

/** The CSV bytes behind a Google Sheets link, or an HttpError that says why not (400 link, 413 size, 422 fetch). */
export async function fetchSheetCsv(link: string, deps: Deps = {}): Promise<Buffer> {
  const fetchImpl = deps.fetch ?? fetch;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw invalid('not_a_url');
  }
  const refused = urlRefusal(url, true);
  if (refused) throw invalid(refused);

  const signal = AbortSignal.timeout(deps.timeoutMs ?? SOURCE_LIMITS.timeoutMs);
  try {
    for (let redirects = 0; ; redirects++) {
      // No cookie jar exists in Node's fetch, and none is passed: nothing from one hop reaches the next.
      const res = await fetchImpl(url, { redirect: 'manual', signal, credentials: 'omit', headers: { accept: 'text/csv' } });
      if (REDIRECT.has(res.status)) {
        await res.body?.cancel();
        if (redirects >= SOURCE_LIMITS.maxRedirects) throw unreadable('too_many_redirects');
        const location = res.headers.get('location');
        let next: URL;
        try {
          next = new URL(location ?? '', url);
        } catch {
          throw unreadable('redirect_not_allowed');
        }
        // Google sends an unpublished or private sheet to its sign-in page: refused here like any other host.
        if (!location || urlRefusal(next, false)) throw unreadable('redirect_not_allowed');
        url = next;
        continue;
      }
      if (res.status !== 200) {
        await res.body?.cancel();
        throw unreadable('http_status', { status: res.status });
      }
      // shortcut: only text/csv (what Google serves for these links, unverified against real Google); widen if a valid sheet is refused as not_csv.
      if (!/^text\/csv\b/i.test(res.headers.get('content-type') ?? '')) {
        await res.body?.cancel();
        throw unreadable('not_csv');
      }
      return await readCapped(res);
    }
  } catch (err) {
    const out = err instanceof HttpError ? err : unreadable(signal.aborted ? 'timeout' : 'network');
    log('warn', 'sheet link not read', { reason: (out.detail as { reason?: string } | undefined)?.reason ?? out.code });
    throw out;
  }
}

async function readCapped(res: Response): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (declared > SOURCE_LIMITS.maxBytes) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > SOURCE_LIMITS.maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
