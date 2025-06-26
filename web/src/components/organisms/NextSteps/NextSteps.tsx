import { Link } from 'react-router';
import type { Run } from '../../../api/batches';
import { plural } from '../../../lib/format';
import { Icon } from '../../atoms/Icon/Icon';
import './NextSteps.css';

type Props = { hasEvent: boolean; hasTemplate: boolean; drafts: Run[]; eventNames: Map<string, string> };

/**
 * The setup checklist while something is missing, then any drafts waiting to be issued. Done steps show
 * a check and the word "Done"; nothing here is decoration (ui-status.md UI-152).
 */
export function NextSteps({ hasEvent, hasTemplate, drafts, eventNames }: Props) {
  const setupDone = hasEvent && hasTemplate;
  if (setupDone && drafts.length === 0) return null;
  return (
    <section className="next" aria-labelledby="next-title">
      <h2 id="next-title" className="next__h2">
        {setupDone ? `${plural(drafts.length, 'draft is', 'drafts are')} waiting to be issued` : 'Get set up'}
      </h2>
      {!setupDone && (
        <ol className="next__list">
          <Step done={hasEvent} to="/events" label="Add an event" note="What the certificates are for: a webinar, hackathon, course…" />
          <Step done={hasTemplate} to="/templates" label="Upload a template" note="Your certificate design, with the name, role and QR code placed on it." />
          <Step done={false} to={setupDone ? '/issue' : null} label="Issue certificates" note="Choose the event and role, add the people, review the first certificate, issue." />
        </ol>
      )}
      {setupDone && (
        <ul className="next__list">
          {drafts.slice(0, 5).map((d) => (
            <li key={d.id} className="next__item">
              <Link to={`/issue?run=${encodeURIComponent(d.id)}`}>Review and issue {d.name}</Link>
              <span className="next__note">
                {eventNames.get(d.eventId) ?? 'Event'} · {d.role} · {plural(d.rowCount, 'recipient', 'recipients')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Step({ done, to, label, note }: { done: boolean; to: string | null; label: string; note: string }) {
  return (
    <li className={`next__item${done ? ' next__item--done' : ''}`}>
      <span className="next__label">
        {done ? (
          <>
            <Icon name="check" />
            {label}: <span className="next__done">Done</span>
          </>
        ) : to ? (
          <Link to={to}>{label}</Link>
        ) : (
          <span>{label}</span>
        )}
      </span>
      {!done && <span className="next__note">{to ? note : `${note} Available after the steps above.`}</span>}
    </li>
  );
}
