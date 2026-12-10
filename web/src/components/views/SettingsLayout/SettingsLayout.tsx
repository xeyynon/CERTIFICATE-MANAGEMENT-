import { NavLink, Outlet } from 'react-router';
import { useMember } from '../../../hooks/useMember';
import { roleWord } from '../../../lib/roles';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import './SettingsLayout.css';

const SECTIONS = [
  { to: '/settings', label: 'Profile', end: true },
  { to: '/settings/branding', label: 'Branding', end: false },
  { to: '/settings/members', label: 'Members', end: false },
  { to: '/settings/approvals', label: 'Approvals', end: false },
  { to: '/settings/developers', label: 'Developers', end: false },
];

/** Settings: one page heading, links to the five sections (plain links, not tabs: UI-77), the section. */
export function SettingsLayout() {
  const m = useMember();
  return (
    <>
      <PageHeader title="Settings">
        <p>
          For {m.orgName}. Your role here: <strong>{roleWord(m.role)}</strong>.
        </p>
      </PageHeader>
      <nav className="settings-nav" aria-label="Settings sections">
        {SECTIONS.map((s) => (
          <NavLink key={s.to} to={s.to} end={s.end} className="settings-nav__link">
            {s.label}
          </NavLink>
        ))}
      </nav>
      <Outlet />
    </>
  );
}
