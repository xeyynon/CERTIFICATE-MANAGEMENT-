// The signed-in user's place in the active organisation: role, id and the approval rule. Screens use it
// to hide or disable actions with a reason (lib/roles.ts); the server enforces the same rules.
import { can, type Action, type Gate, type MemberRole } from '../lib/roles';
import { useSession } from './useSession';

export type Member = { userId: string; role: MemberRole | null; policy: number | undefined; orgName: string; can: (a: Action) => Gate };

export function useMember(): Member {
  const { session } = useSession();
  const me = session.state === 'signed-in' ? session.me : null;
  const role = me?.organisation?.memberRole ?? null;
  return {
    userId: me?.user.id ?? '',
    role,
    policy: me?.organisation?.approvalsRequired,
    orgName: me?.organisation?.name ?? '',
    can: (a) => can(role, a),
  };
}
