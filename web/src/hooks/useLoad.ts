// Loads one thing for a screen: loading → ok | error, with retry. A 401 ends the session (the shell
// then shows sign-in). `key` reruns the load when it changes (e.g. the record id).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiError, ApiResult } from '../api/client';
import { useSession } from './useSession';

export type Loaded<T> = { state: 'loading' } | { state: 'error'; error: ApiError } | { state: 'ok'; data: T };

export function useLoad<T>(key: string, load: (signal: AbortSignal) => Promise<ApiResult<T>>) {
  const { expire } = useSession();
  const [result, setResult] = useState<Loaded<T>>({ state: 'loading' });
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const quiet = useRef(false);

  useEffect(() => {
    const ctrl = new AbortController();
    if (!quiet.current) setResult({ state: 'loading' });
    quiet.current = false;
    loadRef
      .current(ctrl.signal)
      .then((r) => {
        if (r.ok) setResult({ state: 'ok', data: r.data });
        else if (r.error.status === 401) expire();
        else setResult({ state: 'error', error: r.error });
      })
      .catch(() => {}); // aborted on unmount or key change
    return () => ctrl.abort();
  }, [key, nonce, expire]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);
  /** Reads again but keeps showing the current data until the answer arrives (no blank page). */
  const refresh = useCallback(() => {
    quiet.current = true;
    setNonce((n) => n + 1);
  }, []);
  /** Replace the data after a local change (e.g. a saved edit) without a reload. */
  const setData = useCallback((data: T) => setResult({ state: 'ok', data }), []);
  return { result, retry, refresh, setData };
}
