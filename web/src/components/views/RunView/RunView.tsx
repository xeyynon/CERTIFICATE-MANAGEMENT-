import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { getDeliveries, getRun, issueRun, listCertificates, listRecipients } from '../../../api/batches';
import { getEvent } from '../../../api/events';
import { useCertificateActions } from '../../../hooks/useCertificateActions';
import { useBatchProgress } from '../../../hooks/useBatchProgress';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { usePagedList } from '../../../hooks/usePagedList';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { isPreIssue } from '../../../lib/approvals';
import { formatDateTime, plural } from '../../../lib/format';
import { toIssue } from '../../../lib/polling';
import { Button } from '../../atoms/Button/Button';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { Dialog } from '../../molecules/Dialog/Dialog';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { ListFooter } from '../../molecules/ListFooter/ListFooter';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { CertificateTable } from '../../organisms/CertificateTable/CertificateTable';
import { IssuePanel } from '../../organisms/IssuePanel/IssuePanel';
import { RecipientTable } from '../../organisms/RecipientTable/RecipientTable';
import { RevokeDialog } from '../../organisms/RevokeDialog/RevokeDialog';
import { IneligiblePanel } from '../IneligiblePanel/IneligiblePanel';
import { RunApproval } from '../RunApproval/RunApproval';
import './RunView.css';

