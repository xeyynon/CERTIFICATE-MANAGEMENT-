import { useState, type FormEvent } from 'react';
import { updatePolicy } from '../../../api/session';
import { listMembers } from '../../../api/team';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { approverShortfall } from '../../../lib/roles';
import { Button } from '../../atoms/Button/Button';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';

const CHOICES = [
  { n: 0, name: 'No approval', meta: 'An owner or issuer issues a run as soon as its list is checked.' },
  { n: 1, name: '1 approval', meta: 'One owner or approver, not the run’s creator, approves before it can be issued.' },
  { n: 2, name: '2 approvals', meta: 'Two different owners or approvers, neither of them the creator.' },
  { n: 3, name: '3 approvals', meta: 'Three different owners or approvers, none of them the creator.' },
];

export const policyWords = (n: number | undefined) => (n === undefined ? 'not known' : (CHOICES[n]?.name ?? `${n} approvals`));

/** Settings, Approvals: how many people must approve a run before it can be issued (maker-checker). */
export function ApprovalsView() {
  useDocumentTitle('Settings: approvals');
  const me = useMember();
  const gate = me.can('policy');
  return (
    <div className="sett">
      <section className="sett__section" aria-labelledby="policy-title">
        <h2 id="policy-title" className="sett__h2">
          Approvals before issuing
        </h2>
        <p className="sett__note">
          With approvals on, an issuer submits each run; owners and approvers approve, return it with a reason, or reject it. No one approves a run they created,
          and each person votes once. A run keeps the number it was submitted with, even if this changes later.
        </p>
        {gate.ok ? (
          <PolicyForm current={me.policy ?? 0} />
        ) : (
          <div className="sett__panel">
            <p className="sett__note">Runs here need: {policyWords(me.policy)}.</p>
            <p className="sett__note">{gate.reason}.</p>
          </div>
        )}
      </section>
    </div>
  );
}

function PolicyForm({ current }: { current: number }) {
  const { refresh, expire } = useSession();
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('');
  const [alert, setAlert] = useState<string | null>(null);
  const members = useLoad('policy-members', (s) => listMembers(s));
  const shortfall = members.result.state === 'ok' ? approverShortfall(members.result.data, value) : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setAlert(null);
    setSaved('');
    const r = await updatePolicy(value);
    setBusy(false);
    if (r.ok) {
      await refresh();
      setSaved(`Saved. Runs submitted from now on need: ${policyWords(r.data.approvalsRequired).toLowerCase()}.`);
    } else if (r.error.status === 401) expire();
    else setAlert(`Couldn't save the approval rule. ${errorSentence(r.error)}`);
  };

  return (
    <form className="sett__form" onSubmit={(e) => void submit(e)}>
      <fieldset className="sett__choices">
        <legend className="sett__legend">Approvals each run needs</legend>
        {CHOICES.map((c) => (
          <label key={c.n} className="sett__choice">
            <input type="radio" name="policy" value={c.n} checked={value === c.n} onChange={() => setValue(c.n)} />
            <span className="sett__choice-text">
              <span className="sett__choice-name">{c.name}</span>
              <span className="sett__choice-meta">{c.meta}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {shortfall && <p className="sett__note">{shortfall}</p>}
      {members.result.state === 'error' && <p className="sett__note">Couldn't count who can approve. {errorSentence(members.result.error)}</p>}
      <p role="status" className="sett__note">
        {saved}
      </p>
      <FormAlert message={alert} />
      <div>
        <Button type="submit" variant="primary" busy={busy}>
          Save the approval rule
        </Button>
      </div>
    </form>
  );
}
