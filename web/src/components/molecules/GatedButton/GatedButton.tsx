import { useId, type ComponentProps } from 'react';
import type { Gate } from '../../../lib/roles';
import { Button } from '../../atoms/Button/Button';
import './GatedButton.css';

type Props = ComponentProps<typeof Button> & { gate: Gate };

/**
 * An action the viewer's role may not take: it stays visible and focusable (aria-disabled) with the
 * reason beside it, so it is never a silent dead button (ui-ux.md UI-09, UI-148).
 */
export function GatedButton({ gate, onClick, children, ...rest }: Props) {
  const id = useId();
  if (gate.ok)
    return (
      <Button {...rest} onClick={onClick}>
        {children}
      </Button>
    );
  return (
    <span className="gated">
      <Button {...rest} aria-disabled="true" aria-describedby={`${id}-why`} onClick={(e) => e.preventDefault()}>
        {children}
      </Button>
      <span id={`${id}-why`} className="gated__why">
        {gate.reason}
      </span>
    </span>
  );
}
