import { Link } from 'react-router';
import { listRuns, listVotes, type Run } from '../../../api/batches';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { approvalText, currentVotes } from '../../../lib/approvals';
import { formatDateTime, plural } from '../../../lib/format';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import './ApprovalQueue.css';

// shortcut: checks the 10 newest pending runs (one votes request each); upgrade when GET /batches can filter
// by "waiting for this user's vote" on the server.
const SHOWN = 10;

/**
 * Home for owners and approvers: runs waiting for their vote. Runs they created and runs they already
 * voted on are left out (each run's votes are read; at most 10 runs are checked, and the list says so).
 */
export function ApprovalQueue() {
  const me = useMember();
  const queue = useLoad(`approval-queue:${me.userId}`, async (signal) => {
    const r = await listRuns(null, signal, undefined, 'PENDING_APPROVAL');
    if (!r.ok) return r;
    // The status filter is asked of the server and applied here too.
    const pending = r.data.items.filter((b) => b.status === 'PENDING_APPROVAL' && b.createdBy !== me.userId);
    const checked = pending.slice(0, SHOWN);
    const withVotes = await Promise.all(checked.map(async (b) => ({ run: b, votes: await listVotes(b.id, signal) })));
    const open = withVotes.filter((x) => !x.votes.ok || !currentVotes(x.votes.data).some((v) => v.userId === me.userId));
    return { ok: true as const, data: { open, more: pending.length > SHOWN || !!r.data.nextCursor } };
  });

  if (queue.result.state === 'loading') return null; // the rest of Home carries its own loading line
  if (queue.result.state === 'error') return <ErrorBlock what="the runs waiting for approval" error={queue.result.error} onRetry={queue.retry} />;
  const { open, more } = queue.result.data;
  if (open.length === 0 && me.role !== 'approver') return null;
  return (
    <section className="queue" aria-labelledby="queue-title">
      <h2 id="queue-title" className="queue__h2">
        {open.length === 0 ? 'Nothing is waiting for your approval' : `Waiting for your approval: ${open.length}`}
      </h2>
      {open.length === 0 ? (
        <p className="queue__note">When an issuer submits a run, it appears here. Runs you created go to someone else.</p>
      ) : (
        <ul className="queue__list">
          {open.map(({ run, votes }) => (
            <li key={run.id} className="queue__item">
              <Link to={`/runs/${encodeURIComponent(run.id)}`}>{run.name}</Link>
              <span className="queue__note num">{meta(run, votes.ok ? approvalText(currentVotes(votes.data), votes.data.approvalsRequired) : null)}</span>
            </li>
          ))}
        </ul>
      )}
      {more && <p className="queue__note">Only the {SHOWN} newest submitted runs are checked here; the rest are in Issue runs below.</p>}
    </section>
  );
}

function meta(run: Run, count: string | null): string {
  return [run.eventName ?? null, run.role, plural(run.rowCount, 'person', 'people'), count, run.submittedAt ? `submitted ${formatDateTime(run.submittedAt)}` : null]
    .filter(Boolean)
    .join(' · ');
}
