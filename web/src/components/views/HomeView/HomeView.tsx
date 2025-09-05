import { listRuns } from '../../../api/batches';
import { listEvents } from '../../../api/events';
import { listTemplates } from '../../../api/templates';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { usePagedList } from '../../../hooks/usePagedList';
import { useSession } from '../../../hooks/useSession';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { ListFooter } from '../../molecules/ListFooter/ListFooter';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { NextSteps } from '../../organisms/NextSteps/NextSteps';
import { RunsTable } from '../../organisms/RunsTable/RunsTable';
import { ApprovalQueue } from '../ApprovalQueue/ApprovalQueue';
import './HomeView.css';

/** What to do next, then the organisation's issue runs, newest first. */
export function HomeView() {
  const { session } = useSession();
  const orgName = session.state === 'signed-in' ? (session.me.organisation?.name ?? '') : '';
  useDocumentTitle('Home');
  const member = useMember();
  const issues = member.can('issue').ok;
  const setup = useLoad('home-setup', async (signal) => {
    const [e, t] = await Promise.all([listEvents(null, signal), listTemplates(null, signal)]);
    if (!e.ok) return e;
    if (!t.ok) return t;
    return { ok: true as const, data: { events: e.data.items, templates: t.data.items } };
  });
  const runs = usePagedList('home-runs', (c, s) => listRuns(c, s));

  const eventNames = new Map(setup.result.state === 'ok' ? setup.result.data.events.map((e) => [e.id, e.name] as const) : []);
  if (runs.list.state === 'ok') for (const r of runs.list.items) if (r.eventName && !eventNames.has(r.eventId)) eventNames.set(r.eventId, r.eventName);
  const drafts = runs.list.state === 'ok' ? runs.list.items.filter((r) => r.status === 'READY') : [];
  const ready = setup.result.state === 'ok' && setup.result.data.events.length > 0 && setup.result.data.templates.length > 0;

  return (
    <>
      <PageHeader title={orgName || 'Home'} actions={ready && issues ? <ButtonLink to="/issue" variant="primary">Issue certificates</ButtonLink> : undefined}>
        <p>
          {issues
            ? "Issue signed certificates that anyone can check with the QR code or link. Recipients don't need an account."
            : 'You review runs before they are issued: approve them, return them with a reason, or reject them.'}
        </p>
      </PageHeader>
      {member.can('approve').ok && <ApprovalQueue />}
      {setup.result.state === 'loading' && <StateBlock kind="loading" title="Checking what's set up…" />}
      {setup.result.state === 'error' && <ErrorBlock what="your events and templates" error={setup.result.error} onRetry={setup.retry} />}
      {setup.result.state === 'ok' && issues && (
        <NextSteps hasEvent={setup.result.data.events.length > 0} hasTemplate={setup.result.data.templates.length > 0} drafts={drafts} eventNames={eventNames} />
      )}
      <section className="home__runs" aria-labelledby="runs-title">
        <h2 id="runs-title" className="home__h2">
          Issue runs
        </h2>
        {runs.list.state === 'loading' && <StateBlock kind="loading" title="Loading runs…" />}
        {runs.list.state === 'error' && <ErrorBlock what="issue runs" error={runs.list.error} onRetry={runs.reload} />}
        {runs.list.state === 'ok' && runs.list.items.length === 0 && (
          <StateBlock kind="empty" title="Nothing issued yet">
            <p>Each time you issue certificates for an event and a role, the run appears here with its progress.</p>
          </StateBlock>
        )}
        {runs.list.state === 'ok' && runs.list.items.length > 0 && (
          <>
            <RunsTable runs={runs.list.items} eventNames={eventNames} />
            <ListFooter shown={runs.list.items.length} noun={['run', 'runs']} hasMore={!!runs.list.nextCursor} more={runs.list.more} onMore={runs.loadMore} />
          </>
        )}
      </section>
    </>
  );
}
