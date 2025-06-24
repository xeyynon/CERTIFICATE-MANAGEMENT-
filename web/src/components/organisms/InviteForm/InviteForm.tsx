import { useState, type FormEvent } from 'react';
import { emailError } from '../../../lib/validate';
import type { MemberRole } from '../../../lib/roles';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { RoleChoices } from '../RoleChoices/RoleChoices';

type Props = { onInvite: (email: string, role: MemberRole) => Promise<string | null> };

/** E-mail + role. The server e-mails a one-use link that expires in 7 days; the link is never shown here. */
export function InviteForm({ onInvite }: Props) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<MemberRole>('issuer');
  const [error, setError] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const err = emailError(email);
    setError(err ? err.replace('your e-mail address', 'their e-mail address') : null);
    if (err) {
      document.getElementById('invite-email')?.focus();
      return;
    }
    setBusy(true);
    setAlert(null);
    const problem = await onInvite(email.trim(), role);
    setBusy(false);
    if (problem) setAlert(problem);
    else setEmail('');
  };

  return (
    <form className="sett__form" onSubmit={(e) => void submit(e)} noValidate>
      <Field id="invite-email" label="E-mail address" hint="They sign in, or create an account, with this address to accept." error={error}>
        {(a) => <input {...a} className="input" type="email" autoComplete="off" autoCapitalize="none" value={email} onChange={(e) => setEmail(e.target.value)} />}
      </Field>
      <RoleChoices name="invite-role" legend="Role" value={role} onChange={setRole} />
      <FormAlert message={alert} />
      <div>
        <Button type="submit" variant="primary" busy={busy}>
          Send invitation
        </Button>
      </div>
    </form>
  );
}
