// Revoke and resend for a certificate list (run page and Certificates search), with the per-row notes
// and the focus move after a row loses its Revoke button (ui-ux.md UI-78).
import { useEffect, useState } from 'react';
import { resendCertificate, revokeCertificate, type Certificate } from '../api/batches';
import { errorSentence } from '../lib/errors';
import { useSession } from './useSession';

const RESEND_REFUSED: Record<string, string> = {
  NOT_VALID: 'Not sent: this certificate is no longer valid.',
  NO_EMAIL: 'Not sent: there is no e-mail address for this recipient.',
  DELIVERY_IN_PROGRESS: 'Not sent: an e-mail for this certificate is already on its way.',
  RATE_LIMITED: 'Not sent: too many resends in the last hour. Try again later.',
};

export function useCertificateActions(onRevoked: (c: Certificate) => void) {
  const { expire } = useSession();
  const [revoking, setRevoking] = useState<Certificate | null>(null);
  const [resending, setResending] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [focusCert, setFocusCert] = useState<string | null>(null);
  const note = (id: string, text: string) => setNotes((n) => ({ ...n, [id]: text }));

  // Once the dialog has closed, focus the revoked row's copy-link button.
  useEffect(() => {
    if (revoking || !focusCert) return;
    document.querySelector<HTMLButtonElement>(`[data-cert="${CSS.escape(focusCert)}"] .copy button`)?.focus();
    setFocusCert(null);
  }, [revoking, focusCert]);

  const revoke = async (c: Certificate, reason: string): Promise<string | null> => {
    const r = await revokeCertificate(c.id, reason);
    if (r.ok) {
      onRevoked(r.data);
      note(c.id, 'Revoked.');
      setFocusCert(c.id);
      return null;
    }
    if (r.error.status === 401) {
      expire();
      return null;
    }
    if (r.error.status === 409) return 'This certificate is no longer valid (already revoked or replaced). Close this and reload the list.';
    return `Couldn't revoke. ${errorSentence(r.error)}`;
  };

  const resend = async (c: Certificate) => {
    setResending(c.id);
    const r = await resendCertificate(c.id);
    setResending(null);
    if (r.ok) note(c.id, 'E-mail queued.');
    else if (r.error.status === 401) expire();
    else note(c.id, RESEND_REFUSED[r.error.code] ?? `Not sent. ${errorSentence(r.error)}`);
  };

  return { revoking, setRevoking, resending, notes, revoke, resend };
}
