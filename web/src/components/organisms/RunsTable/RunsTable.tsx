import { Link } from 'react-router';
import type { Run } from '../../../api/batches';
import { formatDate } from '../../../lib/format';
import { StatusMark } from '../../atoms/StatusMark/StatusMark';

/** Issue runs. A READY run is a draft: its link goes back to the wizard's review step. */
export function RunsTable({ runs, eventNames }: { runs: Run[]; eventNames?: Map<string, string> }) {
  return (
    <div className="table-wrap">
      <table className="table table--stack">
        <thead>
          <tr>
            <th scope="col">Run</th>
            {eventNames && <th scope="col">Event</th>}
            <th scope="col">Role</th>
            <th scope="col">Status</th>
            <th scope="col">Recipients</th>
            <th scope="col">Created</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id}>
              <td className="table__wrap" data-label="Run">
                <Link to={r.status === 'READY' ? `/issue?run=${encodeURIComponent(r.id)}` : `/runs/${encodeURIComponent(r.id)}`}>{r.name}</Link>
              </td>
              {eventNames && (
                <td className="table__wrap" data-label="Event">
                  {eventNames.get(r.eventId) ?? '—'}
                </td>
              )}
              <td className="table__wrap" data-label="Role">
                {r.role}
              </td>
              <td data-label="Status">
                <StatusMark code={r.status === 'READY' ? 'DRAFT' : r.status} />
              </td>
              <td className="num" data-label="Recipients">
                {r.rowCount}
              </td>
              <td className="num" data-label="Created">
                {formatDate(r.createdAt)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
