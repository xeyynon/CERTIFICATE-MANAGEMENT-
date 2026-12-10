import type { Member } from '../../../api/team';
import { formatDate, orDash } from '../../../lib/format';
import { lastOwnerGate, roleWord } from '../../../lib/roles';
import { GatedButton } from '../../molecules/GatedButton/GatedButton';

type Props = { members: Member[]; meId: string; onChangeRole: (m: Member) => void; onRemove: (m: Member) => void };

/** The organisation's members. The only owner can't be demoted or removed; the row says why. */
export function MemberTable({ members, meId, onChangeRole, onRemove }: Props) {
  return (
    <div className="table-wrap">
      <table className="table table--stack">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">E-mail</th>
            <th scope="col">Role</th>
            <th scope="col">Joined</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {members.map((m) => {
            const gate = lastOwnerGate(members, m.userId);
            const who = m.name ?? m.email ?? 'this member';
            return (
              <tr key={m.userId}>
                <td className="table__wrap" data-label="Name">
                  {orDash(m.name)}
                  {m.userId === meId && ' (you)'}
                </td>
                <td className="table__wrap" data-label="E-mail">
                  {orDash(m.email)}
                </td>
                <td data-label="Role">{roleWord(m.role)}</td>
                <td className="num" data-label="Joined">
                  {formatDate(m.joinedAt)}
                </td>
                <td>
                  <div className="sett__actions">
                    <GatedButton gate={gate} variant="quiet" aria-label={`Change role of ${who}`} onClick={() => onChangeRole(m)}>
                      Change role
                    </GatedButton>
                    {gate.ok && (
                      <GatedButton gate={gate} variant="quiet" aria-label={`Remove ${who}`} onClick={() => onRemove(m)}>
                        Remove
                      </GatedButton>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
