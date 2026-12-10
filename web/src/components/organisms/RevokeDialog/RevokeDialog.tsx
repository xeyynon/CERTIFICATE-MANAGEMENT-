import { useState, type FormEvent } from 'react';
import type { Certificate } from '../../../api/batches';
import { REVOKE_REASON_MIN, revokeReasonError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { Dialog } from '../../molecules/Dialog/Dialog';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';

type Props = {
  certificate: Certificate | null;
  onClose: () => void;
  /** Resolves to an error sentence, or null when revoked. */
  onRevoke: (c: Certificate, reason: string) => Promise<string | null>;
};

/** Revoking can't be undone, so it is confirmed with its consequence and a reason (ui-visual.md UI-56). */
export function RevokeDialog({ certificate, onClose, onRevoke }: Props) {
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
    if (!certificate || busy) return;
    const err = revokeReasonError(reason);
    setError(err);
    if (err) {
      document.getElementById('revoke-reason')?.focus();
      return;
    }
    setBusy(true);
    const failed = await onRevoke(certificate, reason.trim());
    setBusy(false);
    if (failed) setAlert(failed);
    else close();
  };

  return (
    <Dialog open={certificate !== null} title="Revoke this certificate?" onClose={close}>
      {certificate && (
        <form onSubmit={(e) => void submit(e)} noValidate>
          <p>
            The certificate for <strong>{certificate.holderName}</strong> will show as revoked to anyone who checks it. This can't be undone; to
            correct a certificate, issue a new one.
          </p>
          <Field id="revoke-reason" label="Reason" hint={`At least ${REVOKE_REASON_MIN} characters. Kept in your records; not shown on the public page.`} error={error}>
            {(a) => <textarea {...a} className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />}
          </Field>
          <FormAlert message={alert} />
          <div className="dialog__actions">
            <Button onClick={close}>Keep certificate</Button>
            <Button type="submit" variant="danger" busy={busy}>
              Revoke certificate
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
