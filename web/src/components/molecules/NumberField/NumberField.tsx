import { useState } from 'react';
import { parsePt } from '../../../lib/layout';
import { Field } from '../Field/Field';

type Props = { id: string; label: string; value: number; unit?: string; onCommit: (n: number) => void };

/**
 * A number box that commits on Enter or leaving the field (not per keystroke), so typing "1" on the
 * way to "120" never jumps the field. Text that isn't a number reverts and says so.
 */
export function NumberField({ id, label, value, unit = 'pt', onCommit }: Props) {
  const [text, setText] = useState<string | null>(null); // null = not editing, show the value
  const [error, setError] = useState<string | null>(null);
  const commit = () => {
    if (text === null) return;
    const n = parsePt(text);
    if (n === null) setError(`Enter a number in ${unit}`);
    else {
      setError(null);
      onCommit(n);
    }
    setText(null);
  };
  return (
    <Field id={id} label={`${label} (${unit})`} error={error}>
      {(a) => (
        <input
          {...a}
          className="input num"
          inputMode="decimal"
          autoComplete="off"
          value={text ?? String(value)}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              commit();
            }
            if (e.key === 'Escape') {
              setText(null);
              setError(null);
            }
          }}
        />
      )}
    </Field>
  );
}
