// Cursor paging shared by every list route (CONTRACT.md: ?cursor=&limit=, answer { items, nextCursor }).
import type { ApiResult } from './client';
export type Page<T> = { items: T[]; nextCursor: string | null };

export const PAGE_SIZE = 50;

export function pageQuery(cursor: string | null, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams({ ...extra, limit: String(PAGE_SIZE) });
  if (cursor) q.set('cursor', cursor);
  return `?${q}`;
}

/**
 * Short owner lists (members, invites, API keys, webhooks) are answered as a plain array in the Phase 2
 * contract; a paged `{ items }` answer is read the same way, so either shape works.
 */
export function readList<T>(r: ApiResult<unknown>): ApiResult<T[]> {
  if (!r.ok) return r;
  if (Array.isArray(r.data)) return { ok: true, data: r.data as T[] };
  const items = (r.data as { items?: unknown } | null)?.items;
  if (Array.isArray(items)) return { ok: true, data: items as T[] };
  return { ok: false, error: { status: 200, code: 'BAD_RESPONSE', reason: 'The server sent an unreadable answer' } };
}
