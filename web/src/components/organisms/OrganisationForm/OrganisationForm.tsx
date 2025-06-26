import { useState, type FormEvent } from 'react';
import type { OrganisationInput } from '../../../api/session';
import { ORGANISATION_KINDS, orgKindWord, type OrganisationKind } from '../../../lib/catalog';
import { optionalEmailError, requiredError, websiteError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import './OrganisationForm.css';

type Values = { name: string; kind: OrganisationKind | ''; website: string; contactEmail: string };
type Props = {
  idPrefix: string;
  initial?: Partial<Values>;
  submitLabel: string;
  /** Resolves to an error sentence, or null when saved. */
  onSubmit: (v: OrganisationInput) => Promise<string | null>;
};

/** The issuer's public profile: name and kind are shown on certificates and the verify page. */
export function OrganisationForm({ idPrefix, initial, submitLabel, onSubmit }: Props) {
  const [v, setV] = useState<Values>({ name: '', kind: '', website: '', contactEmail: '', ...initial });
  const [errors, setErrors] = useState<Partial<Record<keyof Values, string | null>>>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof Values) => (e: { target: { value: string } }) => setV((x) => ({ ...x, [k]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next = {
      name: requiredError(v.name, "the organisation's name"),
      kind: v.kind ? null : 'Choose what kind of organisation this is',
      website: websiteError(v.website),
      contactEmail: optionalEmailError(v.contactEmail),
    };
    setErrors(next);
    const first = (['name', 'kind', 'website', 'contactEmail'] as const).find((k) => next[k]);
    if (first || !v.kind) {
      document.getElementById(`${idPrefix}-${first ?? 'kind'}`)?.focus();
      return;
    }
    setBusy(true);
    setAlert(null);
    const err = await onSubmit({
      name: v.name.trim(),
      kind: v.kind,
      ...(v.website.trim() ? { website: v.website.trim() } : {}),
      ...(v.contactEmail.trim() ? { contactEmail: v.contactEmail.trim() } : {}),
    });
    setBusy(false);
    setAlert(err);
  };

  return (
    <form className="org-form" onSubmit={(e) => void submit(e)} noValidate>
      <Field id={`${idPrefix}-name`} label="Organisation name" hint="As it should appear on certificates and the verify page." error={errors.name}>
        {(a) => <input {...a} className="input" autoComplete="organization" value={v.name} onChange={set('name')} />}
      </Field>
      <Field id={`${idPrefix}-kind`} label="Kind of organisation" hint="Shown beside the name when someone checks a certificate." error={errors.kind}>
        {(a) => (
          <select {...a} className="input" value={v.kind} onChange={set('kind')}>
            <option value="" disabled>
              Choose one
            </option>
            {ORGANISATION_KINDS.map((k) => (
              <option key={k} value={k}>
                {orgKindWord(k)}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field id={`${idPrefix}-website`} label="Website (optional)" hint="Shown on the verify page so people can check who you are." error={errors.website}>
        {(a) => <input {...a} className="input" type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" placeholder="https://" value={v.website} onChange={set('website')} />}
      </Field>
      <Field id={`${idPrefix}-contactEmail`} label="Contact e-mail (optional)" hint="For your records. Not shown on certificates or the verify page." error={errors.contactEmail}>
        {(a) => <input {...a} className="input" type="email" autoCapitalize="none" autoCorrect="off" value={v.contactEmail} onChange={set('contactEmail')} />}
      </Field>
      <FormAlert message={alert} />
      <Button type="submit" variant="primary" busy={busy}>
        {submitLabel}
      </Button>
    </form>
  );
}
