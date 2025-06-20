import { Link } from 'react-router';
import type { RunDetail } from '../../../api/batches';
import { approvalText, closingVote, type RunActions, type Vote } from '../../../lib/approvals';
import { formatDateTime, plural } from '../../../lib/format';
import { toIssue, type BatchStatus, type Progress } from '../../../lib/polling';
import { StatusMark } from '../../atoms/StatusMark/StatusMark';
import { GatedButton } from '../../molecules/GatedButton/GatedButton';
import { VoteList } from '../VoteList/VoteList';
import '../IssuePanel/IssuePanel.css';

type Props = {
  run: RunDetail;
  status: BatchStatus;
  progress: Progress | null;
  /** The current round's votes. */
  votes: Vote[] | null;
  /** Every round's votes (the reason of a return or reject). */
  allVotes: Vote[] | null;
  required: number | null;
  submittedAt: string | null;
  actions: RunActions;
  policy: number | undefined;
  busy: string | null;
  on: { submit: () => void; issue: () => void; approve: () => void; return: () => void; reject: () => void; edit: () => void };
};

/** A run before issuing: draft, waiting for approval, approved, returned or rejected, with what can be done next. */
export function ApprovalPanel({ run, status, progress, votes, allVotes, required: requiredRun, submittedAt, actions, policy, busy, on }: Props) {
  const people = progress ? toIssue(progress) : run.recipientCount;
  const ineligible = progress?.ineligible ?? 0;
  const required = requiredRun ?? run.approvalsRequired ?? policy ?? 0;
  const closing = allVotes ? closingVote(allVotes) : null;
  const certs = plural(people, 'certificate', 'certificates');
  return (
    <section className="issue" aria-labelledby="issue-title">
      <div className="issue__head">
        <h2 id="issue-title" className="issue__h2" tabIndex={-1}>
          Status
        </h2>
        <StatusMark code={status === 'READY' ? 'DRAFT' : status} />
      </div>
      <p className="issue__text num">
        {status === 'REJECTED'
          ? `No certificates: the ${plural(run.recipientCount, 'person', 'people')} in this run get none.`
          : `${plural(people, 'person gets', 'people get')} a certificate when it is issued${ineligible > 0 ? `; ${plural(ineligible, 'person does', 'people do')} not meet the event's rules (listed below)` : ''}.`}
      </p>

      {status === 'READY' && (
        <p className="issue__note">
          {(policy ?? 0) > 0
            ? `Runs here need ${plural(policy ?? 0, 'approval', 'approvals')} before issuing. Submit it, and an owner or approver who didn't create it decides.`
            : 'No approval is needed here. Check the first certificate, then issue.'}{' '}
          <Link to={`/issue?run=${encodeURIComponent(run.id)}`}>See the first certificate</Link>
        </p>
      )}
      {status === 'RETURNED' && (
        <p className="issue__text">
          <strong>Returned:</strong> {closing?.reason ?? 'no reason was recorded'}
          {closing && <span className="issue__note"> ({closing.name ?? 'a member'}, {formatDateTime(closing.at)})</span>}
        </p>
      )}
      {status === 'REJECTED' && (
        <>
          <p className="issue__text">
            <strong>Rejected:</strong> {closing?.reason ?? 'no reason was recorded'}
            {closing && <span className="issue__note"> ({closing.name ?? 'a member'}, {formatDateTime(closing.at)})</span>}
          </p>
          <p className="issue__note">A rejected run is closed and can't be issued. To issue to these people, start a new run.</p>
        </>
      )}
      {(status === 'PENDING_APPROVAL' || status === 'APPROVED') && (
        <p className="issue__text num">
          {approvalText(votes ?? [], required)}
          {(submittedAt ?? run.submittedAt) && <span className="issue__note"> · submitted {formatDateTime(submittedAt ?? run.submittedAt)}</span>}
        </p>
      )}
      {(status === 'PENDING_APPROVAL' || status === 'APPROVED') && votes && votes.length > 0 && <VoteList votes={votes} />}

      <div className="issue__actions">
        {actions.decide && (
          <>
            <GatedButton gate={actions.decide} variant="primary" busy={busy === 'approve'} onClick={on.approve}>
              Approve
            </GatedButton>
            {actions.decide.ok && (
              <>
                <GatedButton gate={actions.decide} onClick={on.return}>
                  Return for changes
                </GatedButton>
                <GatedButton gate={actions.decide} variant="quiet" onClick={on.reject}>
                  Reject
                </GatedButton>
              </>
            )}
          </>
        )}
        {actions.submit && (
          <GatedButton gate={actions.submit} variant="primary" busy={busy === 'submit'} onClick={on.submit}>
            {status === 'RETURNED' ? 'Submit again for approval' : 'Submit for approval'}
          </GatedButton>
        )}
        {actions.issue && (
          <GatedButton gate={actions.issue} variant="primary" className="issue__go" onClick={on.issue}>
            Issue {certs}
          </GatedButton>
        )}
        {actions.edit?.ok && (
          <GatedButton gate={actions.edit} onClick={on.edit}>
            Edit name and e-mail
          </GatedButton>
        )}
      </div>
    </section>
  );
}
