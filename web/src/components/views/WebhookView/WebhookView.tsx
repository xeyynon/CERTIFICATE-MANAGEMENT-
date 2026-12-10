import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { deleteWebhook, listDeliveries, listWebhooks, redeliver, testWebhook, updateWebhook, type Webhook, type WebhookDelivery, type WebhookEvent } from '../../../api/developers';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { usePagedList } from '../../../hooks/usePagedList';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { formatDateTime, MISSING } from '../../../lib/format';
import { StatusMark } from '../../atoms/StatusMark/StatusMark';
import { Button } from '../../atoms/Button/Button';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { ConfirmDialog } from '../../molecules/ConfirmDialog/ConfirmDialog';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { ListFooter } from '../../molecules/ListFooter/ListFooter';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { WebhookEvents } from '../../organisms/WebhookEvents/WebhookEvents';

/** One webhook: its events, pause/resume, a test event, the delivery log with redeliver, delete. Owners only. */
export function WebhookView() {
  useDocumentTitle('Settings: webhook');
  const gate = useMember().can('developers');
  if (!gate.ok)
    return (
      <StateBlock kind="empty" title={gate.reason} action={<ButtonLink to="/settings">Back to settings</ButtonLink>}>
        <p>Webhooks and their delivery logs are kept to owners.</p>
      </StateBlock>
    );
  return <WebhookDetail />;
}

function WebhookDetail() {
  const id = useParams().id ?? '';
  const { expire } = useSession();
  const navigate = useNavigate();
  // shortcut: there is no GET /api/webhooks/:id, so the list (at most 10 per organisation) is read and
  // searched; switch if P2 adds the single-endpoint route.
  const hook = useLoad(`webhook:${id}`, async (s) => {
    const r = await listWebhooks(s);
    return r.ok ? { ok: true as const, data: r.data.find((h) => h.id === id) ?? null } : r;
  });
  const deliveries = usePagedList(`webhook-deliveries:${id}`, (c, s) => listDeliveries(id, c, s));
  const [events, setEvents] = useState<WebhookEvent[] | null>(null);
  const [note, setNote] = useState('');
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  if (hook.result.state === 'loading') return <StateBlock kind="loading" title="Loading the webhook…" />;
  if (hook.result.state === 'error') return <ErrorBlock what="the webhook" error={hook.result.error} onRetry={hook.retry} />;
  const h = hook.result.data;
  if (!h)
    return (
      <StateBlock kind="empty" title="Webhook not found" action={<ButtonLink to="/settings/developers">Back to developer settings</ButtonLink>}>
        <p>It may have been deleted.</p>
      </StateBlock>
    );
  const chosen = events ?? h.events;
  const unchanged = chosen.length === h.events.length && chosen.every((e) => h.events.includes(e));

  const act = async (what: string, run: () => Promise<{ ok: boolean; error?: { status: number; reason: string } }>, done: string, after?: () => void) => {
    if (busy) return;
    setBusy(what);
    setAlert(null);
    setNote('');
    const r = await run();
    setBusy(null);
    if (r.ok) {
      setNote(done);
      after?.();
    } else if (r.error?.status === 401) expire();
    else if ((r.error as { code?: string } | undefined)?.code === 'ALREADY_PENDING') setAlert('That delivery is already waiting to be sent again.');
    else if (r.error) setAlert(`Couldn't ${what}. ${errorSentence(r.error)}`);
  };
  const patch = (p: Partial<Pick<Webhook, 'active' | 'events'>>, what: string, done: string) =>
    act(what, () => updateWebhook(h.id, p), done, () => {
      setEvents(null);
      hook.refresh();
    });

  // The test is one signed call made now; it is not stored in the log, so its answer is shown here.
  const sendTest = async () => {
    if (busy) return;
    setBusy('send a test event');
    setAlert(null);
    setNote('');
    const r = await testWebhook(h.id);
    setBusy(null);
    if (!r.ok) {
      if (r.error.status === 401) return expire();
      return setAlert(`Couldn't send a test event. ${errorSentence(r.error)}`);
    }
    const t = r.data;
    if (t.delivered) setNote(`Test event delivered: your endpoint answered HTTP ${t.statusCode ?? '2xx'}. Tests are not kept in the log.`);
    else setAlert(`Test event not delivered: ${t.statusCode ? `your endpoint answered HTTP ${t.statusCode}` : (t.error ?? 'no answer')}. Tests are not kept in the log.`);
  };

  const remove = async () => {
    setBusy('delete');
    const r = await deleteWebhook(h.id);
    setBusy(null);
    if (r.ok) return navigate('/settings/developers');
    if (r.error.status === 401) return expire();
    setDeleteError(`Couldn't delete the webhook. ${errorSentence(r.error)}`);
  };

  return (
    <div className="sett">
      <p>
        <Link to="/settings/developers">Developer settings</Link>
      </p>
      <section className="sett__section" aria-labelledby="hook-title">
        <h2 id="hook-title" className="sett__h2">
          Webhook
        </h2>
        <dl className="sett__facts">
          <dt>Endpoint</dt>
          <dd className="sett__code">{h.url}</dd>
          <dt>State</dt>
          <dd>{h.active ? 'On: events are sent' : 'Paused: no events are sent or queued'}</dd>
          <dt>Added</dt>
          <dd className="num">{formatDateTime(h.createdAt)}</dd>
        </dl>
        <div className="sett__form">
          <WebhookEvents name="hook-detail-events" value={chosen} onChange={setEvents} />
        </div>
        <div className="sett__row">
          <Button
            variant="primary"
            busy={busy === 'save the events'}
            onClick={() =>
              chosen.length === 0
                ? setNote('Choose at least one event to save.')
                : unchanged
                  ? setNote('Nothing to save: these are the events it already receives.')
                  : void patch({ events: chosen }, 'save the events', 'Events saved.')
            }
          >
            Save events
          </Button>
          <Button busy={busy === 'pause or resume it'} onClick={() => void patch({ active: !h.active }, 'pause or resume it', h.active ? 'Paused.' : 'Resumed.')}>
            {h.active ? 'Pause' : 'Resume'}
          </Button>
          <Button busy={busy === 'send a test event'} onClick={() => void sendTest()}>
            Send a test event
          </Button>
          <Button
            variant="quiet"
            onClick={() => {
              setDeleteError(null);
              setDeleting(true);
            }}
          >
            Delete
          </Button>
        </div>
        <p role="status" className="sett__note">
          {note}
        </p>
        <FormAlert message={alert} />
      </section>

      <section className="sett__section" aria-labelledby="log-title">
        <div className="sett__row">
          <h2 id="log-title" className="sett__h2">
            Delivery log
          </h2>
          <Button variant="quiet" onClick={deliveries.reload}>
            Check again
          </Button>
        </div>
        {deliveries.list.state === 'loading' && <StateBlock kind="loading" title="Loading deliveries…" />}
        {deliveries.list.state === 'error' && <ErrorBlock what="the deliveries" error={deliveries.list.error} onRetry={deliveries.reload} />}
        {deliveries.list.state === 'ok' && deliveries.list.items.length === 0 && (
          <p className="sett__note">Nothing sent yet. Each issued or revoked certificate, and each test, appears here.</p>
        )}
        {deliveries.list.state === 'ok' && deliveries.list.items.length > 0 && (
          <>
            <DeliveryTable
              items={deliveries.list.items}
              busy={busy}
              onRedeliver={(d) => void act(`redeliver ${d.id}`, () => redeliver(d.id), 'Queued to send again; check again in a few seconds.', deliveries.reload)}
            />
            <ListFooter shown={deliveries.list.items.length} noun={['delivery', 'deliveries']} hasMore={!!deliveries.list.nextCursor} more={deliveries.list.more} onMore={deliveries.loadMore} />
          </>
        )}
      </section>

      <ConfirmDialog
        open={deleting}
        title="Delete this webhook?"
        confirm="Delete the webhook"
        danger
        busy={busy === 'delete'}
        error={deleteError}
        onConfirm={() => void remove()}
        onClose={() => setDeleting(false)}
      >
        <p>{h.url} stops receiving events at once, and its delivery log is no longer shown. To pause it instead, choose Pause.</p>
      </ConfirmDialog>
    </div>
  );
}