/** /runs/:id: one issue run. Progress, its certificates (revoke, resend, copy link) and its recipients. */
export function RunView() {
  const id = useParams().id ?? '';
  const { expire } = useSession();
  const member = useMember();
  const batch = useLoad(`run:${id}`, (s) => getRun(id, s));
  const eventId = batch.result.state === 'ok' ? batch.result.data.eventId : '';
  const event = useLoad(`run-event:${eventId}`, (s) => (eventId ? getEvent(eventId, s) : Promise.resolve({ ok: true as const, data: null })));
  const deliveries = useLoad(`deliveries:${id}`, (s) => getDeliveries(id, s));
  const recipients = usePagedList(`recipients:${id}`, (c, s) => listRecipients(id, c, s));
  const certs = usePagedList(`certs:${id}`, (c, s) => listCertificates({ batchId: id }, c, s));
  const { progress, error: progressError, checkedAt, refresh, startIssuing } = useBatchProgress(id);
  const [confirming, setConfirming] = useState(false);
  const [issueError, setIssueError] = useState<string | null>(null);
  const [issuing, setIssuing] = useState(false);
  const actions = useCertificateActions((c) => {
    certs.patchItem((x) => x.id === c.id, () => c);
    batch.refresh();
  });
  const [focusStatus, setFocusStatus] = useState(false);
  useDocumentTitle(batch.result.state === 'ok' ? batch.result.data.name : 'Issue run');

  // When issuing ends, the counts, certificates and e-mail numbers change: read them again once.
  const lastStatus = useRef(progress?.status);
  useEffect(() => {
    const s = progress?.status;
    if (lastStatus.current === 'ISSUING' && s && s !== 'ISSUING') {
      batch.refresh();
      certs.reload();
      deliveries.refresh();
    }
    lastStatus.current = s;
  }, [progress?.status, batch, certs, deliveries]);

  // The Issue button disappears once issuing starts: focus the status heading instead.
  useEffect(() => {
    if (confirming || !focusStatus) return;
    document.getElementById('issue-title')?.focus();
    setFocusStatus(false);
  }, [confirming, focusStatus]);

  if (batch.result.state === 'loading') return <StateBlock kind="loading" title="Loading the batch…" />;
  if (batch.result.state === 'error') {
    if (batch.result.error.status === 404)
      return (
        <StateBlock kind="empty" title="Issue run not found" action={<ButtonLink to="/">Back to Home</ButtonLink>}>
          <p>It may have been removed, or the link is wrong.</p>
        </StateBlock>
      );
    return <ErrorBlock what="the issue run" error={batch.result.error} onRetry={batch.retry} />;
  }
  const b = batch.result.data;
  const status = progress?.status ?? b.status;

  const issue = async () => {
    setIssuing(true);
    setIssueError(null);
    const r = await issueRun(id);
    setIssuing(false);
    setConfirming(false);
    if (r.ok) {
      startIssuing();
      setFocusStatus(true);
    }
    else if (r.error.status === 401) expire();
    else if (r.error.code === 'APPROVAL_REQUIRED') {
      setIssueError('This run needs approval before it can be issued. Submit it for approval first.');
      batch.refresh();
      void refresh();
    } else if (r.error.status === 409) {
      setIssueError('This run can no longer be issued (it may already be issuing). The status below is the latest.');
      void refresh();
    } else setIssueError(`Couldn't start issuing. ${errorSentence(r.error)}`);
  };

  const counts = b.certificates;
  const people = progress ? toIssue(progress) : b.recipientCount;
  const ineligible = progress?.ineligible ?? 0;
  const changed = () => {
    batch.refresh();
    void refresh();
  };
  const ev = event.result.state === 'ok' ? event.result.data : null;
  return (
    <div className="run">
      <PageHeader title={b.name}>
        <p className="num">
          {ev ? <Link to={`/events/${encodeURIComponent(ev.id)}`}>{ev.name}</Link> : 'Event'} · role <strong>{b.role}</strong> · {plural(b.recipientCount, 'recipient', 'recipients')} · created {formatDateTime(b.createdAt)}
          {b.issuedAt && ` · issued ${formatDateTime(b.issuedAt)}`}
        </p>
      </PageHeader>
      {isPreIssue(status) ? (
        <RunApproval run={b} status={status} progress={progress} onChanged={changed} onIssue={() => setConfirming(true)} />
      ) : (
        <IssuePanel progress={progress} error={progressError} checkedAt={checkedAt} issueGate={member.can('issue')} onIssue={() => setConfirming(true)} onRefresh={() => void refresh()} />
      )}
      <FormAlert message={issueError} />

      {ineligible > 0 && <IneligiblePanel runId={b.id} count={ineligible} canOverride={status === 'READY' || status === 'RETURNED'} onChanged={changed} />}

      {!isPreIssue(status) && (
        <section className="run__section" aria-labelledby="certs-title">
          <h2 id="certs-title" className="run__h2">
            Certificates
          </h2>
          {status === 'ISSUING' ? (
            <p className="run__meta">The counts and the list update when issuing finishes. Check again to see the certificates issued so far.</p>
          ) : (
            <p className="run__meta num">
            {counts.VALID} valid · {counts.REVOKED} revoked · {counts.REPLACED} replaced
            {deliveries.result.state === 'ok' &&
              ` · e-mail: ${deliveries.result.data.sent} sent, ${deliveries.result.data.pending} queued, ${deliveries.result.data.failed} failed`}
            {deliveries.result.state === 'error' && ' · e-mail counts could not be loaded'}
          </p>
          )}
          {certs.list.state === 'loading' && <StateBlock kind="loading" title="Loading certificates…" />}
          {certs.list.state === 'error' && <ErrorBlock what="certificates" error={certs.list.error} onRetry={certs.reload} />}
          {certs.list.state === 'ok' && certs.list.items.length === 0 && (
            <StateBlock kind="empty" title="No certificates yet" action={<Button onClick={certs.reload}>Check again</Button>}>
              <p>{status === 'ISSUING' ? 'None were issued when the list was read.' : 'No certificates were issued in this run.'}</p>
            </StateBlock>
          )}
          {certs.list.state === 'ok' && certs.list.items.length > 0 && (
            <>
              <CertificateTable
                certificates={certs.list.items}
                origin={window.location.origin}
                notes={actions.notes}
                resending={actions.resending}
                onResend={(c) => void actions.resend(c)}
                onRevoke={actions.setRevoking}
                canAct={member.can('issue').ok}
              />
              <ListFooter shown={certs.list.items.length} noun={['certificate', 'certificates']} hasMore={!!certs.list.nextCursor} more={certs.list.more} onMore={certs.loadMore} />
            </>
          )}
        </section>
      )}

      <section className="run__section" aria-labelledby="recipients-title">
        <h2 id="recipients-title" className="run__h2">
          Recipients
        </h2>
        {recipients.list.state === 'loading' && <StateBlock kind="loading" title="Loading recipients…" />}
        {recipients.list.state === 'error' && <ErrorBlock what="recipients" error={recipients.list.error} onRetry={recipients.reload} />}
        {recipients.list.state === 'ok' && recipients.list.items.length === 0 && (
          <StateBlock kind="empty" title="No recipients">
            <p>This run has no recipients.</p>
          </StateBlock>
        )}
        {recipients.list.state === 'ok' && recipients.list.items.length > 0 && (
          <>
            <RecipientTable recipients={recipients.list.items} checked={!!b.ruleSetId} />
            <ListFooter shown={recipients.list.items.length} noun={['recipient', 'recipients']} hasMore={!!recipients.list.nextCursor} more={recipients.list.more} onMore={recipients.loadMore} />
          </>
        )}
      </section>

      <Dialog open={confirming} title={status === 'FAILED' ? 'Issue the missing certificates?' : `Issue ${plural(people, 'certificate', 'certificates')}?`} onClose={() => setConfirming(false)}>
        <p>
          {status === 'FAILED'
            ? 'Only the recipients without a certificate are issued; certificates already issued stay as they are.'
            : `Each recipient gets a signed "${b.role}" certificate, and those with an e-mail address are sent a link to it. Issued certificates can be revoked later but not deleted.${ineligible > 0 ? ` ${plural(ineligible, 'person who is', 'people who are')} not eligible ${ineligible === 1 ? 'is' : 'are'} left out.` : ''}`}
        </p>
        <div className="dialog__actions">
          <Button onClick={() => setConfirming(false)}>Not now</Button>
          <Button variant="primary" busy={issuing} onClick={() => void issue()}>
            {status === 'FAILED' ? 'Issue the missing ones' : `Issue ${plural(people, 'certificate', 'certificates')}`}
          </Button>
        </div>
      </Dialog>
      <RevokeDialog certificate={actions.revoking} onClose={() => actions.setRevoking(null)} onRevoke={actions.revoke} />
    </div>
  );
}
