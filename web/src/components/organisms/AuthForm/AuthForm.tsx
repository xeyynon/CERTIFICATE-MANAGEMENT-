import type { FormEvent, ReactNode } from 'react';
import './AuthForm.css';

type Props = { title: string; note?: ReactNode; onSubmit: (e: FormEvent) => void; footer: ReactNode; children: ReactNode };

/** The frame shared by sign-in and sign-up: heading, optional note, fields, footer link. */
export function AuthForm({ title, note, onSubmit, footer, children }: Props) {
  return (
    <form className="auth-form" onSubmit={onSubmit} noValidate>
      <h1 className="auth-form__title">{title}</h1>
      {note && <p className="auth-form__note">{note}</p>}
      {children}
      <p className="auth-form__switch">{footer}</p>
    </form>
  );
}
