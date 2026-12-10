import type { Recipient } from '../../../api/batches';
import { orDash } from '../../../lib/format';
import { Icon } from '../../atoms/Icon/Icon';
import '../../atoms/StatusMark/StatusMark.css';

/** Recipients as uploaded, in sheet order. The Rules column appears only when the run was checked against a rule set. */
export function RecipientTable({ recipients, checked }: { recipients: Recipient[]; checked: boolean }) {
  // `eligible` defaults to true even when no rules exist, so the run's rule set decides.
  const rules = checked;
  return (
    <div className="table-wrap">
      <table className="table table--stack">
        <thead>
          <tr>
            <th scope="col">Row</th>
            <th scope="col">ID</th>
            <th scope="col">Name</th>
            <th scope="col">E-mail</th>
            {rules && <th scope="col">Rules</th>}
          </tr>
        </thead>
        <tbody>
          {recipients.map((r) => (
            <tr key={r.id}>
              <td className="num" data-label="Row">
                {r.rowNumber}
              </td>
              <td className="num table__wrap" data-label="ID">
                {r.externalId ?? '—'}
              </td>
              <td className="table__wrap" data-label="Name">
                {r.fullName}
              </td>
              <td className="table__wrap" data-label="E-mail">
                {r.email ? orDash(r.email) : 'No e-mail: certificate by link only'}
              </td>
              {rules && (
                <td className="table__wrap" data-label="Rules">
                  {r.eligible !== false ? (
                    <span className="status status--muted">Meets them</span>
                  ) : r.overrideReason ? (
                    <span className="status status--normal">Issued anyway</span>
                  ) : (
                    <span className="status status--normal">
                      <Icon name="warning" />
                      Not eligible
                    </span>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
