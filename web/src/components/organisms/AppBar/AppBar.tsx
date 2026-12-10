import { useEffect, useId, useRef, useState } from 'react';
import { Link, NavLink } from 'react-router';
import type { Me } from '../../../api/session';
import { Button } from '../../atoms/Button/Button';
import { Icon } from '../../atoms/Icon/Icon';
import './AppBar.css';

const NAV = [
  { to: '/', label: 'Home', end: true },
  { to: '/issue', label: 'Issue', end: false },
  { to: '/events', label: 'Events', end: false },
  { to: '/templates', label: 'Templates', end: false },
  { to: '/certificates', label: 'Certificates', end: false },
];

type Props = { me: Me; onSignOut: () => void; signingOut: boolean };

/** The one app bar (ui-visual.md UI-51): product, sections, and one menu for the account. */
export function AppBar({ me, onSignOut, signingOut }: Props) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  const hasOrg = me.organisation !== null;
  return (
    <header className="appbar">
      <div className="appbar__inner">
        <div className="appbar__brand">
          <span className="appbar__product">Certificates</span>
          {me.organisation && <span className="appbar__org">{me.organisation.name}</span>}
        </div>
        {hasOrg && (
          <nav className="appbar__nav" aria-label="Sections">
            {NAV.map((n) => (
              <NavLink key={n.to} to={n.to} end={n.end} className="appbar__link">
                {n.label}
              </NavLink>
            ))}
          </nav>
        )}
        <div className="appbar__menu" ref={wrap}>
          <Button ref={button} variant="secondary" aria-expanded={open} aria-controls={menuId} onClick={() => setOpen((o) => !o)}>
            <Icon name="menu" />
            Account
          </Button>
          <div id={menuId} className="appbar__panel" hidden={!open}>
            <p className="appbar__who">
              Signed in as <strong className="appbar__email">{me.user.email}</strong>
            </p>
            {me.organisation && (
              <p className="appbar__who">
                Issuing as <strong className="appbar__email">{me.organisation.name}</strong>
                {me.organisations.length > 1 && ` (${me.organisations.length} organisations)`}
              </p>
            )}
            {hasOrg && (
              <Link to="/settings" className="appbar__menu-link" onClick={() => setOpen(false)}>
                Organisation settings{me.organisations.length > 1 ? ' and switching' : ''}
              </Link>
            )}
            <Button variant="secondary" busy={signingOut} onClick={onSignOut}>
              Sign out
            </Button>
          </div>
        </div>
      </div>
    </header>
  );
}
