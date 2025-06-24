import type { Recipient } from '../../../api/batches';
import type { Gate } from '../../../lib/roles';
import { GatedButton } from '../../molecules/GatedButton/GatedButton';

type Props = { recipients: Recipient[]; gate: Gate | null; onOverride: (r: Recipient) => void };

/**
 * People who don't meet the event's rules, each with the reasons in words. Ineligible rows are not
 * errors: the run saves, and an owner or issuer may issue to someone anyway, with a reason.
 * `gate` null = overriding is over (the run was issued or closed).
 */
export function IneligibleTable({ recipients, gate, onOverride }: Props) {
  return (
    <div className="table-wrap">
      <table className="table table--stack">
        <thead>
          <tr>
            <th scope="col">Row</th>
            <th scope="col">Name</th>
            <th scope="col">Why</th>
            <th scope="col">Decision</th>
          </tr>
        </thead>
        <tbody>
          {recipients.map((r) => (
            <tr key={r.id}>
              <td className="num" data-label="Row">
                {r.rowNumber}
              </td>
              <td className="table__wrap" data-label="Name">
                {r.fullName}
              </td>
              <td className="table__wrap" data-label="Why">
                {r.ineligibleReasons?.length ? r.ineligibleReasons.join('; ') : 'No reason was recorded'}
              </td>
              <td className="table__wrap" data-label="Decision">
                {r.overrideReason ? (
                  <>Issued anyway: "{r.overrideReason}"</>
                ) : gate ? (
                  <GatedButton gate={gate} variant="quiet" aria-label={`Issue to ${r.fullName} anyway`} onClick={() => onOverride(r)}>
                    Issue anyway…
                  </GatedButton>
                ) : (
                  'Not issued'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
