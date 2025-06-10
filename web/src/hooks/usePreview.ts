// The server's PDF preview as a blob URL for an iframe. The URL is released when replaced or unmounted.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiError } from '../api/client';
import { previewPdf } from '../api/templates';
import { useSession } from './useSession';

export type PreviewState = { state: 'idle' } | { state: 'loading' } | { state: 'ok'; url: string; at: number } | { state: 'error'; error: ApiError };

/** `values` (optional) replace the server's sample values, e.g. the first recipient's row in the wizard. */
export function usePreview(versionId: string | null, values?: Record<string, string>) {
  const { expire } = useSession();
  const [preview, setPreview] = useState<PreviewState>({ state: 'idle' });
  const urlRef = useRef<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const valuesKey = values ? JSON.stringify(values) : '';

  const release = () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
  };

  const run = useCallback(async () => {
    if (!versionId) return;
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    setPreview({ state: 'loading' });
    try {
      const r = await previewPdf(versionId, valuesRef.current, c.signal);
      if (!r.ok) {
        if (r.error.status === 401) expire();
        else setPreview({ state: 'error', error: r.error });
        return;
      }
      release();
      // Force the PDF type so the browser's viewer opens it even if the answer was generic.
      const url = URL.createObjectURL(new Blob([r.data], { type: 'application/pdf' }));
      urlRef.current = url;
      setPreview({ state: 'ok', url, at: Date.now() });
    } catch {
      // aborted
    }
  }, [versionId, expire]);

  // A new version (or other values) makes the old preview wrong: drop it.
  useEffect(() => {
    setPreview({ state: 'idle' });
    return () => {
      ctrl.current?.abort();
      release();
    };
  }, [versionId, valuesKey]);

  return { preview, run };
}
