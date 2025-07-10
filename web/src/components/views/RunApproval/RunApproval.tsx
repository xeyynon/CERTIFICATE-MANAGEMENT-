import { useState } from 'react';
import { approveRun, listVotes, rejectRun, returnRun, submitRun, updateRun, type RunDetail } from '../../../api/batches';
import type { ApiError } from '../../../api/client';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { useSession } from '../../../hooks/useSession';
import { currentVotes, decisionReasonError, runActions } from '../../../lib/approvals';
import { errorSentence } from '../../../lib/errors';
import { plural } from '../../../lib/format';
import { toIssue, type BatchStatus, type Progress } from '../../../lib/polling';
import { ConfirmDialog } from '../../molecules/ConfirmDialog/ConfirmDialog';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { ApprovalPanel } from '../../organisms/ApprovalPanel/ApprovalPanel';
import { EditRunDialog } from '../../organisms/EditRunDialog/EditRunDialog';
import { ReasonDialog } from '../../organisms/ReasonDialog/ReasonDialog';

type Props = { run: RunDetail; status: BatchStatus; progress: Progress | null; onChanged: () => void; onIssue: () => void };

const CONFLICT: Record<string, string> = {
  OWN_RUN: "You created this run, so someone else must approve it.",
  ALREADY_VOTED: 'You already voted on this run.',
  APPROVALS_OFF: 'Approvals are now off for this organisation: the run can be issued directly.',
};

/** The run page before issuing: submit, approve / return / reject with a reason, edit, issue. */
export function RunApproval({ run, status, progress, onChanged, onIssue }: Props) {
  const me = useMember();
  const { expire, refresh: refreshSession } = useSession();
  const votes = useLoad(`votes:${run.id}:${status}`, (s) => listVotes(run.id, s));
  const [busy, setBusy] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'approve' | 'return' | 'reject' | 'edit' | null>(null);
  // After a decision the buttons change, so a closing dialog sends focus to the Status heading (UI-78).
  const [focusAfter, setFocusAfter] = useState<string | null>(null);
  const open = (d: typeof dialog) => {
    setFocusAfter(null);
    setDialog(d);
  };
  const approvals = votes.result.state === 'ok' ? votes.result.data : null;
  const list = approvals ? currentVotes(approvals) : null;
  const actions = runActions(run, { userId: me.userId, role: me.role, policy: me.policy }, list ?? []);

  const failure = (what: string, e: ApiError): string | null => {
    if (e.status === 401) {
      expire();
      return null;
    }
    if (CONFLICT[e.code]) return CONFLICT[e.code]!;
    if (e.status === 409) return 'The run changed meanwhile; the page now shows its latest state.';
    return `Couldn't ${what}. ${errorSentence(e)}`;
  };
  const done = (focusStatus = true) => {
    onChanged();
    votes.refresh();
    if (focusStatus) requestAnimationFrame(() => document.getElementById('issue-title')?.focus());
  };

  const submit = async () => {
    setBusy('submit');
    setAlert(null);
    const r = await submitRun(run.id);
    setBusy(null);
    if (r.ok) return done();
    if (r.error.code === 'APPROVALS_OFF') void refreshSession();
    setAlert(failure('submit the run', r.error));
    if (r.error.status === 409) onChanged();
  };
  const approve = async () => {
    setBusy('approve');
    const r = await approveRun(run.id);
    setBusy(null);
    if (r.ok) {
      setFocusAfter('issue-title');
      setDialog(null);
      return done();
    }
    setAlert(failure('approve the run', r.error));
    setDialog(null);
    if (r.error.status === 409) done(false);
  };
  const decide = (fn: typeof returnRun, what: string) => async (reason: string) => {
    const r = await fn(run.id, reason);
    if (r.ok) {
      setFocusAfter('issue-title');
      done();
      return null;
    }
    if (r.error.status === 409) done(false);
    return failure(what, r.error);
  };

  const people = plural(progress ? toIssue(progress) : run.recipientCount, 'certificate', 'certificates');
  return (
    <>
      <ApprovalPanel
        run={run}
        status={status}
        progress={progress}
        votes={list}
        allVotes={approvals?.votes ?? null}
        required={approvals?.approvalsRequired ?? null}
        submittedAt={approvals?.submittedAt ?? null}
        actions={actions}
        policy={me.policy}
        busy={busy}
        on={{ submit: () => void submit(), issue: onIssue, approve: () => open('approve'), return: () => open('return'), reject: () => open('reject'), edit: () => open('edit') }}
      />
      {votes.result.state === 'error' && <FormAlert message={`Couldn't load the votes. ${errorSentence(votes.result.error)}`} />}
      <FormAlert message={alert} />

      <ConfirmDialog open={dialog === 'approve'} title="Approve this run?" confirm="Approve" busy={busy === 'approve'} error={null} onConfirm={() => void approve()} onClose={() => setDialog(null)} focusOnClose={focusAfter}>
        <p>
          {run.name}: {people}. When it has all the approvals it needs, an owner or issuer can issue it. Your approval can't be taken back.
        </p>
      </ConfirmDialog>
      <ReasonDialog
        open={dialog === 'return'}
        title="Return the run for changes?"
        label="What needs to change"
        hint="3 to 500 characters. The issuer sees it on the run."
        confirm="Return for changes"
        validate={decisionReasonError}
        onSubmit={decide(returnRun, 'return the run')}
        onClose={() => setDialog(null)}
        focusOnClose={focusAfter}
      >
        <p>The issuer can edit the run and submit it again; approvals are then counted afresh.</p>
      </ReasonDialog>
      <ReasonDialog
        open={dialog === 'reject'}
        title="Reject the run?"
        label="Why it is rejected"
        hint="3 to 500 characters. The issuer sees it on the run."
        confirm="Reject the run"
        variant="danger"
        validate={decisionReasonError}
        onSubmit={decide(rejectRun, 'reject the run')}
        onClose={() => setDialog(null)}
        focusOnClose={focusAfter}
      >
        <p>Rejecting is final: this run can never be issued. To change something instead, return it.</p>
      </ReasonDialog>
      <EditRunDialog
        run={dialog === 'edit' ? run : null}
        onClose={() => setDialog(null)}
        onSave={async (e) => {
          const r = await updateRun(run.id, e);
          if (r.ok) {
            setDialog(null);
            done();
            return null;
          }
          return failure('save the run', r.error);
        }}
      />
    </>
  );
}
