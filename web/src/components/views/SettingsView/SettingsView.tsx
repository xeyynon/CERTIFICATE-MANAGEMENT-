import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { activateOrganisation, updateOrganisation, type OrganisationInput } from '../../../api/session';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useMember } from '../../../hooks/useMember';
import { useSession } from '../../../hooks/useSession';
import { orgKindWord } from '../../../lib/catalog';
import { orDash } from '../../../lib/format';
import { errorSentence } from '../../../lib/errors';
import { Button } from '../../atoms/Button/Button';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { OrganisationForm } from '../../organisms/OrganisationForm/OrganisationForm';
import './SettingsView.css';

/** The active organisation's public profile, and switching between the user's organisations. */
export function SettingsView() {
  useDocumentTitle('Settings: profile');
  const { session, refresh, expire } = useSession();
  const member = useMember();
  const canEdit = member.can('profile');
  const navigate = useNavigate();
  const [saved, setSaved] = useState('');
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  if (session.state !== 'signed-in' || !session.me.organisation) return null; // the shell handles these states
  const { me } = session;
  const active = me.organisation!;

  const save = async (input: OrganisationInput) => {
    setSaved('');
    const r = await updateOrganisation({ name: input.name, kind: input.kind, website: input.website ?? null, contactEmail: input.contactEmail ?? null });
    if (r.ok) {
      await refresh();
      setSaved('Profile saved. New certificates use it; ones already issued keep what they were signed with.');
      return null;
    }
    if (r.error.status === 401) {
      expire();
      return null;
    }
    return `Couldn't save the profile. ${errorSentence(r.error)}`;
  };

  const switchTo = async (id: string) => {
    setSwitching(id);
    setSwitchError(null);
    const r = await activateOrganisation(id);
    if (r.ok) {
      await refresh();
      navigate('/');
      return;
    }
    setSwitching(null);
    if (r.error.status === 401) expire();
    else setSwitchError(`Couldn't switch. ${errorSentence(r.error)}`);
  };

  return (
    <>
      <div className="settings">
        <section aria-labelledby="profile-title">
          <h2 id="profile-title" className="settings__h2">
            Organisation profile
          </h2>
          <p role="status" className="settings__saved">
            {saved}
          </p>
          {canEdit.ok ? (
            <OrganisationForm
              key={active.id}
              idPrefix="profile"
              initial={{ name: active.name, kind: active.kind, website: active.website ?? '', contactEmail: active.contactEmail ?? '' }}
              submitLabel="Save profile"
              onSubmit={save}
            />
          ) : (
            <>
              <p className="settings__saved">{canEdit.reason}. This is what certificates show as the issuer.</p>
              <dl className="settings__facts">
                <dt>Name</dt>
                <dd>{active.name}</dd>
                <dt>Kind</dt>
                <dd>{orgKindWord(active.kind)}</dd>
                <dt>Website</dt>
                <dd>{orDash(active.website)}</dd>
                <dt>Contact e-mail</dt>
                <dd>{orDash(active.contactEmail)}</dd>
              </dl>
            </>
          )}
        </section>
        <section className="settings__orgs" aria-labelledby="orgs-title">
          <h2 id="orgs-title" className="settings__h2">
            Your organisations
          </h2>
          <ul className="settings__list">
            {me.organisations.map((o) => (
              <li key={o.id} className="settings__org">
                <span className="settings__org-text">
                  <span className="settings__org-name">{o.name}</span>
                  <span className="settings__org-kind">{orgKindWord(o.kind)}</span>
                </span>
                {o.id === active.id ? (
                  <span className="settings__active">Active</span>
                ) : (
                  <Button busy={switching === o.id} onClick={() => void switchTo(o.id)} aria-label={`Switch to ${o.name}`}>
                    Switch
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <FormAlert message={switchError} />
          <p className="settings__note">
            Each organisation has its own events, templates and certificates. <Link to="/onboarding?new=1">Add another organisation</Link>
          </p>
        </section>
      </div>
    </>
  );
}
