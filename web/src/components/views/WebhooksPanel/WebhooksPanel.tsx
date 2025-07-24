import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { createWebhook, listWebhooks, type NewWebhook, type WebhookEvent } from '../../../api/developers';
import { useLoad } from '../../../hooks/useLoad';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { formatDate } from '../../../lib/format';
import { webhookUrlError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { SecretReveal } from '../../molecules/SecretReveal/SecretReveal';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { EVENT_WORDS, WebhookEvents } from '../../organisms/WebhookEvents/WebhookEvents';

// 422 URL_NOT_ALLOWED { detail: { reason } } (P2 partners/ssrf.ts).
const URL_PROBLEMS: Record<string, string> = {
  NOT_HTTPS: 'The address must start with https://',
  CREDENTIALS_IN_URL: 'Leave the user name and password out of the address.',
  BAD_URL: 'This is not a web address.',
  BLOCKED_ADDRESS: 'This address points to a private, local or cloud-metadata network, which is refused. Use a public https address.',
  UNRESOLVABLE: "This address's host name could not be found. Check the spelling.",
};
const urlProblem = (detail: unknown) => URL_PROBLEMS[String((detail as { reason?: unknown } | null)?.reason)] ?? 'This address is not allowed. Use a public https address.';

/** Webhooks: endpoints that are told when a certificate is issued or revoked. */
export function WebhooksPanel() {
  const { expire } = useSession();
  const hooks = useLoad('webhooks', (s) => listWebhooks(s));
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<WebhookEvent[]>(['certificate.issued', 'certificate.revoked']);
  const [errors, setErrors] = useState<{ url?: string | null; events?: string | null }>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<NewWebhook | null>(null);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next = { url: webhookUrlError(url), events: events.length ? null : 'Choose at least one event' };
    setErrors(next);
    if (next.url) return document.getElementById('hook-url')?.focus();
    if (next.events) return document.querySelector<HTMLInputElement>('input[name="hook-events"]')?.focus();
    setBusy(true);
    setAlert(null);
    const r = await createWebhook(url.trim(), events);
    setBusy(false);
    if (r.ok) {
      setFresh(r.data);
      setUrl('');
      hooks.refresh();
    } else if (r.error.status === 401) expire();
    else if (r.error.code === 'URL_NOT_ALLOWED') {
      setErrors({ url: urlProblem(r.error.detail) });
      document.getElementById('hook-url')?.focus();
    } else if (r.error.code === 'TOO_MANY_ENDPOINTS') setAlert('An organisation can have at most 10 webhooks. Delete one first.');
    else setAlert(`Couldn't add the webhook. ${errorSentence(r.error)}`);
  };

  return (
    <section className="sett__section" aria-labelledby="hooks-title">
      <h2 id="hooks-title" className="sett__h2">
        Webhooks
      </h2>
      <p className="sett__note">
        We POST a small JSON message (event, certificate ID, verify link; no names or e-mails) to your https address within seconds. Each message is signed:
        check <code className="sett__code">X-Webhook-Signature</code> (<code className="sett__code">t=…,v1=…</code>, HMAC-SHA256 of{' '}
        <code className="sett__code">t + "." + body</code> with the signing secret). Failed deliveries are retried for about a day.
      </p>
      {fresh ? (
        <SecretReveal
          title="Webhook added: copy its signing secret"
          label="Signing secret"
          secret={fresh.secret}
          use="Your receiver uses it to check that each message came from here."
          onDone={() => setFresh(null)}
        />
      ) : (
        <form className="sett__form" onSubmit={(e) => void create(e)} noValidate>
          <Field id="hook-url" label="Endpoint address" hint="https only; private and local network addresses are refused." error={errors.url}>
            {(a) => <input {...a} className="input" type="url" inputMode="url" autoCapitalize="none" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} />}
          </Field>
          <WebhookEvents name="hook-events" value={events} error={errors.events} onChange={setEvents} />
          <FormAlert message={alert} />
          <div>
            <Button type="submit" variant="primary" busy={busy}>
              Add the webhook
            </Button>
          </div>
        </form>
      )}
      {hooks.result.state === 'loading' && <StateBlock kind="loading" title="Loading webhooks…" />}
      {hooks.result.state === 'error' && <ErrorBlock what="the webhooks" error={hooks.result.error} onRetry={hooks.retry} />}
      {hooks.result.state === 'ok' && hooks.result.data.length === 0 && <p className="sett__note">No webhooks yet.</p>}
      {hooks.result.state === 'ok' && hooks.result.data.length > 0 && (
        <div className="table-wrap">
          <table className="table table--stack">
            <thead>
              <tr>
                <th scope="col">Endpoint</th>
                <th scope="col">Sends when</th>
                <th scope="col">State</th>
                <th scope="col">Added</th>
              </tr>
            </thead>
            <tbody>
              {hooks.result.data.map((h) => (
                <tr key={h.id}>
                  <td className="table__wrap" data-label="Endpoint">
                    <Link to={`/settings/developers/webhooks/${encodeURIComponent(h.id)}`} className="sett__code">
                      {h.url}
                    </Link>
                  </td>
                  <td className="table__wrap" data-label="Sends when">
                    {h.events.map((e) => EVENT_WORDS[e] ?? e).join('; ')}
                  </td>
                  <td data-label="State">{h.active ? 'On' : 'Paused'}</td>
                  <td className="num" data-label="Added">
                    {formatDate(h.createdAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
