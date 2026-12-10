import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { listRuns } from '../../../api/batches';
import { getEvent, updateEvent, type EventInput } from '../../../api/events';
import { getRules } from '../../../api/rules';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { usePagedList } from '../../../hooks/usePagedList';
import { useSession } from '../../../hooks/useSession';
import { eventDates, eventKindWord, locationWord } from '../../../lib/catalog';
import { errorSentence } from '../../../lib/errors';
import { MISSING, orDash } from '../../../lib/format';
import { describeRule } from '../../../lib/rules';
import { Button } from '../../atoms/Button/Button';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { GatedButton } from '../../molecules/GatedButton/GatedButton';
import { ListFooter } from '../../molecules/ListFooter/ListFooter';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { EventForm } from '../../organisms/EventForm/EventForm';
import { RunsTable } from '../../organisms/RunsTable/RunsTable';
import './EventView.css';

export function EventView() {
  const id = useParams().id ?? '';
  const { expire } = useSession();
  const event = useLoad(`event:${id}`, (s) => getEvent(id, s));
  const gate = useMember().can('issue');
  const rules = useLoad(`event-rules:${id}`, (s) => getRules(id, s));
  const runs = usePagedList(`event-runs:${id}`, (c, s) => listRuns(c, s, id));
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState('');
  useDocumentTitle(event.result.state === 'ok' ? event.result.data.name : 'Event');

  if (event.result.state === 'loading') return <StateBlock kind="loading" title="Loading the event…" />;
  if (event.result.state === 'error') {
    if (event.result.error.status === 404)
      return (
        <StateBlock kind="empty" title="Event not found" action={<ButtonLink to="/events">Back to events</ButtonLink>}>
          <p>It may have been removed, or the link is wrong.</p>
        </StateBlock>
      );
    return <ErrorBlock what="the event" error={event.result.error} onRetry={event.retry} />;
  }
  const e = event.result.data;

  const save = async (input: EventInput) => {
    const r = await updateEvent(e.id, input);
    if (r.ok) {
      event.setData(r.data);
      setEditing(false);
      setSaved('Event saved. Certificates issued before keep the details they were signed with.');
      requestAnimationFrame(() => document.getElementById('event-edit')?.focus());
      return null;
    }
    if (r.error.status === 401) {
      expire();
      return null;
    }
    return `Couldn't save the event. ${errorSentence(r.error)}`;
  };

  return (
    <>
      <PageHeader
        title={e.name}
        actions={
          gate.ok ? (
            <ButtonLink to={`/issue?eventId=${encodeURIComponent(e.id)}`} variant="primary">
              Issue certificates for this event
            </ButtonLink>
          ) : undefined
        }
      >
        <p>
          <Link to="/events">Events</Link> · {eventKindWord(e.kind)}
        </p>
      </PageHeader>
      <div className="event">
        <section aria-labelledby="event-details-title" className="event__details">
          <h2 id="event-details-title" className="event__h2">
            Details
          </h2>
          <p role="status" className="event__saved">
            {saved}
          </p>
          {editing ? (
            <EventForm idPrefix="edit-event" initial={e} submitLabel="Save event" onSubmit={save} onCancel={() => setEditing(false)} />
          ) : (
            <>
              <dl className="event__facts">
                <dt>Dates</dt>
                <dd className="num">{eventDates(e.startsOn, e.endsOn) || MISSING}</dd>
                <dt>Where</dt>
                <dd>{e.locationKind ? `${locationWord(e.locationKind)}${e.location ? `, ${e.location}` : ''}` : MISSING}</dd>
                <dt>About</dt>
                <dd>{orDash(e.about)}</dd>
              </dl>
              <GatedButton gate={gate} id="event-edit" onClick={() => setEditing(true)}>
                Edit details
              </GatedButton>
            </>
          )}
        </section>
        <section aria-labelledby="event-rules-title" className="event__details event__rules">
          <h2 id="event-rules-title" className="event__h2">
            Eligibility rules
          </h2>
          {rules.result.state === 'loading' && <p className="event__saved">Loading the rules…</p>}
          {rules.result.state === 'error' && <ErrorBlock what="the rules" error={rules.result.error} onRetry={rules.retry} />}
          {rules.result.state === 'ok' && (
            <p className="event__rules-text">
              {rules.result.data.version === null || rules.result.data.rules.length === 0
                ? 'None: everyone in an uploaded list gets a certificate.'
                : `Version ${rules.result.data.version}: ${rules.result.data.rules.map(describeRule).join('; ')}.`}
            </p>
          )}
          <Link to={`/events/${encodeURIComponent(e.id)}/rules`}>{gate.ok ? 'Edit the rules and try them on a sample' : 'See the rules and their versions'}</Link>
        </section>
        <section aria-labelledby="event-runs-title" className="event__runs">
          <h2 id="event-runs-title" className="event__h2">
            Issue runs
          </h2>
          {runs.list.state === 'loading' && <StateBlock kind="loading" title="Loading runs…" />}
          {runs.list.state === 'error' && <ErrorBlock what="the runs" error={runs.list.error} onRetry={runs.reload} />}
          {runs.list.state === 'ok' && runs.list.items.length === 0 && (
            <StateBlock kind="empty" title="No certificates issued for this event yet">
              <p>Each run gives one role (for example Winner) to a list of people. Start one with "Issue certificates for this event".</p>
            </StateBlock>
          )}
          {runs.list.state === 'ok' && runs.list.items.length > 0 && (
            <>
              <RunsTable runs={runs.list.items} />
              <ListFooter shown={runs.list.items.length} noun={['run', 'runs']} hasMore={!!runs.list.nextCursor} more={runs.list.more} onMore={runs.loadMore} />
            </>
          )}
        </section>
      </div>
    </>
  );
}
