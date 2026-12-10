import { getProgress } from '../../../api/batches';
import { useLoad } from '../../../hooks/useLoad';
import { plural } from '../../../lib/format';
import { toIssue } from '../../../lib/polling';
import { Button } from '../../atoms/Button/Button';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { IneligiblePanel } from '../IneligiblePanel/IneligiblePanel';
import '../IssueView/IssueStep.css';

type Props = { runId: string; onNext: () => void };

/**
 * Step 3 once the list was accepted: how many people it has, and who doesn't meet the event's rules.
 * They are not errors (the run is saved); each can be issued anyway, with a reason.
 */
export function IssueStepChecked({ runId, onNext }: Props) {
  const progress = useLoad(`checked:${runId}`, (s) => getProgress(runId, s));
  if (progress.result.state === 'loading') return <StateBlock kind="loading" title="Reading the checked list…" />;
  if (progress.result.state === 'error') return <ErrorBlock what="the checked list" error={progress.result.error} onRetry={progress.retry} />;
  const p = progress.result.data;
  const ineligible = p.ineligible ?? 0;
  return (
    <div className="step step--wide">
      <h2 className="step__h2">The list was accepted</h2>
      <p className="step__note num">
        {plural(p.total, 'person', 'people')} in the list.{' '}
        {ineligible === 0
          ? 'Everyone meets the event’s rules (or it has none).'
          : `${toIssue(p)} will get a certificate; ${plural(ineligible, 'person does', 'people do')} not meet the event's rules.`}
      </p>
      {ineligible > 0 && <IneligiblePanel runId={runId} count={ineligible} canOverride onChanged={progress.refresh} />}
      <div className="step__actions">
        <Button variant="primary" onClick={onNext}>
          Next: review the first certificate
        </Button>
      </div>
    </div>
  );
}
