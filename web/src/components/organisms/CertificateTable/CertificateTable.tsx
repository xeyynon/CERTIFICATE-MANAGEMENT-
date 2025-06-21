import type { Certificate } from '../../../api/batches';
import { formatDate, verifyLink } from '../../../lib/format';
import { Button } from '../../atoms/Button/Button';
import { StatusMark } from '../../atoms/StatusMark/StatusMark';
import { CopyButton } from '../../molecules/CopyButton/CopyButton';
import './CertificateTable.css';

type Props = {
  certificates: Certificate[];
  /** Show event and role (the search page); a run's page leaves them out. */
  showEvent?: boolean;
  origin: string;
  /** Per-certificate note after a resend ("E-mail queued" or why not). */
  notes: Record<string, string>;
  resending: string | null;
  onResend: (c: Certificate) => void;
  onRevoke: (c: Certificate) => void;
  /** False for approvers: they view and copy links only. */
  canAct?: boolean;
};

export function CertificateTable({ certificates, showEvent = false, origin, notes, resending, onResend, onRevoke, canAct = true }: Props) {
  return (
    <div className="table-wrap">
      <table className="table table--stack certs">
        <thead>
          <tr>
            <th scope="col">Recipient</th>
            {showEvent && <th scope="col">Event and role</th>}
            <th scope="col">Status</th>
            <th scope="col">Issued</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {certificates.map((c) => (
            <tr key={c.id} data-cert={c.id}>
              <td className="table__wrap" data-label="Recipient">
                <span className="certs__name">{c.holderName}</span>
                {(c.email || c.externalId) && <span className="certs__meta num">{[c.email, c.externalId && `ID ${c.externalId}`].filter(Boolean).join(' · ')}</span>}
              </td>
              {showEvent && (
                <td className="table__wrap" data-label="Event">
                  <span className="certs__name">{c.role ?? '—'}</span>
                  <span className="certs__meta">{c.eventName ?? '—'}</span>
                </td>
              )}
              <td data-label="Status">
                <StatusMark code={c.status} />
                {c.status === 'REVOKED' && c.revokeReason && <span className="certs__meta">Reason: {c.revokeReason}</span>}
              </td>
              <td className="num" data-label="Issued">
                {formatDate(c.issuedAt)}
              </td>
              <td data-label="Actions">
                <div className="certs__actions">
                  <CopyButton text={verifyLink(origin, c.publicId)} label="Copy verify link" />
                  {c.status === 'VALID' && canAct && (
                    <>
                      <Button
                        variant="quiet"
                        busy={resending === c.id}
                        disabled={!c.email}
                        title={c.email ? undefined : 'No e-mail address in the sheet for this recipient'}
                        onClick={() => onResend(c)}
                      >
                        Resend e-mail
                      </Button>
                      <Button variant="quiet" className="certs__revoke" onClick={() => onRevoke(c)}>
                        Revoke
                      </Button>
                    </>
                  )}
                </div>
                {!c.email && c.status === 'VALID' && canAct && <span className="certs__meta">No e-mail address: share the verify link instead.</span>}
                {notes[c.id] && (
                  <span className="certs__meta" role="status">
                    {notes[c.id]}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
