import { useRef, useState } from 'react';
import { Button } from '../../atoms/Button/Button';
import { Icon } from '../../atoms/Icon/Icon';
import './CopyButton.css';

/** Copies text to the clipboard; says "Copied" (or shows the text to copy by hand) beside the button. */
export function CopyButton({ text, label, manual = 'Copy this link:' }: { text: string; label: string; manual?: string }) {
  const [note, setNote] = useState<'' | 'copied' | 'failed'>('');
  const timer = useRef<number | undefined>(undefined);
  const copy = async () => {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(text);
      setNote('copied');
      timer.current = window.setTimeout(() => setNote(''), 2500);
    } catch {
      setNote('failed');
    }
  };
  return (
    <span className="copy">
      <Button variant="quiet" onClick={() => void copy()}>
        <Icon name="copy" />
        {label}
      </Button>
      <span role="status" className="copy__note">
        {note === 'copied' && 'Copied'}
        {note === 'failed' && (
          <>
            {manual} <span className="copy__text">{text}</span>
          </>
        )}
      </span>
    </span>
  );
}
