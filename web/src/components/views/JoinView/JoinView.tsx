import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { acceptInvite } from '../../../api/team';
import { signOut } from '../../../api/session';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { forgetInviteToken, readInviteToken } from '../../../lib/invite';
import { Button } from '../../atoms/Button/Button';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import type { GuestState } from '../GuestShell/GuestShell';
import '../GuestShell/GuestShell.css';
import './JoinView.css';

const BACK: GuestState = { from: '/join', invite: true };

/**
 * /join#t=<token>: accept an invitation. The token is read from the fragment (never sent in a request
 * line or a Referer), kept in this tab's sessionStorage so it survives sign-in or sign-up, removed from
 * the address bar at once, and forgotten after accepting or declining.
 */
export function JoinView() {
  useDocumentTitle('Accept an invitation');
  const { session, refresh, expire } = useSession();
  const navigate = useNavigate();
  const [token] = useState(() => readInviteToken(window.location.hash));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; kind: 'mismatch' | 'gone' | 'member' | 'other' } | null>(null);

  // Take the token out of the address bar and history (it is kept in sessionStorage by readInviteToken).
  useEffect(() => {
    if (window.location.hash) window.history.replaceState(window.history.state, '', '/join');
  }, []);

  const decline = () => {
    forgetInviteToken();
    navigate(session.state === 'signed-in' ? '/' : '/sign-in');
  };

  const accept = async () => {
    if (!token || busy) return;
    setBusy(true);
    setProblem(null);
    const r = await acceptInvite(token);
    if (r.ok) {
      forgetInviteToken();
      await refresh();
      return navigate('/');
    }
    setBusy(false);
    if (r.error.status === 401) return expire();
    const email = session.state === 'signed-in' ? session.me.user.email : 'this account';
    if (r.error.status === 403)
      setProblem({ kind: 'mismatch', text: `This invitation was sent to a different e-mail address than ${email}. Sign out, then sign in or create an account with the invited address.` });
    else if (r.error.status === 404 || r.error.status === 410) {
      forgetInviteToken();
      setProblem({ kind: 'gone', text: 'This invitation link was already used, was cancelled, or has expired. Ask the owner who invited you to send a new one.' });
    } else if (r.error.status === 409) {
      forgetInviteToken();
      setProblem({ kind: 'member', text: "You're already a member of that organisation." });
    } else setProblem({ kind: 'other', text: `Couldn't accept the invitation. ${errorSentence(r.error)}` });
  };

  const switchAccount = async () => {
    setBusy(true);
    await signOut();
    setBusy(false);
    await refresh(); // the token stays, so after signing in again this page offers it again
  };

  let body;
  if (!token)
    body = (
      <StateBlock kind="empty" title="No invitation to accept" action={<ButtonLink to="/">Go to Home</ButtonLink>}>
        <p>Open the link in your invitation e-mail again. Each link works once and for 7 days.</p>
      </StateBlock>
    );
  else if (session.state === 'loading') body = <StateBlock kind="loading" title="Checking your session…" />;
  else if (session.state === 'error') body = <ErrorBlock what="your account" error={session.error} onRetry={() => void refresh()} />;
  else if (session.state === 'signed-out')
    body = (
      <section className="join" aria-labelledby="join-title">
        <h1 id="join-title" className="join__title">
          You're invited to issue certificates
        </h1>
        <p>Sign in, or create an account, with the e-mail address this invitation was sent to. You'll come back here to accept it.</p>
        <div className="join__actions">
          <ButtonLink to="/sign-in" state={BACK} variant="primary">
            Sign in to accept
          </ButtonLink>
          <ButtonLink to="/sign-up" state={BACK}>
            Create an account
          </ButtonLink>
        </div>
        <Button variant="quiet" onClick={decline}>
          Not now: forget this invitation
        </Button>
      </section>
    );
  else
    body = (
      <section className="join" aria-labelledby="join-title">
        <h1 id="join-title" className="join__title">
          Accept the invitation
        </h1>
        <p>
          You're signed in as <strong>{session.me.user.email}</strong>. Accepting adds you to the organisation that invited you, with the role it chose, and
          makes it your active organisation.
          {session.me.organisations.length > 0 && ' Your other organisations stay as they are.'}
        </p>
        <FormAlert message={problem?.text ?? null} />
        <div className="join__actions">
          {problem?.kind === 'mismatch' ? (
            <Button variant="primary" busy={busy} onClick={() => void switchAccount()}>
              Sign out and use the invited address
            </Button>
          ) : problem?.kind === 'gone' || problem?.kind === 'member' ? (
            <ButtonLink to="/" variant="primary">
              Go to Home
            </ButtonLink>
          ) : (
            <Button variant="primary" busy={busy} onClick={() => void accept()}>
              Accept and join
            </Button>
          )}
          {!problem || problem.kind === 'mismatch' || problem.kind === 'other' ? (
            <Button variant="quiet" onClick={decline}>
              Not now: forget this invitation
            </Button>
          ) : null}
        </div>
        {session.me.organisations.length === 0 && !problem && (
          <p className="join__note">
            Not invited after all? <Link to="/onboarding">Set up your own organisation</Link> instead.
          </p>
        )}
      </section>
    );

  return (
    <main className="guest" id="main">
      <p className="guest__product">Certificates</p>
      {body}
    </main>
  );
}
