import { useState } from 'react';
import { fieldLabel } from '../../../lib/fieldKeys';
import { isHexColour, type Align, type LayoutField, type TextField } from '../../../lib/layout';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../../molecules/Field/Field';
import { NumberField } from '../../molecules/NumberField/NumberField';
import './FieldProperties.css';

type Props = { field: LayoutField; index: number; onUpdate: (patch: Partial<LayoutField>) => void; onRemove: () => void };

const ALIGNS: Array<[Align, string]> = [
  ['left', 'Left'],
  ['center', 'Centre'],
  ['right', 'Right'],
];

/** Position, size, alignment, colour and font of the selected field, all in PDF points. */
export function FieldProperties({ field, index, onUpdate, onRemove }: Props) {
  const p = `prop-${index}`;
  return (
    <section className="props" aria-labelledby={`${p}-title`}>
      <h3 id={`${p}-title`} className="props__title">
        {fieldLabel(field.key)}
      </h3>
      <div className="props__grid">
        <NumberField key={`${p}-x`} id={`${p}-x`} label="From left" value={field.x} onCommit={(x) => onUpdate({ x })} />
        <NumberField key={`${p}-y`} id={`${p}-y`} label="From top" value={field.y} onCommit={(y) => onUpdate({ y })} />
        {field.kind === 'qr' ? (
          <NumberField key={`${p}-s`} id={`${p}-size`} label="Size" value={field.size} onCommit={(size) => onUpdate({ size })} />
        ) : (
          <>
            <NumberField key={`${p}-w`} id={`${p}-w`} label="Box width" value={field.width} onCommit={(width) => onUpdate({ width })} />
            <NumberField key={`${p}-f`} id={`${p}-fs`} label="Font size" value={field.fontSize} onCommit={(fontSize) => onUpdate({ fontSize })} />
          </>
        )}
      </div>
      {field.kind === 'text' && <TextOptions p={p} field={field} onUpdate={onUpdate} />}
      <Button variant="secondary" className="props__remove" onClick={onRemove}>
        Remove {fieldLabel(field.key)}
      </Button>
    </section>
  );
}

function TextOptions({ p, field, onUpdate }: { p: string; field: TextField; onUpdate: (patch: Partial<TextField>) => void }) {
  const [hex, setHex] = useState<string | null>(null);
  const hexError = hex !== null && !isHexColour(hex) ? 'Use a # followed by six digits or letters a to f' : null;
  return (
    <>
      <fieldset className="props__align">
        <legend className="props__legend">Alignment in the box</legend>
        {ALIGNS.map(([value, label]) => (
          <label key={value} className="props__radio">
            <input type="radio" name={`${p}-align`} value={value} checked={field.align === value} onChange={() => onUpdate({ align: value })} />
            {label}
          </label>
        ))}
      </fieldset>
      <div className="props__grid">
        <Field id={`${p}-font`} label="Typeface">
          {(a) => (
            <select {...a} className="input" value={field.font} onChange={(e) => onUpdate({ font: e.target.value as TextField['font'] })}>
              <option value="sans">Sans</option>
              <option value="serif">Serif</option>
            </select>
          )}
        </Field>
        <Field id={`${p}-colour`} label="Ink colour" error={hexError}>
          {(a) => (
            <span className="props__colour">
              <input type="color" aria-label="Pick ink colour" value={field.color} onChange={(e) => onUpdate({ color: e.target.value })} />
              <input
                {...a}
                className="input num"
                value={hex ?? field.color}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  setHex(e.target.value);
                  if (isHexColour(e.target.value)) onUpdate({ color: e.target.value.toLowerCase() });
                }}
                onBlur={() => setHex(null)}
              />
            </span>
          )}
        </Field>
      </div>
    </>
  );
}
