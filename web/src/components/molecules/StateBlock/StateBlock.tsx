import type { ReactNode } from 'react';
import './StateBlock.css';

type Props = {
  kind: 'loading' | 'empty' | 'error';
  title: string;
  children?: ReactNode;
  action?: ReactNode;
};

/** Loading, empty (says what fills it) and error states, each looking different (ui-ux.md UI-04, UI-59). */
export function StateBlock({ kind, title, children, action }: Props) {
  return (
    <section className={`state state--${kind}`} role={kind === 'error' ? 'alert' : kind === 'loading' ? 'status' : undefined} aria-busy={kind === 'loading' || undefined}>
      <h2 className="state__title">{title}</h2>
      {children && <div className="state__body">{children}</div>}
      {action && <div className="state__action">{action}</div>}
    </section>
  );
}
