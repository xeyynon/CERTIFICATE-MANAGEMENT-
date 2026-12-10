// What the run page offers for a run's state, the viewer's role and the votes so far (CONTRACT.md
// Phase 2 "P1 Approvals"). Pure, so every branch is tested; the server enforces the same rules.
import type { BatchStatus } from './polling';
import { ALLOWED, can, type Gate, type MemberRole } from './roles';

export type Decision = 'APPROVE' | 'RETURN' | 'REJECT';
export type Vote = { userId: string; name: string | null; decision: string; reason: string | null; at: string; round?: number };
/** GET /api/batches/:id/approvals (P1): votes of every round, oldest first; `round` is the current one. */
export type Approvals = {
  status: string;
  approvalsRequired: number;
  round: number;
  submittedAt: string | null;
  submittedBy: string | null;
  votes: Vote[];
};

/** The current round's votes: a run submitted again after a return starts counting afresh. */
export const currentVotes = (a: Pick<Approvals, 'round' | 'votes'>): Vote[] => a.votes.filter((v) => v.round === undefined || v.round === a.round);

/** Runs that have not started issuing (the wizard or the approval flow still own them). */
export const PRE_ISSUE: readonly BatchStatus[] = ['READY', 'PENDING_APPROVAL', 'APPROVED', 'RETURNED', 'REJECTED'];
export const isPreIssue = (s: BatchStatus) => PRE_ISSUE.includes(s);

/** Reads a vote's decision whatever its case or tense ("approve", "APPROVED"); unknown → null. */
export function decisionOf(raw: string): Decision | null {
  const d = raw.trim().toUpperCase();
  if (d.startsWith('APPROV')) return 'APPROVE';
  if (d.startsWith('RETURN')) return 'RETURN';
  if (d.startsWith('REJECT')) return 'REJECT';
  return null;
}

export const DECISION_WORDS: Record<Decision, string> = { APPROVE: 'Approved', RETURN: 'Returned', REJECT: 'Rejected' };

export function approvalCount(votes: readonly Vote[]): number {
  return new Set(votes.filter((v) => decisionOf(v.decision) === 'APPROVE').map((v) => v.userId)).size;
}

/** "1 of 2 approvals" (the run's own number, copied at submit time). */
export function approvalText(votes: readonly Vote[], required: number): string {
  return `${approvalCount(votes)} of ${required} ${required === 1 ? 'approval' : 'approvals'}`;
}

/** The newest return or reject, which closes the stage and carries the reason to show. */
export function closingVote(votes: readonly Vote[]): Vote | null {
  const closing = votes.filter((v) => {
    const d = decisionOf(v.decision);
    return d === 'RETURN' || d === 'REJECT';
  });
  return closing.toSorted((a, b) => b.at.localeCompare(a.at))[0] ?? null;
}

export type RunLike = { status: BatchStatus; createdBy?: string | null; approvalsRequired?: number | null };
export type Viewer = { userId: string; role: MemberRole | null | undefined; policy: number | null | undefined };

/** null = the state doesn't offer it (not shown); a Gate = shown, enabled or disabled with its reason. */
export type RunActions = { submit: Gate | null; issue: Gate | null; decide: Gate | null; edit: Gate | null };

export function runActions(run: RunLike, viewer: Viewer, votes: readonly Vote[]): RunActions {
  const issuer = can(viewer.role, 'issue');
  const out: RunActions = { submit: null, issue: null, decide: null, edit: null };
  switch (run.status) {
    case 'READY':
      // The policy as it is now decides: 0 = issue directly, otherwise submit for approval first.
      if ((viewer.policy ?? 0) > 0) out.submit = issuer;
      else out.issue = issuer;
      out.edit = issuer;
      break;
    case 'RETURNED':
      out.edit = issuer;
      out.submit = issuer;
      break;
    case 'APPROVED':
    case 'FAILED':
      out.issue = issuer;
      break;
    case 'PENDING_APPROVAL': {
      const approver = can(viewer.role, 'approve');
      const mine = votes.find((v) => v.userId === viewer.userId);
      if (!approver.ok) out.decide = approver;
      else if (run.createdBy && run.createdBy === viewer.userId) out.decide = { ok: false, reason: 'You created this run, so someone else must approve it' };
      else if (mine) {
        const d = decisionOf(mine.decision);
        out.decide = { ok: false, reason: `You already ${d ? DECISION_WORDS[d].toLowerCase() : 'voted on'} this run; each person votes once` };
      }
      else out.decide = ALLOWED;
      break;
    }
    default:
      break; // ISSUING, ISSUED, REJECTED: nothing to do here
  }
  return out;
}

/** Return and reject reasons: 3-500 characters (the server checks the same). */
export const DECISION_REASON_MIN = 3;
export const DECISION_REASON_MAX = 500;
export function decisionReasonError(reason: string): string | null {
  const n = reason.trim().length;
  if (n < DECISION_REASON_MIN) return `Write a reason of at least ${DECISION_REASON_MIN} characters; the issuer sees it`;
  return n > DECISION_REASON_MAX ? `Keep the reason to ${DECISION_REASON_MAX} characters` : null;
}
