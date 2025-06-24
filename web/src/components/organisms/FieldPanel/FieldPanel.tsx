import { useEffect, useRef, useState } from 'react';
import { fieldLabel } from '../../../lib/fieldKeys';
import type { LayoutField } from '../../../lib/layout';
import { Button } from '../../atoms/Button/Button';
import { AddFieldForm } from '../../molecules/AddFieldForm/AddFieldForm';
import { FieldProperties } from '../FieldProperties/FieldProperties';
import './FieldPanel.css';

type Props = {
  fields: LayoutField[];
  selected: number | null;
  onSelect: (i: number) => void;
  onUpdate: (i: number, patch: Partial<LayoutField>) => void;
  onRemove: (i: number) => void;
  onAdd: (key: string) => void;
  removed: LayoutField | null;
  onUndoRemove: () => void;
  showVerifyDomain: boolean;
  onShowVerifyDomain: (on: boolean) => void;
};

/** The field list, the selected field's settings, and adding fields. */
export function FieldPanel(p: Props) {
  const sel = p.selected !== null ? p.fields[p.selected] : undefined;
  const root = useRef<HTMLDivElement>(null);
  // Remove and Undo unmount the button that was pressed; move focus to what replaced it (UI-78).
  const [focusNext, setFocusNext] = useState<'undo' | 'selected' | null>(null);
  useEffect(() => {
    if (!focusNext) return;
    const r = root.current;
    const target =
      focusNext === 'undo'
        ? r?.querySelector<HTMLElement>('.panel__undo-btn')
        : (r?.querySelector<HTMLElement>('.panel__item[aria-pressed="true"]') ?? r?.querySelector<HTMLElement>('[id="add-key"]'));
    target?.focus();
    setFocusNext(null);
  }, [focusNext]);
  return (
    <div className="panel" ref={root}>
      <section aria-labelledby="panel-fields">
        <h2 id="panel-fields" className="panel__h2">
          Fields on the page
        </h2>
        {p.fields.length === 0 ? (
          <p className="panel__empty">No fields yet. Add the recipient's name first, then the date and the QR code.</p>
        ) : (
          <ul className="panel__list">
            {p.fields.map((f, i) => (
              <li key={`${f.key}-${i}`}>
                <button type="button" className="panel__item" aria-pressed={i === p.selected} onClick={() => p.onSelect(i)}>
                  <span className="panel__name">{fieldLabel(f.key)}</span>
                  <span className="panel__pos num">
                    x {f.x} · y {f.y} pt
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="panel__undo">
          <p role="status" className="panel__undo-text">
            {p.removed && `Removed ${fieldLabel(p.removed.key)}.`}
          </p>
          {p.removed && (
            <Button
              variant="quiet"
              className="panel__undo-btn"
              onClick={() => {
                p.onUndoRemove();
                setFocusNext('selected');
              }}
            >
              Undo
            </Button>
          )}
        </div>
      </section>
      {sel && p.selected !== null && (
        <FieldProperties key={p.selected} field={sel} index={p.selected} onUpdate={(patch) => p.onUpdate(p.selected!, patch)} onRemove={() => {
            p.onRemove(p.selected!);
            setFocusNext('undo');
          }}
        />
      )}
      <AddFieldForm usedKeys={p.fields.map((f) => f.key)} onAdd={p.onAdd} />
      <label className="panel__check">
        <input type="checkbox" checked={p.showVerifyDomain} onChange={(e) => p.onShowVerifyDomain(e.target.checked)} />
        Print the verify site's address under the QR code, so a fake verify site is easier to spot
      </label>
    </div>
  );
}
