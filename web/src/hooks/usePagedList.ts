// First page of a cursor-paged list, plus "Show more" (ui-ux.md UI-06: never cut a list silently).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiError, ApiResult } from '../api/client';
import type { Page } from '../api/paging';
import { useSession } from './useSession';

export type PagedList<T> =
  | { state: 'loading' }
  | { state: 'error'; error: ApiError }
  | { state: 'ok'; items: T[]; nextCursor: string | null; more: 'idle' | 'loading' | ApiError };

export function usePagedList<T>(key: string, fetchPage: (cursor: string | null, signal: AbortSignal) => Promise<ApiResult<Page<T>>>) {
  const { expire } = useSession();
  const [list, setList] = useState<PagedList<T>>({ state: 'loading' });
  const [nonce, setNonce] = useState(0);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const ctrlRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    setList({ state: 'loading' });
    fetchRef
      .current(null, ctrl.signal)
      .then((r) => {
        if (r.ok) setList({ state: 'ok', items: r.data.items, nextCursor: r.data.nextCursor, more: 'idle' });
        else if (r.error.status === 401) expire();
        else setList({ state: 'error', error: r.error });
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [key, nonce, expire]);

  const loadMore = useCallback(() => {
    if (list.state !== 'ok' || !list.nextCursor || list.more === 'loading') return;
    const { items, nextCursor } = list;
    const signal = ctrlRef.current?.signal ?? new AbortController().signal;
    setList({ ...list, more: 'loading' });
    fetchRef
      .current(nextCursor, signal)
      .then((r) => {
        if (r.ok) setList({ state: 'ok', items: [...items, ...r.data.items], nextCursor: r.data.nextCursor, more: 'idle' });
        else if (r.error.status === 401) expire();
        else setList({ state: 'ok', items, nextCursor, more: r.error });
      })
      .catch(() => {});
  }, [list, expire]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  /** Change one loaded item in place (after an edit, revoke, ...). */
  const patchItem = useCallback((match: (item: T) => boolean, next: (item: T) => T) => {
    setList((l) => (l.state === 'ok' ? { ...l, items: l.items.map((i) => (match(i) ? next(i) : i)) } : l));
  }, []);
  return { list, loadMore, reload, patchItem };
}
