import { Link, useNavigate } from 'react-router';
import { createEvent, listEvents, type EventInput } from '../../../api/events';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useMember } from '../../../hooks/useMember';
import { usePagedList } from '../../../hooks/usePagedList';
import { useSession } from '../../../hooks/useSession';
import { eventDates, eventKindWord } from '../../../lib/catalog';
import { errorSentence } from '../../../lib/errors';
import { MISSING } from '../../../lib/format';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { ListFooter } from '../../molecules/ListFooter/ListFooter';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { EventForm } from '../../organisms/EventForm/EventForm';
import './EventsView.css';

export function EventsView() {
  useDocumentTitle('Events');
  const addGate = useMember().can('issue');
  const { expire } = useSession();
  const navigate = useNavigate();
  const { list, loadMore, reload } = usePagedList('events', listEvents);

  const create = async (input: EventInput) => {
    const r = await createEvent(input);
    if (r.ok) {
      navigate(`/events/${encodeURIComponent(r.data.id)}`);
      return null;
    }
    if (r.error.status === 401) {
      expire();
      return null;
    }
    return `Couldn't add the event. ${errorSentence(r.error)}`;
  };

  return (
    <>
      <PageHeader title="Events">
        <p>Anything you give certificates for: a webinar, hackathon, course, membership or competition.</p>
      </PageHeader>
      <div className="events">
        <section aria-labelledby="events-list-title">
          <h2 id="events-list-title" className="events__h2">
            Your events
          </h2>
          {list.state === 'loading' && <StateBlock kind="loading" title="Loading events…" />}
          {list.state === 'error' && <ErrorBlock what="events" error={list.error} onRetry={reload} />}
          {list.state === 'ok' && list.items.length === 0 && (
            <StateBlock kind="empty" title="No events yet">
              <p>Add the first one with the form. Every certificate names the event it was given for.</p>
            </StateBlock>
          )}
          {list.state === 'ok' && list.items.length > 0 && (
            <>
              <div className="table-wrap">
                <table className="table table--stack">
                  <thead>
                    <tr>
                      <th scope="col">Event</th>
                      <th scope="col">Kind</th>
                      <th scope="col">Dates</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map((e) => (
                      <tr key={e.id}>
                        <td className="table__wrap" data-label="Event">
                          <Link to={`/events/${encodeURIComponent(e.id)}`}>{e.name}</Link>
                        </td>
                        <td data-label="Kind">{eventKindWord(e.kind)}</td>
                        <td className="num" data-label="Dates">
                          {eventDates(e.startsOn, e.endsOn) || MISSING}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <ListFooter shown={list.items.length} noun={['event', 'events']} hasMore={!!list.nextCursor} more={list.more} onMore={loadMore} />
            </>
          )}
        </section>
        <section className="events__add" aria-labelledby="events-add-title">
          <h2 id="events-add-title" className="events__h2">
            Add an event
          </h2>
          {addGate.ok ? <EventForm idPrefix="new-event" submitLabel="Add event" onSubmit={create} /> : <p className="events__note">{addGate.reason}.</p>}
        </section>
      </div>
    </>
  );
}
