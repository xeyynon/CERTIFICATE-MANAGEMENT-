import { useState } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router';
import { signOut } from '../../../api/session';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { AppBar } from '../../organisms/AppBar/AppBar';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import './AppShell.css';

/** Signed-in chrome. Signed out → sign-in (then back here); no organisation yet → onboarding. */
export function AppShell() {
  const { session, refresh } = useSession();
  const location = useLocation();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  if (session.state === 'loading') {
    return (
      <main className="page" id="main">
        <StateBlock kind="loading" title="Checking your session…" />
      </main>
    );
  }
  if (session.state === 'error') {
    return (
      <main className="page" id="main">
        <ErrorBlock what="your account" error={session.error} onRetry={() => void refresh()} />
      </main>
    );
  }
  if (session.state === 'signed-out') {
    const from = location.pathname + location.search;
    return <Navigate to="/sign-in" replace state={{ from, expired: session.expired }} />;
  }
  const { me } = session;
  if (!me.organisation && location.pathname !== '/onboarding') return <Navigate to="/onboarding" replace />;

  const onSignOut = async () => {
    setSigningOut(true);
    setSignOutError(null);
    const r = await signOut();
    setSigningOut(false);
    if (!r.ok && r.error.status !== 401) setSignOutError(`Couldn't sign out. ${errorSentence(r.error)}`);
    else await refresh();
  };

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <AppBar me={me} onSignOut={() => void onSignOut()} signingOut={signingOut} />
      <main className="page" id="main" tabIndex={-1}>
        {signOutError && <FormAlert message={signOutError} />}
        <Outlet />
      </main>
    </>
  );
}
