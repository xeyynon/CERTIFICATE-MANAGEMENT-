import { Navigate, Outlet, useLocation } from 'react-router';
import { useSession } from '../../../hooks/useSession';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import './GuestShell.css';

/** `invite`: came from /join, so the forms say which address to use. */
export type GuestState = { from?: string; expired?: boolean; invite?: boolean } | null;

/** Sign-in and sign-up. Already signed in → where the user was going (or Home). */
export function GuestShell() {
  const { session, refresh } = useSession();
  const state = useLocation().state as GuestState;
  if (session.state === 'signed-in') {
    const from = state?.from && state.from !== '/sign-in' && state.from !== '/sign-up' ? state.from : '/';
    return <Navigate to={from} replace />;
  }
  return (
    <main className="guest" id="main">
      <p className="guest__product">Certificates</p>
      {session.state === 'loading' && <StateBlock kind="loading" title="Checking your session…" />}
      {session.state === 'error' && <ErrorBlock what="the sign-in page" error={session.error} onRetry={() => void refresh()} />}
      {session.state === 'signed-out' && <Outlet />}
    </main>
  );
}
