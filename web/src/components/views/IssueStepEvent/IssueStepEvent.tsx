import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import type { Event } from '../../../api/events';
import type { RuleSet } from '../../../api/rules';
import { eventDates, eventKindWord } from '../../../lib/catalog';
import { approvalsNote, presetRole, rulesToSuggest, suggestedRulesText, type Preset } from '../../../lib/presets';
import { describeRule } from '../../../lib/rules';
import { roleError, type WizardParams } from '../../../lib/wizard';
import { Button } from '../../atoms/Button/Button';
import { RoleOptions } from '../../atoms/RoleOptions/RoleOptions';
import { Field } from '../../molecules/Field/Field';
import '../IssueView/IssueStep.css';

type Props = {
  presets: Preset[] | null;
  preset: Preset | null;
  policy: number | undefined;
  /** The chosen event's current rules (null while loading or unknown). */
  rules: RuleSet | null;
  addingRules: boolean;
  onAddRules: () => void;
  events: Event[];
  moreEvents: boolean;
  eventId: string;
  role: string;
  onChange: (p: Partial<WizardParams>) => void;
  onNext: () => void;
};

/** Step 1: which event, and what the people were (Participant, Winner, …). */
export function IssueStepEvent({ presets, preset, policy, rules, addingRules, onAddRules, events, moreEvents, eventId, role, onChange, onNext }: Props) {
  const [errors, setErrors] = useState<{ event?: string | null; role?: string | null }>({});
  const event = events.find((e) => e.id === eventId);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next = { event: eventId ? null : 'Choose the event', role: roleError(role) };
    setErrors(next);
    if (next.event || next.role) document.getElementById(next.event ? 'w-event' : 'w-role')?.focus();
    else onNext();
  };
  return (
    <form className="step" onSubmit={submit} noValidate>
      {presets && presets.length > 0 && (
        <fieldset className="step__choices">
          <legend className="step__legend">Start from a preset (optional)</legend>
          <p className="step__note">A preset suggests roles, the columns your list needs and, for some, a rule and approvals. Nothing is saved until you choose to.</p>
          <div className="step__presets">
            {[null, ...presets].map((p) => (
              <label key={p?.id ?? 'none'} className="step__choice">
                <input type="radio" name="w-preset" checked={(preset?.id ?? '') === (p?.id ?? '')} onChange={() => onChange({ preset: p?.id ?? '', role: presetRole(p, role) })} />
                <span className="step__choice-text">
                  <span className="step__choice-name">{p ? p.label : 'No preset'}</span>
                  <span className="step__choice-meta">{p ? p.roles.join(', ') : 'Any role, any columns'}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <Field
        id="w-event"
        label="Event"
        hint={
          <>
            Not listed? <Link to="/events">Add an event</Link>, then come back.{moreEvents ? ' Only the first 50 events are listed.' : ''}
          </>
        }
        error={errors.event}
      >
        {(a) => (
          <select {...a} className="input" value={eventId} onChange={(e) => onChange({ eventId: e.target.value, templateId: '', templateVersionId: '' })}>
            <option value="" disabled>
              Choose an event
            </option>
            {events.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      {event && (
        <p className="step__note">
          {eventKindWord(event.kind)}
          {eventDates(event.startsOn, event.endsOn) ? ` · ${eventDates(event.startsOn, event.endsOn)}` : ''}
        </p>
      )}
      {event && rules && (
        <p className="step__note">
          {rules.version === null || rules.rules.length === 0
            ? 'This event has no eligibility rules: everyone in the list gets a certificate.'
            : `This event's rules (version ${rules.version}): ${rules.rules.map(describeRule).join('; ')}. People who don't meet them are listed after the check.`}{' '}
          <Link to={`/events/${encodeURIComponent(event.id)}/rules`}>Rules</Link>
        </p>
      )}
      {event && rules && preset && rulesToSuggest(preset, rules.rules).length > 0 && (
        <div className="step__suggest">
          <p className="step__note">
            {preset.label} suggests: {suggestedRulesText(rulesToSuggest(preset, rules.rules))}. Adding it saves a new rules version for {event.name}.
          </p>
          <Button busy={addingRules} onClick={onAddRules}>
            Add the suggested rule to this event
          </Button>
        </div>
      )}
      {approvalsNote(preset, policy) && <p className="step__note">{approvalsNote(preset, policy)}</p>}
      <Field id="w-role" label="Role" hint="What these people were at the event. Printed on the certificate and shown when someone checks it." error={errors.role}>
        {(a) => <input {...a} className="input" list="w-roles" maxLength={80} value={role} onChange={(e) => onChange({ role: e.target.value })} />}
      </Field>
      <RoleOptions id="w-roles" roles={preset?.roles} />
      <div className="step__actions">
        <Button type="submit" variant="primary">
          Next: choose the template
        </Button>
      </div>
    </form>
  );
}
