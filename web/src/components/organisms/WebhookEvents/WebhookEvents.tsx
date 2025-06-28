import { WEBHOOK_EVENTS, type WebhookEvent } from '../../../api/developers';

export const EVENT_WORDS: Record<WebhookEvent, string> = {
  'certificate.issued': 'A certificate is issued',
  'certificate.revoked': 'A certificate is revoked',
};

type Props = { name: string; value: WebhookEvent[]; error?: string | null; onChange: (v: WebhookEvent[]) => void };

/** Which events an endpoint receives: checkboxes, at least one. */
export function WebhookEvents({ name, value, error, onChange }: Props) {
  return (
    <fieldset className="sett__choices" aria-describedby={error ? `${name}-error` : undefined}>
      <legend className="sett__legend">Send when</legend>
      {WEBHOOK_EVENTS.map((ev) => (
        <label key={ev} className="sett__choice">
          <input
            type="checkbox"
            name={name}
            value={ev}
            checked={value.includes(ev)}
            onChange={(e) => onChange(e.target.checked ? [...value, ev] : value.filter((x) => x !== ev))}
          />
          <span className="sett__choice-text">
            <span className="sett__choice-name">{EVENT_WORDS[ev]}</span>
            <span className="sett__choice-meta sett__code">{ev}</span>
          </span>
        </label>
      ))}
      {error && (
        <p id={`${name}-error`} className="field__error">
          {error}
        </p>
      )}
    </fieldset>
  );
}
