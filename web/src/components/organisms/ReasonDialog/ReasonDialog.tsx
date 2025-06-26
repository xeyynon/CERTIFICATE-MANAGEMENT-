import { useState, type FormEvent, type ReactNode } from 'react';
import { Button, type ButtonVariant } from '../../atoms/Button/Button';
import { Dialog } from '../../molecules/Dialog/Dialog';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';

type Props = {
  open: boolean;
  title: string;
  children: ReactNode;
  label: string;
  hint: string;
  confirm: string;
  variant?: ButtonVariant;
  validate: (reason: string) => string | null;
  /** Resolves to an error sentence, or null when done. */
  onSubmit: (reason: string) => Promise<string | null>;
  onClose: () => void;
  /** Element id to focus after a successful submit closes the dialog (the opener may be gone). */
  focusOnClose?: string | null;
};

/** An action that needs a written reason (return, reject, override). Never closes on a backdrop click. */
export function ReasonDialog({ open, title, children, label, hint, confirm, variant = 'primary', validate, onSubmit, onClose, focusOnClose }: Props) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const close = () => {
    setReason('');
    setError(null);
    setAlert(null);
    onClose();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const err = validate(reason);
    setError(err);
    if (err) return document.getElementById('reason-text')?.focus();
    setBusy(true);
    setAlert(null);
    const failed = await onSubmit(reason.trim());
    setBusy(false);
    if (failed) setAlert(failed);
    else close();
  };

  return (
    <Dialog open={open} title={title} onClose={close} focusOnClose={focusOnClose}>
      <form onSubmit={(e) => void submit(e)} noValidate>
        {children}
        <Field id="reason-text" label={label} hint={hint} error={error}>
          {(a) => <textarea {...a} className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />}
        </Field>
        <FormAlert message={alert} />
        <div className="dialog__actions">
          <Button onClick={close}>Not now</Button>
          <Button type="submit" variant={variant} busy={busy}>
            {confirm}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
