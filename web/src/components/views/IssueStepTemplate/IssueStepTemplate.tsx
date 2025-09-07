import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import type { Event } from '../../../api/events';
import type { TemplateSummary } from '../../../api/templates';
import { usePreview } from '../../../hooks/usePreview';
import { eventDates } from '../../../lib/catalog';
import type { WizardParams } from '../../../lib/wizard';
import { Button } from '../../atoms/Button/Button';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { PreviewPane } from '../../organisms/PreviewPane/PreviewPane';
import '../IssueView/IssueStep.css';

type Props = {
  templates: TemplateSummary[];
  event: Event;
  role: string;
  templateId: string;
  onChange: (p: Partial<WizardParams>) => void;
  onBack: () => void;
  onNext: () => void;
};

/** Step 2: the design. Templates made for this role are listed first; the preview is the server's PDF. */
export function IssueStepTemplate({ templates, event, role, templateId, onChange, onBack, onNext }: Props) {
  const [error, setError] = useState<string | null>(null);
  const sorted = useMemo(() => {
    const fits = (t: TemplateSummary) => (t.defaultRole ?? '').toLowerCase() === role.trim().toLowerCase();
    return templates.toSorted((a, b) => Number(fits(b)) - Number(fits(a)));
  }, [templates, role]);
  const chosen = templates.find((t) => t.id === templateId) ?? null;
  const versionId = chosen?.latestVersion?.id ?? null;
  const values = useMemo(
    () => ({ role: role.trim(), 'event.name': event.name, 'event.dates': eventDates(event.startsOn, event.endsOn) }),
    [role, event],
  );
  const { preview, run } = usePreview(versionId, values);

  const pick = (t: TemplateSummary) => onChange({ templateId: t.id, templateVersionId: t.latestVersion?.id ?? '' });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!chosen) {
      setError('Choose a template');
      document.querySelector<HTMLInputElement>('input[name="w-template"]')?.focus();
      return;
    }
    onNext();
  };

  return (
    <form className="step step--wide" onSubmit={submit} noValidate>
      <fieldset className="step__choices">
        <legend className="step__legend">Template</legend>
        {sorted.map((t) => {
          const fits = (t.defaultRole ?? '').toLowerCase() === role.trim().toLowerCase();
          return (
            <label key={t.id} className="step__choice">
              <input type="radio" name="w-template" value={t.id} checked={t.id === templateId} onChange={() => pick(t)} />
              <span className="step__choice-text">
                <span className="step__choice-name">{t.name}</span>
                <span className="step__choice-meta num">
                  Version {t.latestVersion?.version}
                  {t.defaultRole ? ` · usually for ${t.defaultRole}` : ''}
                  {fits ? ' · matches this role' : ''}
                </span>
              </span>
            </label>
          );
        })}
      </fieldset>
      <FormAlert message={error} />
      <p className="step__note">
        Need changes? <Link to={chosen ? `/templates/${encodeURIComponent(chosen.id)}` : '/templates'}>Open {chosen ? 'this template' : 'Templates'}</Link>; your choices
        here are kept in the address, so the browser's Back button returns to this step.
      </p>
      {versionId && (
        <PreviewPane
          idPrefix="w-preview"
          preview={preview}
          onRun={() => void run()}
          note={`Server PDF of ${chosen?.name} with your event and role, and a sample name.`}
          frameTitle={`Preview of ${chosen?.name} (PDF)`}
        />
      )}
      <div className="step__actions">
        <Button onClick={onBack}>Back</Button>
        <Button type="submit" variant="primary">
          Next: add the people
        </Button>
      </div>
    </form>
  );
}
