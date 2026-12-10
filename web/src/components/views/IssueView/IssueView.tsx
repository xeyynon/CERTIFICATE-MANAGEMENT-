import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { getProgress, getRun } from '../../../api/batches';
import { getRules, listPresets, saveRules } from '../../../api/rules';
import { listEvents } from '../../../api/events';
import { listTemplates } from '../../../api/templates';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { rulesToSuggest } from '../../../lib/presets';
import { furthestStep, readWizard, writeWizard, type WizardParams, type WizardStep } from '../../../lib/wizard';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { WizardSteps } from '../../organisms/WizardSteps/WizardSteps';
import { IssueStepChecked } from '../IssueStepChecked/IssueStepChecked';
import { IssueStepEvent } from '../IssueStepEvent/IssueStepEvent';
import { IssueStepRecipients } from '../IssueStepRecipients/IssueStepRecipients';
import { IssueStepReview } from '../IssueStepReview/IssueStepReview';
import { IssueStepTemplate } from '../IssueStepTemplate/IssueStepTemplate';

/**
 * /issue: 1 event + role, 2 template, 3 recipients (the run is created here as a draft, or every row
 * error is shown and nothing is saved), 4 review the first certificate, then issue. The state lives in
 * the URL (lib/wizard.ts), so Back, reload and resuming a draft from Home all work.
 */
export function IssueView() {
  useDocumentTitle('Issue certificates');
  const member = useMember();
  const gate = member.can('issue');
  if (!gate.ok)
    return (
      <>
        <PageHeader title="Issue certificates" />
        <StateBlock kind="empty" title={gate.reason} action={<ButtonLink to="/">Back to Home</ButtonLink>}>
          <p>Runs that wait for your approval are listed on Home.</p>
        </StateBlock>
      </>
    );
  return <IssueWizard />;
}

function IssueWizard() {
  const member = useMember();
  const { expire } = useSession();
  const [params, setParams] = useSearchParams();
  const w = readWizard(params);
  const options = useLoad('issue-options', async (signal) => {
    const [e, t] = await Promise.all([listEvents(null, signal), listTemplates(null, signal)]);
    if (!e.ok) return e;
    if (!t.ok) return t;
    return { ok: true as const, data: { events: e.data.items, templates: t.data.items.filter((x) => x.latestVersion), moreEvents: !!e.data.nextCursor } };
  });

  // Presets are optional: if they fail to load, the wizard works without them.
  const presets = useLoad('issue-presets', (s) => listPresets(s));
  const presetList = presets.result.state === 'ok' ? presets.result.data : null;
  const preset = presetList?.find((p) => p.id === w.preset) ?? null;
  const rules = useLoad(`issue-rules:${w.eventId}`, (s) =>
    w.eventId ? getRules(w.eventId, s) : Promise.resolve({ ok: true as const, data: null }),
  );
  const ruleSet = rules.result.state === 'ok' ? rules.result.data : null;
  const [addingRules, setAddingRules] = useState(false);
  const [rulesAlert, setRulesAlert] = useState<string | null>(null);
  const addRules = async () => {
    if (!ruleSet || !preset || addingRules) return;
    setAddingRules(true);
    setRulesAlert(null);
    const r = await saveRules(w.eventId, [...ruleSet.rules, ...rulesToSuggest(preset, ruleSet.rules)]);
    setAddingRules(false);
    if (r.ok) rules.setData(r.data);
    else if (r.error.status === 401) expire();
    else setRulesAlert(`Couldn't add the rule. ${errorSentence(r.error)}`);
  };

  const update = (next: Partial<WizardParams>) => setParams(writeWizard({ ...w, ...next }), { replace: true });
  const go = (step: WizardStep) => setParams(writeWizard({ ...w, step }));

  // Resuming a draft from Home: only ?run= is known, so fill the rest from the run.
  const needsRun = !!w.runId && !w.eventId;
  useEffect(() => {
    if (!needsRun || !w.runId) return;
    const ctrl = new AbortController();
    getRun(w.runId, ctrl.signal)
      .then((r) => {
        if (r.ok) setParams(writeWizard({ ...w, step: 4, eventId: r.data.eventId, role: r.data.role, templateVersionId: r.data.templateVersionId }), { replace: true });
        else if (r.error.status === 401) expire();
        else setParams({}, { replace: true });
      })
      .catch(() => {});
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per run id
  }, [needsRun, w.runId]);

  // The step's form unmounts on Next/Back: move focus to the "Step n of 4" line (ui-ux.md UI-78).
  const lastStep = useRef(w.step);
  useEffect(() => {
    if (lastStep.current !== w.step) document.getElementById('step-title')?.focus();
    lastStep.current = w.step;
  }, [w.step]);

  const header = (
    <PageHeader title="Issue certificates">
      <p>Give one role at one event to a list of people. Nothing is sent until you press Issue on the last step.</p>
    </PageHeader>
  );
  if (needsRun || options.result.state === 'loading')
    return (
      <>
        {header}
        <StateBlock kind="loading" title={needsRun ? 'Opening the draft…' : 'Loading events and templates…'} />
      </>
    );
  if (options.result.state === 'error')
    return (
      <>
        {header}
        <ErrorBlock what="events and templates" error={options.result.error} onRetry={options.retry} />
      </>
    );
  const { events, templates, moreEvents } = options.result.data;
  if (events.length === 0 || templates.length === 0) {
    const needEvent = events.length === 0;
    return (
      <>
        {header}
        <StateBlock
          kind="empty"
          title={needEvent ? 'Add an event first' : 'Upload a template first'}
          action={
            <ButtonLink to={needEvent ? '/events' : '/templates'} variant="primary">
              {needEvent ? 'Add an event' : 'Upload a template'}
            </ButtonLink>
          }
        >
          <p>Every certificate names its event, and is printed on one of your templates.</p>
        </StateBlock>
      </>
    );
  }
  const event = events.find((e) => e.id === w.eventId) ?? null;

  return (
    <>
      {header}
      <WizardSteps current={w.step} furthest={furthestStep(w)} locked={!!w.runId} onGo={go} />
      {w.step === 1 && (
        <>
          <IssueStepEvent
            presets={presetList}
            preset={preset}
            policy={member.policy}
            rules={ruleSet}
            addingRules={addingRules}
            onAddRules={() => void addRules()}
            events={events}
            moreEvents={moreEvents}
            eventId={w.eventId}
            role={w.role}
            onChange={update}
            onNext={() => go(2)}
          />
          <FormAlert message={rulesAlert} />
        </>
      )}
      {w.step === 2 && event && (
        <IssueStepTemplate templates={templates} event={event} role={w.role} templateId={w.templateId} onChange={update} onBack={() => go(1)} onNext={() => go(3)} />
      )}
      {w.step === 3 && w.runId && <IssueStepChecked runId={w.runId} onNext={() => go(4)} />}
      {w.step === 3 && !w.runId && event && (
        <IssueStepRecipients
          event={event}
          role={w.role}
          templateVersionId={w.templateVersionId}
          preset={preset}
          rules={ruleSet?.rules ?? []}
          onBack={() => go(2)}
          onCreated={(runId) => {
            // People who don't meet the rules are shown on step 3 first; otherwise straight to review.
            void getProgress(runId).then((p) => setParams(writeWizard({ ...w, runId, step: p.ok && (p.data.ineligible ?? 0) > 0 ? 3 : 4 })));
          }}
        />
      )}
      {w.step === 4 && w.runId && <IssueStepReview runId={w.runId} event={event} templateVersionId={w.templateVersionId} />}
    </>
  );
}
