import { DECISION_WORDS, decisionOf, type Vote } from '../../../lib/approvals';
import { formatDateTime } from '../../../lib/format';
import './VoteList.css';

/** Who decided what, newest last, with the reason for a return or reject. */
export function VoteList({ votes }: { votes: Vote[] }) {
  if (votes.length === 0) return <p className="votes__none">No votes yet.</p>;
  return (
    <ul className="votes">
      {votes.toSorted((a, b) => a.at.localeCompare(b.at)).map((v) => {
        const d = decisionOf(v.decision);
        return (
          <li key={`${v.userId}-${v.at}`} className="votes__item">
            <span>
              <strong>{d ? DECISION_WORDS[d] : v.decision}</strong> by {v.name ?? 'a member'}
              <span className="votes__when num"> · {formatDateTime(v.at)}</span>
            </span>
            {v.reason && <span className="votes__reason">"{v.reason}"</span>}
          </li>
        );
      })}
    </ul>
  );
}
