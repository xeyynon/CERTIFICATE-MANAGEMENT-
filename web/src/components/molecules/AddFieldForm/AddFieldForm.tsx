import { useState, type FormEvent } from 'react';
import { BUILT_IN_KEYS, columnKey, fieldLabel } from '../../../lib/fieldKeys';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../Field/Field';
import './AddFieldForm.css';

const COLUMN = '__column';

/** Adds a value to the page: a built-in value not placed yet, or any sheet column by name. */
export function AddFieldForm({ usedKeys, onAdd }: { usedKeys: string[]; onAdd: (key: string) => void }) {
  const free = BUILT_IN_KEYS.filter((k) => !usedKeys.includes(k));
  const [choice, setChoice] = useState<string>(free[0] ?? COLUMN);
  const [column, setColumn] = useState('');
  const [error, setError] = useState<string | null>(null);
  const selected = free.includes(choice as (typeof free)[number]) || choice === COLUMN ? choice : (free[0] ?? COLUMN);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const key = selected === COLUMN ? columnKey(column) : selected;
    if (!key) {
      setError('Type the column name exactly as it is in row 1 of the sheet');
      document.getElementById('add-column')?.focus();
      return;
    }
    if (usedKeys.includes(key)) {
      setError(`${fieldLabel(key)} is already on the page`);
      return;
    }
    setError(null);
    setColumn('');
    onAdd(key);
  };

  return (
    <form className="add-field" onSubmit={submit} noValidate>
      <Field id="add-key" label="Add a value to the page">
        {(a) => (
          <select {...a} className="input" value={selected} onChange={(e) => setChoice(e.target.value)}>
            {free.map((k) => (
              <option key={k} value={k}>
                {fieldLabel(k)}
              </option>
            ))}
            <option value={COLUMN}>A column from the sheet…</option>
          </select>
        )}
      </Field>
      {selected === COLUMN && (
        <Field id="add-column" label="Column name" hint="As written in row 1 of the recipient sheet, e.g. grade." error={error}>
          {(a) => <input {...a} className="input" autoCapitalize="none" autoCorrect="off" value={column} onChange={(e) => setColumn(e.target.value)} />}
        </Field>
      )}
      {selected !== COLUMN && error && <p className="add-field__error" role="alert">{error}</p>}
      <Button type="submit">Add to page</Button>
    </form>
  );
}
