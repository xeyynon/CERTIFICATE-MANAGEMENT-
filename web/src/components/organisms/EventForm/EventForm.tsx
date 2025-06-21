import { useState, type FormEvent } from 'react';
import type { Event, EventInput } from '../../../api/events';
import { datesError, EVENT_KINDS, eventKindWord, LOCATION_KINDS, locationWord, type EventKind, type LocationKind } from '../../../lib/catalog';
import { requiredError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import './EventForm.css';

type Values = { name: string; kind: EventKind | ''; startsOn: string; endsOn: string; locationKind: LocationKind | ''; location: string; about: string };
type Props = {
  idPrefix: string;
  initial?: Event;
  submitLabel: string;
  onSubmit: (input: EventInput) => Promise<string | null>;
  onCancel?: () => void;
};

const blank = (s: string) => (s.trim() ? s.trim() : null);

/** Anything certificates are issued for: a webinar, hackathon, course, membership… Dates are optional. */
export function EventForm({ idPrefix, initial, submitLabel, onSubmit, onCancel }: Props) {
  const [v, setV] = useState<Values>({
    name: initial?.name ?? '',
    kind: initial?.kind ?? '',
    startsOn: initial?.startsOn ?? '',
    endsOn: initial?.endsOn ?? '',
    locationKind: initial?.locationKind ?? '',
    location: initial?.location ?? '',
    about: initial?.about ?? '',
  });
  const [errors, setErrors] = useState<Partial<Record<keyof Values, string | null>>>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof Values) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));
  const id = (k: keyof Values) => `${idPrefix}-${k}`;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next = { name: requiredError(v.name, 'the event name'), kind: v.kind ? null : 'Choose the kind of event', endsOn: datesError(v.startsOn, v.endsOn) };
    setErrors(next);
    const first = (['name', 'kind', 'endsOn'] as const).find((k) => next[k]);
    if (first || !v.kind) {
      document.getElementById(id(first ?? 'kind'))?.focus();
      return;
    }
    setBusy(true);
    setAlert(null);
    const err = await onSubmit({
      name: v.name.trim(),
      kind: v.kind,
      startsOn: v.startsOn || null,
      endsOn: v.endsOn || null,
      locationKind: v.locationKind || null,
      location: blank(v.location),
      about: blank(v.about),
    });
    setBusy(false);
    setAlert(err);
    if (!err && !initial) setV({ name: '', kind: '', startsOn: '', endsOn: '', locationKind: '', location: '', about: '' });
  };

  return (
    <form className="event-form" onSubmit={(e) => void submit(e)} noValidate>
      <Field id={id('name')} label="Event name" hint="Printed on certificates, e.g. Hack Coimbatore 2026." error={errors.name}>
        {(a) => <input {...a} className="input" value={v.name} onChange={set('name')} />}
      </Field>
      <Field id={id('kind')} label="Kind" error={errors.kind}>
        {(a) => (
          <select {...a} className="input" value={v.kind} onChange={set('kind')}>
            <option value="" disabled>
              Choose one
            </option>
            {EVENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {eventKindWord(k)}
              </option>
            ))}
          </select>
        )}
      </Field>
      <div className="event-form__pair">
        <Field id={id('startsOn')} label="Starts (optional)">
          {(a) => <input {...a} className="input num" type="date" value={v.startsOn} onChange={set('startsOn')} />}
        </Field>
        <Field id={id('endsOn')} label="Ends (optional)" error={errors.endsOn}>
          {(a) => <input {...a} className="input num" type="date" value={v.endsOn} min={v.startsOn || undefined} onChange={set('endsOn')} />}
        </Field>
      </div>
      <Field id={id('locationKind')} label="Where (optional)">
        {(a) => (
          <select {...a} className="input" value={v.locationKind} onChange={set('locationKind')}>
            <option value="">Not stated</option>
            {LOCATION_KINDS.map((k) => (
              <option key={k} value={k}>
                {locationWord(k)}
              </option>
            ))}
          </select>
        )}
      </Field>
      {v.locationKind && v.locationKind !== 'online' && (
        <Field id={id('location')} label="Place (optional)" hint="Venue and city.">
          {(a) => <input {...a} className="input" value={v.location} onChange={set('location')} />}
        </Field>
      )}
      <Field id={id('about')} label="About (optional)" hint="One or two lines for your team.">
        {(a) => <textarea {...a} className="input" value={v.about} maxLength={2000} onChange={set('about')} />}
      </Field>
      <FormAlert message={alert} />
      <div className="event-form__actions">
        <Button type="submit" variant="primary" busy={busy}>
          {submitLabel}
        </Button>
        {onCancel && <Button onClick={onCancel}>Cancel</Button>}
      </div>
    </form>
  );
}
