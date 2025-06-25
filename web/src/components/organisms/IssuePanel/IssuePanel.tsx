import type { ApiError } from '../../../api/client';
import { errorSentence } from '../../../lib/errors';
import { plural } from '../../../lib/format';
import { doneCount, progressText, type Progress } from '../../../lib/polling';
import type { Gate } from '../../../lib/roles';
import { Button } from '../../atoms/Button/Button';
import { StatusMark } from '../../atoms/StatusMark/StatusMark';
import { GatedButton } from '../../molecules/GatedButton/GatedButton';
import './IssuePanel.css';

type Props = { progress: Progress | null; error: ApiError | null; checkedAt: number | null; issueGate: Gate; onIssue: () => void; onRefresh: () => void };

const time = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', second: '2-digit' });

/**
 * Where a run stands once issuing started: progress against its stated total, and "Issue the missing
 * ones" after a failure. Runs before issuing use ApprovalPanel.
 */
export function IssuePanel({ progress, error, checkedAt, issueGate, onIssue, onRefresh }: Props) {
  if (!progress) {
    return (
      <section className="issue" aria-labelledby="issue-title">
        <h2 id="issue-title" className="issue__h2" tabIndex={-1}>
          Status
        </h2>
        {error ? (
          <p className="issue__error" role="alert">
            Couldn't read the progress. {errorSentence(error)} <Button onClick={onRefresh}>Try again</Button>
          </p>
        ) : (
          <p role="status">Checking the batch…</p>
        )}
      </section>
    );
  }
  const p = progress;
  return (
    <section className="issue" aria-labelledby="issue-title">
      <div className="issue__head">
        <h2 id="issue-title" className="issue__h2" tabIndex={-1}>
          Status
        </h2>
        <StatusMark code={p.status} />
      </div>
      <progress className="issue__bar" max={p.total || 1} value={doneCount(p)} aria-label="Recipients done" />
      <p className="issue__text num" aria-live="polite">
        {progressText(p)}
      </p>
      {p.withheld > 0 && (
        <p className="issue__note">
          Withheld: {plural(p.withheld, 'person already holds', 'people already hold')} a valid certificate for this event and role (same e-mail, ID or name), so
          no second one was made.
        </p>
      )}
      {p.status === 'FAILED' && (
        <>
          <p className="issue__error" role="alert">
            Issuing stopped after repeated errors. Certificates already issued stay valid; the rest were not issued. The server log has the cause.
          </p>
          <GatedButton gate={issueGate} variant="primary" className="issue__go" onClick={onIssue}>
            Issue the missing ones
          </GatedButton>
        </>
      )}
      {p.status === 'ISSUING' && (
        <p className="issue__note num">
          Checks every 3 seconds while this tab is open{checkedAt ? `; last checked ${time.format(checkedAt)}` : ''}.
          {error && ` The last check failed: ${errorSentence(error)}`}
        </p>
      )}
    </section>
  );
}
