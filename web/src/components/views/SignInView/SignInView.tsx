import { useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router';
import { signIn } from '../../../api/session';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { emailError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { AuthForm } from '../../organisms/AuthForm/AuthForm';
import type { GuestState } from '../GuestShell/GuestShell';

export function SignInView() {
  useDocumentTitle('Sign in');
  const { refresh } = useSession();
  const state = useLocation().state as GuestState;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<{ email?: string | null; password?: string | null }>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next = { email: emailError(email), password: password ? null : 'Enter your password' };
    setErrors(next);
    if (next.email || next.password) {
      document.getElementById(next.email ? 'signin-email' : 'signin-password')?.focus();
      return;
    }
    setBusy(true);
    setAlert(null);
    const r = await signIn(email.trim(), password);
    if (r.ok) {
      const s = await refresh();
      if (s.state !== 'signed-in') setAlert('Signed in, but the session did not start. Check that cookies are allowed for this site.');
    } else if (r.error.status === 401) setAlert('The e-mail address or password is wrong.');
    else setAlert(`Couldn't sign in. ${errorSentence(r.error)}`);
    setBusy(false);
  };

  return (
    <AuthForm
      title="Sign in"
      note={
        state?.expired
          ? 'Your session ended. Sign in again to continue where you were.'
          : state?.invite
            ? "Sign in with the e-mail address the invitation was sent to. You'll come back to accept it."
            : "For staff who issue certificates. Received a certificate? Open the link in your e-mail; you don't need an account."
      }
      onSubmit={(e) => void submit(e)}
      footer={
        <>
          New here? <Link to="/sign-up" state={state}>Create an issuer account</Link>
        </>
      }
    >
      <Field id="signin-email" label="E-mail address" error={errors.email}>
        {(a) => (
          <input {...a} className="input" type="email" autoComplete="username" autoCapitalize="none" autoCorrect="off" enterKeyHint="next" value={email} onChange={(e) => setEmail(e.target.value)} />
        )}
      </Field>
      <Field id="signin-password" label="Password" error={errors.password}>
        {(a) => <input {...a} className="input" type="password" autoComplete="current-password" enterKeyHint="go" value={password} onChange={(e) => setPassword(e.target.value)} />}
      </Field>
      <FormAlert message={alert} />
      <Button type="submit" variant="primary" busy={busy} className="auth-form__submit">
        Sign in
      </Button>
    </AuthForm>
  );
}
