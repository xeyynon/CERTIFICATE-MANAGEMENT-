import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { getEvent } from '../../../api/events';
import { getRules, listRuleVersions, saveRules, type RuleSet } from '../../../api/rules';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { draftError, fromDraft, sameRules, toDraft, type RuleDraft } from '../../../lib/rules';
import { Button } from '../../atoms/Button/Button';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { RulesEditor, type DraftErrors } from '../../organisms/RulesEditor/RulesEditor';
import { RulesPreview } from '../../organisms/RulesPreview/RulesPreview';
import { RuleVersions } from '../../organisms/RuleVersions/RuleVersions';
import './RulesView.css';

/** /events/:id/rules: who may get a certificate for this event. Every rule must pass; saving makes a new version. */
export function RulesView() {
  const id = useParams().id ?? '';
  const data = useLoad(`rules:${id}`, async (signal) => {
    const [e, r, v] = await Promise.all([getEvent(id, signal), getRules(id, signal), listRuleVersions(id, signal)]);
    if (!e.ok) return e;
    if (!r.ok) return r;
    if (!v.ok) return v;
    return { ok: true as const, data: { event: e.data, current: r.data, versions: v.data } };
  });
  useDocumentTitle(data.result.state === 'ok' ? `Rules: ${data.result.data.event.name}` : 'Eligibility rules');
  if (data.result.state === 'loading') return <StateBlock kind="loading" title="Loading the rules…" />;
  if (data.result.state === 'error') {
    if (data.result.error.status === 404)
      return (
        <StateBlock kind="empty" title="Event not found" action={<ButtonLink to="/events">Back to events</ButtonLink>}>
          <p>It may have been removed, or the link is wrong.</p>
        </StateBlock>
      );
    return <ErrorBlock what="the rules" error={data.result.error} onRetry={data.retry} />;
  }
  const { event, current, versions } = data.result.data;
  // Not keyed by version: a save keeps the editor (and its "Saved as version n" note) in place.
  return <RulesWorkspace eventId={event.id} eventName={event.name} current={current} versions={versions} onSaved={data.refresh} />;
}

type WorkspaceProps = { eventId: string; eventName: string; current: RuleSet; versions: RuleSet[]; onSaved: () => void };

function RulesWorkspace({ eventId, eventName, current, versions, onSaved }: WorkspaceProps) {
  const { expire } = useSession();
  const gate = useMember().can('issue');
  const [drafts, setDrafts] = useState<RuleDraft[]>(() => current.rules.map(toDraft));
  const [errors, setErrors] = useState<DraftErrors>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const checked = drafts.map(draftError);
  const valid = checked.every((e) => e === null);
  const rules = valid ? drafts.map(fromDraft) : null;
  const unchanged = rules !== null && sameRules(rules, current.rules);
  const columns = [...new Set(versions.flatMap((v) => v.rules.map((r) => r.column)))];

  const save = async () => {
    if (busy) return;
    const errs: DraftErrors = Object.fromEntries(checked.map((e, i) => [i, e]));
    setErrors(errs);
    const first = checked.findIndex((e) => e !== null);
    if (first >= 0) return document.getElementById(`rule-${first}-${checked[first]!.field}`)?.focus();
    if (unchanged) return setNote('Nothing to save: these are the rules of the current version.');
    setBusy(true);
    setAlert(null);
    const r = await saveRules(eventId, rules ?? []);
    setBusy(false);
    if (r.ok) {
      setDrafts(r.data.rules.map(toDraft));
      setNote(`Saved as version ${r.data.version}. Lists uploaded from now on are checked with it; runs already uploaded keep the version they were checked with.`);
      onSaved();
    } else if (r.error.status === 401) expire();
    else setAlert(`Couldn't save the rules. ${errorSentence(r.error)}`);
  };

  return (
    <>
      <PageHeader title="Eligibility rules">
        <p>
          <Link to={`/events/${encodeURIComponent(eventId)}`}>{eventName}</Link> ·{' '}
          {current.version === null ? 'no rules yet' : `version ${current.version}`}
        </p>
      </PageHeader>
      <div className="rv">
        <section className="rv__section" aria-labelledby="rv-edit-title">
          <h2 id="rv-edit-title" className="rv__h2" tabIndex={-1}>
            Who gets a certificate
          </h2>
          <p className="rv__note">
            Each uploaded person must meet every rule. Those who don't are listed on the run with the reason; an owner or issuer can still issue to them, with a
            reason. Numbers are plain: 75 or 7.5, at most 2 decimals, no % sign.
          </p>
          {!gate.ok && <p className="rv__note">{gate.reason}.</p>}
          <RulesEditor drafts={drafts} errors={errors} columns={columns} readOnly={!gate.ok} onChange={(d) => { setDrafts(d); setErrors({}); }} />
          <p role="status" className="rv__note">
            {note}
          </p>
          <FormAlert message={alert} />
          {gate.ok && (
            <div className="rv__actions">
              <Button variant="primary" busy={busy} onClick={() => void save()} aria-describedby={unchanged ? 'rv-unchanged' : undefined}>
                Save as version {(current.version ?? 0) + 1}
              </Button>
              {unchanged && (
                <span id="rv-unchanged" className="rv__note">
                  Same as the current version.
                </span>
              )}
            </div>
          )}
        </section>
        <section className="rv__section" aria-labelledby="rv-preview-title">
          <h2 id="rv-preview-title" className="rv__h2">
            Try them on a sample
          </h2>
          <RulesPreview rules={rules} />
        </section>
        <section className="rv__section rv__wide" aria-labelledby="rv-versions-title">
          <h2 id="rv-versions-title" className="rv__h2">
            Versions
          </h2>
          <RuleVersions
            versions={versions}
            current={current.version}
            onUse={
              gate.ok
                ? (v) => {
                    setDrafts(v.rules.map(toDraft));
                    setErrors({});
                    setNote(`Version ${v.version} is in the editor. Save to make it the current version.`);
                    requestAnimationFrame(() => document.getElementById('rv-edit-title')?.focus());
                  }
                : null
            }
          />
        </section>
      </div>
    </>
  );
}
