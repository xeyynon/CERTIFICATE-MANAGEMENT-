import { useEffect, useId, useRef, type ReactNode } from 'react';
import './Dialog.css';

type Props = {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Element id to focus after closing, when the opener no longer exists (a removed row). */
  focusOnClose?: string | null;
};

/**
 * Native modal <dialog>: the browser traps focus, closes on Esc and returns focus to the opener.
 * It never closes on a backdrop click, so a half-typed reason is not lost.
 */
export function Dialog({ open, title, onClose, children, focusOnClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) {
      d.close(); // the browser returns focus to the opener…
      if (focusOnClose) document.getElementById(focusOnClose)?.focus(); // …unless the opener is going away
    }
  }, [open, focusOnClose]);
  return (
    <dialog ref={ref} className="dialog" aria-labelledby={titleId} onClose={onClose}>
      <h2 id={titleId} className="dialog__title">
        {title}
      </h2>
      {open && children}
    </dialog>
  );
}
