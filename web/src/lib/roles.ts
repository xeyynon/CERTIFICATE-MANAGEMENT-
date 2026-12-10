// Who may do what (CONTRACT.md Phase 2 "Permissions"). The server decides; the screens use this only to
// hide or disable actions and to say why (UI-09: a missing action is a disabled control that says why).

export const MEMBER_ROLES = ['owner', 'issuer', 'approver'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export type Gate = { ok: true } | { ok: false; reason: string };
export const ALLOWED: Gate = { ok: true };
const no = (reason: string): Gate => ({ ok: false, reason });

export type Action = 'members' | 'policy' | 'developers' | 'profile' | 'branding' | 'issue' | 'approve';

/** The plain reason shown beside a disabled or missing action, per action. */
const REASONS: Record<Action, string> = {
  members: 'Only owners can manage members',
  policy: 'Only owners can change the approval rule',
  developers: 'Only owners can manage API keys and webhooks',
  profile: 'Only owners can edit the organisation profile',
  branding: 'Only owners can change the logo and colour',
  issue: 'Approvers review runs; an owner or issuer creates, edits and issues them',
  approve: 'Only owners and approvers can approve, return or reject a run',
};

const WHO: Record<Action, readonly MemberRole[]> = {
  members: ['owner'],
  policy: ['owner'],
  developers: ['owner'],
  profile: ['owner'],
  branding: ['owner'],
  issue: ['owner', 'issuer'],
  approve: ['owner', 'approver'],
};

export function can(role: MemberRole | null | undefined, action: Action): Gate {
  if (!role) return no('You are not a member of this organisation');
  return WHO[action].includes(role) ? ALLOWED : no(REASONS[action]);
}

export const ROLE_WORDS: Record<MemberRole, { word: string; does: string }> = {
  owner: { word: 'Owner', does: 'Everything, including members, the approval rule, API keys and webhooks' },
  issuer: { word: 'Issuer', does: 'Creates events, templates and runs; issues, revokes and resends certificates' },
  approver: { word: 'Approver', does: "Approves, returns or rejects runs before they are issued; can't issue" },
};

export const roleWord = (r: string | null | undefined) => (r && r in ROLE_WORDS ? ROLE_WORDS[r as MemberRole].word : (r ?? '—'));

type MemberLike = { userId: string; role: MemberRole };

/** The last owner can't be demoted or removed (there is always at least one owner). */
export function lastOwnerGate(members: readonly MemberLike[], userId: string): Gate {
  const m = members.find((x) => x.userId === userId);
  if (m?.role !== 'owner') return ALLOWED;
  return members.filter((x) => x.role === 'owner').length > 1 ? ALLOWED : no('The only owner. Make someone else an owner first.');
}

/**
 * Whether the approval rule can be met. The creator never approves their own run, so n approvals need
 * at least n owners or approvers who did not create it. Issuers create runs; an owner may too.
 */
export function approverShortfall(members: readonly MemberLike[], required: number): string | null {
  if (required === 0) return null;
  const approvers = members.filter((m) => m.role === 'owner' || m.role === 'approver').length;
  if (approvers >= required + 1) return null;
  if (approvers >= required)
    return `${approvers} ${approvers === 1 ? 'person' : 'people'} can approve. That is enough for runs an issuer creates, but not for runs one of them creates, since no one approves their own run.`;
  return `Only ${approvers} ${approvers === 1 ? 'person' : 'people'} can approve, and each run needs ${required}. Invite approvers or change roles first, or runs will wait for good.`;
}
