import { useState } from 'react';
import { listRecipients, overrideRecipient, type Recipient } from '../../../api/batches';
import { useMember } from '../../../hooks/useMember';
import { usePagedList } from '../../../hooks/usePagedList';
import { useSession } from '../../../hooks/useSession';
import { decisionReasonError } from '../../../lib/approvals';
import { errorSentence } from '../../../lib/errors';
import { plural } from '../../../lib/format';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { ListFooter } from '../../molecules/ListFooter/ListFooter';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { IneligibleTable } from '../../organisms/IneligibleTable/IneligibleTable';
import { ReasonDialog } from '../../organisms/ReasonDialog/ReasonDialog';
import './IneligiblePanel.css';

type Props = { runId: string; count: number; canOverride: boolean; onChanged: () => void };

/** The people in a run who don't meet the event's rules, with Issue anyway (before issuing only). */
export function IneligiblePanel({ runId, count, canOverride, onChanged }: Props) {
  const me = useMember();
  const { expire } = useSession();
  const list = usePagedList(`ineligible:${runId}`, (c, s) => listRecipients(runId, c, s, false));
  const [overriding, setOverriding] = useState<Recipient | null>(null);
  const [note, setNote] = useState('');
  const [focusAfter, setFocusAfter] = useState<string | null>(null); // only after a saved decision: its button is gone
  // shortcut: the server filters (?eligible=false); the same filter here is only a guard in case it
  // ever ignores the parameter. Remove once the e2e covers it.
  const items = list.list.state === 'ok' ? list.list.items.filter((r) => r.eligible === false) : [];

  const override = async (reason: string) => {
    if (!overriding) return null;
    const r = await overrideRecipient(runId, overriding.id, reason);
    if (r.ok) {
      list.patchItem((x) => x.id === overriding.id, () => ({ ...overriding, ...r.data, overrideReason: r.data.overrideReason ?? reason }));
      setNote(`${overriding.fullName} will be issued a certificate anyway.`);
      setFocusAfter('inel-title');
      onChanged();
      return null;
    }
    if (r.error.status === 401) {
      expire();
      return null;
    }
    if (r.error.status === 409) return 'This run was submitted, issued or closed meanwhile, so it can no longer change. Reload to see it.';
    return `Couldn't save the decision. ${errorSentence(r.error)}`;
  };

  return (
    <section className="inel" aria-labelledby="inel-title">
      <h2 id="inel-title" className="inel__h2" tabIndex={-1}>
        Not eligible: {count}
      </h2>
      <p className="inel__note">
        These people don't meet the event's rules, so they are not issued a certificate unless someone decides otherwise, with a reason that is kept in the
        records.
      </p>
      <p role="status" className="inel__note">
        {note}
      </p>
      {list.list.state === 'loading' && <StateBlock kind="loading" title="Loading the people who are not eligible…" />}
      {list.list.state === 'error' && <ErrorBlock what="the people who are not eligible" error={list.list.error} onRetry={list.reload} />}
      {list.list.state === 'ok' && items.length === 0 && <p className="inel__note">None in the first {plural(list.list.items.length, 'row', 'rows')} read.</p>}
      {items.length > 0 && (
        <>
          <IneligibleTable
            recipients={items}
            gate={canOverride ? me.can('issue') : null}
            onOverride={(r) => {
              setFocusAfter(null);
              setOverriding(r);
            }}
          />
          {list.list.state === 'ok' && (
            <ListFooter shown={items.length} noun={['person', 'people']} hasMore={!!list.list.nextCursor} more={list.list.more} onMore={list.loadMore} />
          )}
        </>
      )}
      <ReasonDialog
        open={!!overriding}
        title={`Issue to ${overriding?.fullName ?? 'this person'} anyway?`}
        label="Reason"
        hint="3 to 500 characters, e.g. a medical leave that was approved. Kept in the records."
        confirm="Issue anyway"
        validate={decisionReasonError}
        onSubmit={override}
        onClose={() => setOverriding(null)}
        focusOnClose={focusAfter}
      >
        <p>{overriding?.ineligibleReasons?.join('; ')}</p>
      </ReasonDialog>
    </section>
  );
}
