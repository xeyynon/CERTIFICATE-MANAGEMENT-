import { useState, type FormEvent } from 'react';
import type { Event } from '../../../api/events';
import { CERT_STATUSES, type CertFilters } from '../../../lib/certFilters';
import { statusView } from '../../../lib/status';
import { Button } from '../../atoms/Button/Button';
import { RoleOptions } from '../../atoms/RoleOptions/RoleOptions';
import { Field } from '../../molecules/Field/Field';
import './CertificateFilters.css';

type Props = { value: CertFilters; events: Event[]; onApply: (f: CertFilters) => void; onClear: () => void };

/** Search and filters; applied on submit (Enter or the button), so typing doesn't fire a request per key. */
export function CertificateFilters({ value, events, onApply, onClear }: Props) {
  const [f, setF] = useState(value);
  const set = (k: keyof CertFilters) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onApply(f);
  };
  return (
    <form className="cert-filters" role="search" onSubmit={submit}>
      <Field id="f-q" label="Name or e-mail">
        {(a) => <input {...a} className="input" type="search" enterKeyHint="search" autoCapitalize="none" value={f.q} onChange={set('q')} />}
      </Field>
      <Field id="f-event" label="Event">
        {(a) => (
          <select {...a} className="input" value={f.eventId} onChange={set('eventId')}>
            <option value="">All events</option>
            {events.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field id="f-role" label="Role">
        {(a) => <input {...a} className="input" list="f-roles" value={f.role} onChange={set('role')} />}
      </Field>
      <RoleOptions id="f-roles" />
      <Field id="f-status" label="Status">
        {(a) => (
          <select {...a} className="input" value={f.status} onChange={set('status')}>
            <option value="">Any status</option>
            {CERT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {statusView(s).word}
              </option>
            ))}
          </select>
        )}
      </Field>
      <div className="cert-filters__actions">
        <Button type="submit" variant="primary">
          Search
        </Button>
        <Button
          onClick={() => {
            setF({ eventId: '', role: '', status: '', q: '' });
            onClear();
          }}
        >
          Clear
        </Button>
      </div>
    </form>
  );
}
