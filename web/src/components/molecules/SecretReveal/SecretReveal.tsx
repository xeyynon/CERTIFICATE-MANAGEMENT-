import { useEffect, useId, useRef } from 'react';
import { Button } from '../../atoms/Button/Button';
import { CopyButton } from '../CopyButton/CopyButton';
import '../Field/Field.css';
import './SecretReveal.css';

type Props = { title: string; label: string; secret: string; use: string; onDone: () => void };

/**
 * A secret the server shows once (an API key, a webhook signing secret). It lives only in the creating
 * screen's state; "I've stored it" drops it. Focus moves here when it appears, so it is never missed.
 */
export function SecretReveal({ title, label, secret, use, onDone }: Props) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className="secret" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} ref={heading} tabIndex={-1} className="secret__title">
        {title}
      </h3>
      <p className="secret__warn">
        Copy it now: you won't see it again. Only a fingerprint is kept, so a lost one can't be shown; make a new one instead. {use}
      </p>
      <label className="secret__label" htmlFor={`${id}-value`}>
        {label}
      </label>
      <input
        id={`${id}-value`}
        className="input secret__value"
        readOnly
        value={secret}
        spellCheck={false}
        autoComplete="off"
        onFocus={(e) => e.currentTarget.select()}
      />
      <div className="secret__actions">
        <CopyButton text={secret} label={`Copy the ${label.toLowerCase()}`} manual="Select it above and copy by hand." />
        <Button onClick={onDone}>I've stored it</Button>
      </div>
    </section>
  );
}
