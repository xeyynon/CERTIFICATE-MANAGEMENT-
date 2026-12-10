import { useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router';
import { signUp } from '../../../api/session';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { emailError, PASSWORD_MIN, passwordError, requiredError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { AuthForm } from '../../organisms/AuthForm/AuthForm';
import type { GuestState } from '../GuestShell/GuestShell';

type Errors = { name?: string | null; email?: string | null; password?: string | null };

export function SignUpView() {
  useDocumentTitle('Create an issuer account');
  const { refresh } = useSession();
  const state = useLocation().state as GuestState;
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next: Errors = { name: requiredError(name, 'your name'), email: emailError(email), password: passwordError(password) };
    setErrors(next);
    const first = (['name', 'email', 'password'] as const).find((k) => next[k]);
    if (first) {
      document.getElementById(`signup-${first}`)?.focus();
      return;
    }
    setBusy(true);
    setAlert(null);
    const r = await signUp(name.trim(), email.trim(), password);
    if (r.ok) {
      const s = await refresh();
      if (s.state !== 'signed-in') setAlert('Account created. Sign in to continue.');
    } else if (r.error.status === 422) setAlert('An account with this e-mail address already exists. Sign in instead.');
    else if (r.error.status === 400) setAlert(`The server refused these details. Check the e-mail address and use at least ${PASSWORD_MIN} characters for the password.`);
    else setAlert(`Couldn't create the account. ${errorSentence(r.error)}`);
    setBusy(false);
  };

  return (
    <AuthForm
      title="Create an issuer account"
      note={
        state?.invite
          ? "Use the e-mail address the invitation was sent to. You'll come back to accept it once the account exists."
          : "For staff who issue certificates. People who receive a certificate don't need an account."
      }
      onSubmit={(e) => void submit(e)}
      footer={
        <>
          Already have an account? <Link to="/sign-in" state={state}>Sign in</Link>
        </>
      }
    >
      <Field id="signup-name" label="Your name" error={errors.name}>
        {(a) => <input {...a} className="input" autoComplete="name" enterKeyHint="next" value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field id="signup-email" label="Work e-mail address" error={errors.email}>
        {(a) => (
          <input {...a} className="input" type="email" autoComplete="username" autoCapitalize="none" autoCorrect="off" enterKeyHint="next" value={email} onChange={(e) => setEmail(e.target.value)} />
        )}
      </Field>
      <Field id="signup-password" label="Password" hint={`At least ${PASSWORD_MIN} characters.`} error={errors.password}>
        {(a) => <input {...a} className="input" type="password" autoComplete="new-password" enterKeyHint="go" value={password} onChange={(e) => setPassword(e.target.value)} />}
      </Field>
      <FormAlert message={alert} />
      <Button type="submit" variant="primary" busy={busy} className="auth-form__submit">
        Create account
      </Button>
    </AuthForm>
  );
}
