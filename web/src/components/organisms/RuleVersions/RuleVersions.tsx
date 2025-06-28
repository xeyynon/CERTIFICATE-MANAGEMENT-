import type { RuleSet } from '../../../api/rules';
import { formatDateTime } from '../../../lib/format';
import { describeRule } from '../../../lib/rules';
import { Button } from '../../atoms/Button/Button';

type Props = { versions: RuleSet[]; current: number | null; onUse: ((v: RuleSet) => void) | null };

/** Every saved version, newest first. A version used by a run never changes; "Copy into the editor" starts a new one. */
export function RuleVersions({ versions, current, onUse }: Props) {
  if (versions.length === 0) return <p className="rules__none">No versions yet. Saving the rules creates version 1.</p>;
  return (
    <div className="table-wrap">
      <table className="table table--stack">
        <thead>
          <tr>
            <th scope="col">Version</th>
            <th scope="col">Rules</th>
            <th scope="col">Saved</th>
            {onUse && (
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {versions.map((v) => (
            <tr key={v.version ?? 0}>
              <td className="num" data-label="Version">
                {v.version}
                {v.version === current && ' (current)'}
              </td>
              <td className="table__wrap" data-label="Rules">
                {v.rules.length ? v.rules.map(describeRule).join('; ') : 'No rules'}
              </td>
              <td className="num" data-label="Saved">
                {formatDateTime(v.createdAt)}
                {v.createdByName ? ` by ${v.createdByName}` : ''}
              </td>
              {onUse && (
                <td>
                  {v.version !== current && (
                    <Button variant="quiet" aria-label={`Copy version ${v.version} into the editor`} onClick={() => onUse(v)}>
                      Copy into the editor
                    </Button>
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