function DeliveryTable({ items, busy, onRedeliver }: { items: WebhookDelivery[]; busy: string | null; onRedeliver: (d: WebhookDelivery) => void }) {
  return (
    <div className="table-wrap">
      <table className="table table--stack">
        <thead>
          <tr>
            <th scope="col">Created</th>
            <th scope="col">Event</th>
            <th scope="col">Status</th>
            <th scope="col">Attempts</th>
            <th scope="col">Last answer</th>
            <th scope="col">Next try</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((d) => (
            <tr key={d.id}>
              <td className="num" data-label="Created">
                {formatDateTime(d.createdAt)}
              </td>
              <td data-label="Event">
                <span className="sett__code">{d.type}</span>
              </td>
              <td data-label="Status">
                <StatusMark code={d.status} kind="webhook" />
              </td>
              <td className="num" data-label="Attempts">
                {d.attempts}
              </td>
              <td className="num" data-label="Last answer">
                {d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : MISSING}
              </td>
              <td className="num" data-label="Next try">
                {d.status === 'PENDING' ? formatDateTime(d.nextAttemptAt) : MISSING}
              </td>
              <td>
                {d.status !== 'PENDING' && (
                  <Button variant="quiet" busy={busy === `redeliver ${d.id}`} aria-label={`Send the ${d.type} delivery of ${formatDateTime(d.createdAt)} again`} onClick={() => onRedeliver(d)}>
                    Send again
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
