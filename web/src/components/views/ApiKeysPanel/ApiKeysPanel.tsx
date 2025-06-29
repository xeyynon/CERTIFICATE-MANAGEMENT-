import { useState, type FormEvent } from 'react';
import { createApiKey, listApiKeys, revokeApiKey, type ApiKey, type NewApiKey } from '../../../api/developers';
import { useLoad } from '../../../hooks/useLoad';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { formatDateTime, orDash } from '../../../lib/format';
import { requiredError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { ConfirmDialog } from '../../molecules/ConfirmDialog/ConfirmDialog';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { SecretReveal } from '../../molecules/SecretReveal/SecretReveal';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';

/** API keys: create (the key is shown once), list with last use, revoke. */
export function ApiKeysPanel() {
  const { expire } = useSession();
  const keys = useLoad('api-keys', (s) => listApiKeys(s));
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<NewApiKey | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [focusAfter, setFocusAfter] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const err = requiredError(name, 'a name, such as the system that will use it');
    setNameError(err);
    if (err) return document.getElementById('key-name')?.focus();
    setBusy(true);
    setAlert(null);
    const r = await createApiKey(name.trim());
    setBusy(false);
    if (r.ok) {
      setFresh(r.data);
      setName('');
      keys.refresh();
    } else if (r.error.status === 401) expire();
    else setAlert(`Couldn't create the key. ${errorSentence(r.error)}`);
  };

  const revoke = async () => {
    if (!revoking || busy) return;
    setBusy(true);
    const r = await revokeApiKey(revoking.id);
    setBusy(false);
    if (!r.ok) {
      if (r.error.status === 401) return expire();
      return setRevokeError(`Couldn't revoke the key. ${errorSentence(r.error)}`);
    }
    setNote(`The key "${revoking.name}" was revoked. Requests with it are refused from now on.`);
    setFocusAfter('keys-title'); // the Revoke button goes away with the refresh (UI-78)
    setRevoking(null);
    keys.refresh();
  };

  return (
    <section className="sett__section" aria-labelledby="keys-title">
      <h2 id="keys-title" className="sett__h2" tabIndex={-1}>
        API keys
      </h2>
      <p className="sett__note">
        For your own systems, such as an LMS or HR tool. Send the key in the <code className="sett__code">x-api-key</code> header to{' '}
        <code className="sett__code">POST /api/partner/v1/verify</code> (check up to 1,000 certificate IDs) and{' '}
        <code className="sett__code">GET /api/partner/v1/certificates</code> (this organisation's certificates). About 10 requests a second per key.
      </p>
      {fresh ? (
        <SecretReveal title={`New key "${fresh.name}"`} label="API key" secret={fresh.key} use="Store it in the other system's secret settings, never in code." onDone={() => setFresh(null)} />
      ) : (
        <form className="sett__form" onSubmit={(e) => void create(e)} noValidate>
          <Field id="key-name" label="Key name" hint="Who or what uses it, so you know what breaks if you revoke it." error={nameError}>
            {(a) => <input {...a} className="input" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <FormAlert message={alert} />
          <div>
            <Button type="submit" variant="primary" busy={busy}>
              Create a key
            </Button>
          </div>
        </form>
      )}
      <p role="status" className="sett__note">
        {note}
      </p>
      {keys.result.state === 'loading' && <StateBlock kind="loading" title="Loading keys…" />}
      {keys.result.state === 'error' && <ErrorBlock what="the API keys" error={keys.result.error} onRetry={keys.retry} />}
      {keys.result.state === 'ok' && keys.result.data.length === 0 && <p className="sett__note">No keys yet. Partner systems can't call the API until you create one.</p>}
      {keys.result.state === 'ok' && keys.result.data.length > 0 && (
        <div className="table-wrap">
          <table className="table table--stack">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Starts with</th>
                <th scope="col">Created</th>
                <th scope="col">Last used</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {keys.result.data.map((k) => (
                <tr key={k.id}>
                  <td className="table__wrap" data-label="Name">
                    {k.name}
                  </td>
                  <td data-label="Starts with">
                    <span className="sett__code">cmk_{k.prefix}_…</span>
                  </td>
                  <td className="num" data-label="Created">
                    {formatDateTime(k.createdAt)}
                    {k.createdByName ? ` by ${k.createdByName}` : ''}
                  </td>
                  <td className="num" data-label="Last used">
                    {k.lastUsedAt ? formatDateTime(k.lastUsedAt) : 'Never'}
                  </td>
                  <td data-label="Status">{k.revokedAt ? `Revoked ${formatDateTime(k.revokedAt)}` : 'Active'}</td>
                  <td>
                    {!k.revokedAt && (
                      <Button
                        variant="quiet"
                        aria-label={`Revoke the key ${k.name}`}
                        onClick={() => {
                          setRevokeError(null);
                          setFocusAfter(null);
                          setRevoking(k);
                        }}
                      >
                        Revoke
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ConfirmDialog
        open={!!revoking}
        title={`Revoke the key "${orDash(revoking?.name)}"?`}
        confirm="Revoke the key"
        danger
        busy={busy}
        error={revokeError}
        onConfirm={() => void revoke()}
        onClose={() => setRevoking(null)}
        focusOnClose={focusAfter}
      >
        <p>Systems using it stop working at once. This can't be undone; create a new key to replace it.</p>
      </ConfirmDialog>
    </section>
  );
}
