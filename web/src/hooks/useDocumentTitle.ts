import { useEffect } from 'react';

/** Browser title "View | Certificates" (ui-visual.md UI-62). */
export function useDocumentTitle(view: string) {
  useEffect(() => {
    document.title = view ? `${view} | Certificates` : 'Certificates';
  }, [view]);
}
