import { useLayoutEffect, useRef } from 'react';
import { NUMERIC_OPS, OP_WORDS, RULE_OPS, RULES_MAX, type RuleDraft, type RuleOp } from '../../../lib/rules';
import { Button } from '../../atoms/Button/Button';
import { Icon } from '../../atoms/Icon/Icon';
import './RulesEditor.css';

export type DraftErrors = Record<number, { field: 'column' | 'value'; message: string } | null>;
type Props = { drafts: RuleDraft[]; errors: DraftErrors; columns: string[]; readOnly: boolean; onChange: (d: RuleDraft[]) => void };

const VALUE_HINT: Partial<Record<RuleOp, string>> = { one_of: 'Separate values with commas', eq: 'Text; case is ignored', neq: 'Text; case is ignored' };

/**
 * One fieldset per rule: column, operator, value (none for "is filled in"), Remove. Focus follows the
 * row after Add and Remove, so the keyboard never falls back to the page (ui-ux.md UI-78).
 */
export function RulesEditor({ drafts, errors, columns, readOnly, onChange }: Props) {
  const focusNext = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (focusNext.current) document.getElementById(focusNext.current)?.focus();
    focusNext.current = null;
  });
  const set = (i: number, patch: Partial<RuleDraft>) => onChange(drafts.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const remove = (i: number) => {
    focusNext.current = drafts.length > 1 ? `rule-${Math.min(i, drafts.length - 2)}-column` : 'rule-add';
    onChange(drafts.filter((_, j) => j !== i));
  };
  const add = () => {
    focusNext.current = `rule-${drafts.length}-column`;
    onChange([...drafts, { column: '', op: 'gte', value: '' }]);
  };

  return (
    <div className="rules">
      {drafts.length === 0 && <p className="rules__none">No rules: everyone in the list gets a certificate.</p>}
      {drafts.map((d, i) => {
        const err = errors[i] ?? null;
        const errId = err ? `rule-${i}-error` : undefined;
        return (
          <fieldset key={i} className={`rules__row${err ? ' rules__row--invalid' : ''}`}>
            <legend className="rules__legend">Rule {i + 1}</legend>
            <div className="rules__cell">
              <label className="rules__label" htmlFor={`rule-${i}-column`}>
                Column
              </label>
              <input
                id={`rule-${i}-column`}
                className="input"
                list="rule-columns"
                value={d.column}
                readOnly={readOnly}
                aria-invalid={err?.field === 'column' || undefined}
                aria-describedby={err?.field === 'column' ? errId : undefined}
                onChange={(e) => set(i, { column: e.target.value })}
              />
            </div>
            <div className="rules__cell">
              <label className="rules__label" htmlFor={`rule-${i}-op`}>
                Must be
              </label>
              <select id={`rule-${i}-op`} className="input" value={d.op} disabled={readOnly} onChange={(e) => set(i, { op: e.target.value as RuleOp })}>
                {RULE_OPS.map((op) => (
                  <option key={op} value={op}>
                    {OP_WORDS[op]}
                  </option>
                ))}
              </select>
            </div>
            {d.op === 'not_empty' && <div className="rules__cell" aria-hidden="true" />}
            {d.op !== 'not_empty' && (
              <div className="rules__cell">
                <label className="rules__label" htmlFor={`rule-${i}-value`}>
                  Value
                </label>
                <input
                  id={`rule-${i}-value`}
                  className="input"
                  inputMode={NUMERIC_OPS.includes(d.op) ? 'decimal' : undefined}
                  value={d.value}
                  readOnly={readOnly}
                  aria-invalid={err?.field === 'value' || undefined}
                  aria-describedby={[err?.field === 'value' ? errId : null, VALUE_HINT[d.op] ? `rule-${i}-hint` : null].filter(Boolean).join(' ') || undefined}
                  onChange={(e) => set(i, { value: e.target.value })}
                />
                {VALUE_HINT[d.op] && (
                  <span id={`rule-${i}-hint`} className="rules__hint">
                    {VALUE_HINT[d.op]}
                  </span>
                )}
              </div>
            )}
            {!readOnly && (
              <div className="rules__cell rules__cell--end">
                <Button variant="quiet" aria-label={`Remove rule ${i + 1}`} onClick={() => remove(i)}>
                  Remove
                </Button>
              </div>
            )}
            {err && (
              <p id={errId} className="rules__error">
                <Icon name="warning" />
                {err.message}
              </p>
            )}
          </fieldset>
        );
      })}
      <datalist id="rule-columns">
        {columns.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
      {!readOnly && (
        <div>
          <Button id="rule-add" onClick={add} disabled={drafts.length >= RULES_MAX}>
            Add a rule
          </Button>
          {drafts.length >= RULES_MAX && <span className="rules__hint"> At most {RULES_MAX} rules.</span>}
        </div>
      )}
    </div>
  );
}
