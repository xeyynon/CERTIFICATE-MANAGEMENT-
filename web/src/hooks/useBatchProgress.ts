// Batch progress: asks once, then every 3 s only while the batch is ISSUING and the tab is visible
// (lib/polling.ts). Each poll is chained after the previous answer, so slow answers never pile up.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiError } from '../api/client';
import { getProgress } from '../api/batches';
import { POLL_MS, shouldPoll, type Progress } from '../lib/polling';
import { useSession } from './useSession';

export function useBatchProgress(batchId: string) {
  const { expire } = useSession();
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const ctrl = useRef<AbortController | null>(null);
  const status = useRef<Progress['status'] | null>(null);

  const ask = useCallback(async () => {
    window.clearTimeout(timer.current);
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    try {
      const r = await getProgress(batchId, c.signal);
      if (r.ok) {
        status.current = r.data.status;
        setProgress(r.data);
        setError(null);
        setCheckedAt(Date.now());
      } else if (r.error.status === 401) {
        expire();
        return;
      } else setError(r.error);
      // Keep polling through a failed answer while issuing; stop as soon as the batch is done.
      if (shouldPoll(status.current, document.visibilityState === 'visible')) {
        timer.current = window.setTimeout(() => void ask(), POLL_MS);
      }
    } catch {
      // aborted
    }
  }, [batchId, expire]);

  useEffect(() => {
    void ask();
    const onVisible = () => {
      if (document.visibilityState === 'visible' && status.current === 'ISSUING') void ask();
      else window.clearTimeout(timer.current);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.clearTimeout(timer.current);
      ctrl.current?.abort();
    };
  }, [ask]);

  /** After "Issue" was accepted: the batch is issuing even if the first answer still says READY. */
  const startIssuing = useCallback(() => {
    status.current = 'ISSUING';
    setProgress((p) => (p ? { ...p, status: 'ISSUING' } : p));
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void ask(), POLL_MS);
  }, [ask]);

  return { progress, error, checkedAt, refresh: ask, startIssuing };
}
