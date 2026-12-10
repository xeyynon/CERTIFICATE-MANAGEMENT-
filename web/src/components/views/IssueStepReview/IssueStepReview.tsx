import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { getProgress, getRun, issueRun, listRecipients, submitRun, type Recipient } from '../../../api/batches';
import type { Event } from '../../../api/events';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { usePreview } from '../../../hooks/usePreview';
import { useSession } from '../../../hooks/useSession';
import { eventDates } from '../../../lib/catalog';
import { runActions } from '../../../lib/approvals';
import { errorSentence } from '../../../lib/errors';
import { toIssue } from '../../../lib/polling';
import { statusView } from '../../../lib/status';
import { plural } from '../../../lib/format';
import { Button } from '../../atoms/Button/Button';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { Dialog } from '../../molecules/Dialog/Dialog';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { PreviewPane } from '../../organisms/PreviewPane/PreviewPane';
import '../IssueView/IssueStep.css';

type Props = { runId: string; event: Event | null; templateVersionId: string };

/** The first recipient's values, as the renderer reads them (contracts.ts LAYOUT_TEXT_KEYS + fields.*). */
function valuesFor(r: Recipient | undefined, role: string, event: Event | null): Record<string, string> | undefined {
  if (!r) return undefined;
  const v: Record<string, string> = { 'recipient.full_name': r.fullName, role };
  if (event) {
    v['event.name'] = event.name;
    v['event.dates'] = eventDates(event.startsOn, event.endsOn);
  }
  for (const [k, val] of Object.entries(r.fields ?? {})) v[`fields.${k}`] = val;
  return v;
}

/** Step 4: the draft run. Check the first real certificate, the count and the e-mail, then issue. */
export function IssueStepReview({ runId, event, templateVersionId }: Props) {
  const { expire } = useSession();
  const navigate = useNavigate();
  const member = useMember();
  const run = useLoad(`review:${runId}`, (s) => getRun(runId, s));
  const progress = useLoad(`review-progress:${runId}`, (s) => getProgress(runId, s));
  const first = useLoad(`review-first:${runId}`, (s) => listRecipients(runId, null, s));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const r0 = first.result.state === 'ok' ? first.result.data.items[0] : undefined;
  const role = run.result.state === 'ok' ? run.result.data.role : '';
  const values = useMemo(() => valuesFor(r0, role, event), [r0, role, event]);
  const { preview, run: makePreview } = usePreview(r0 ? templateVersionId : null, values);

  if (run.result.state === 'loading') return <StateBlock kind="loading" title="Loading the draft…" />;
  if (run.result.state === 'error') return <ErrorBlock what="the draft run" error={run.result.error} onRetry={run.retry} />;
  const b = run.result.data;
  if (b.status !== 'READY')
    return (
      <StateBlock
        kind="empty"
        title={`This run is no longer a draft: ${statusView(b.status).word.toLowerCase()}`}
        action={<ButtonLink to={`/runs/${encodeURIComponent(b.id)}`} variant="primary">Open the run</ButtonLink>}
      >
        <p>Its approvals, progress and certificates are on the run's page.</p>
      </StateBlock>
    );
  const actions = runActions(b, { userId: member.userId, role: member.role, policy: member.policy }, []);
  const p = progress.result.state === 'ok' ? progress.result.data : null;
  const ineligible = p?.ineligible ?? 0;

  const submit = async () => {
    setBusy(true);
    setAlert(null);
    const r = await submitRun(b.id);
    setBusy(false);
    if (r.ok) return navigate(`/runs/${encodeURIComponent(b.id)}`);
    if (r.error.status === 401) return expire();
    setAlert(`Couldn't submit the run. ${errorSentence(r.error)}`);
  };

  const issue = async () => {
    setBusy(true);
    setAlert(null);
    const r = await issueRun(b.id);
    setBusy(false);
    setConfirming(false);
    if (r.ok) return navigate(`/runs/${encodeURIComponent(b.id)}`);
    if (r.error.status === 401) return expire();
    if (r.error.code === 'APPROVAL_REQUIRED') setAlert('Runs here now need approval. Submit the run for approval instead; reload to see the button.');
    else if (r.error.status === 409) setAlert('This run is already issuing. Open it from Home to follow its progress.');
    else setAlert(`Couldn't start issuing. ${errorSentence(r.error)}`);
  };

  const count = plural(p ? toIssue(p) : b.recipientCount, 'certificate', 'certificates');
  return (
    <div className="step step--wide">
      <h2 className="step__h2">Check before issuing</h2>
      <dl className="step__facts">
        <dt>Run</dt>
        <dd>{b.name}</dd>
        <dt>Event</dt>
        <dd>{event?.name ?? '—'}</dd>
        <dt>Role</dt>
        <dd>{b.role}</dd>
        <dt>People</dt>
        <dd className="num">
          {plural(b.recipientCount, 'person', 'people')}
          {b.source ? ` (${b.source === 'paste' ? 'pasted' : b.source === 'url' ? 'from a Google Sheet' : 'uploaded'})` : ''}
          {ineligible > 0 && `; ${plural(ineligible, 'does', 'do')} not meet the event's rules and ${ineligible === 1 ? 'is' : 'are'} left out unless issued anyway on step 3`}
        </dd>
        <dt>E-mail subject</dt>
        <dd>{b.emailSubject || 'Default: names your organisation, the event and the role'}</dd>
        <dt>E-mail message</dt>
        <dd className="step__pre">{b.emailBody || 'Default text, with the link to the certificate'}</dd>
      </dl>
      {first.result.state === 'error' && <ErrorBlock what="the first recipient" error={first.result.error} onRetry={first.retry} />}
      {r0 && (
        <PreviewPane
          idPrefix="review-preview"
          preview={preview}
          onRun={() => void makePreview()}
          note={`The first certificate, for ${r0.fullName} (row ${r0.rowNumber}), rendered by the server as it will be issued, except the QR code: in the preview it leads to "not found".`}
          frameTitle={`First certificate, for ${r0.fullName} (PDF)`}
        />
      )}
      <FormAlert message={alert} />
      <p className="step__note">
        This run is saved as a draft: you can leave and finish it later from Home. Its name and e-mail can be edited on the run's page; to change the people,
        start a new run.
        {actions.submit && ` Runs here need ${plural(member.policy ?? 0, 'approval', 'approvals')} before issuing: submit it, and an owner or approver who didn't create it decides.`}
      </p>
      <div className="step__actions">
        {actions.submit && (
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
            Submit for approval
          </Button>
        )}
        {actions.issue && (
          <Button variant="primary" onClick={() => setConfirming(true)}>
            Issue {count}
          </Button>
        )}
      </div>
      <Dialog open={confirming} title={`Issue ${count}?`} onClose={() => setConfirming(false)}>
        <p>
          Each person gets a signed "{b.role}" certificate for {event?.name ?? 'this event'}, and those with an e-mail address are sent a link to it. Issued
          certificates can be revoked later but not deleted.
        </p>
        <div className="dialog__actions">
          <Button onClick={() => setConfirming(false)}>Not now</Button>
          <Button variant="primary" busy={busy} onClick={() => void issue()}>
            Issue {count}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
