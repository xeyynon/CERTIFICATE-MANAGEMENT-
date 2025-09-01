// Settings, Branding (Phase 3, S3): the organisation's logo and colour for the public pages and e-mails.
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { getBranding, updateBranding, uploadLogo, type Brand } from '../../../api/branding';
import type { ApiError } from '../../../api/client';
import { useBrandColors } from '../../../hooks/useBrand';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { useMember } from '../../../hooks/useMember';
import { useSession } from '../../../hooks/useSession';
import { brandErrorWords, inkOn, isHexColor, LOGO_FORMATS, LOGO_MAX_MB, ratioWords, rgbToHex } from '../../../lib/brand';
import { errorSentence } from '../../../lib/errors';
import { fileTypeError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { ConfirmDialog } from '../../molecules/ConfirmDialog/ConfirmDialog';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import './BrandingView.css';

/**
 * A colour token as #rrggbb (the AI-look rule keeps literal colours in tokens.css). Read through a computed
 * `color`, not the raw custom property: the production CSS minifier shortens six-digit hex values to three.
 */
function tokenHex(name: string): string | null {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`; // CSSOM: allowed by the CSP
  document.body.append(probe);
  const value = rgbToHex(getComputedStyle(probe).color);
  probe.remove();
  return value;
}

export function BrandingView() {
  useDocumentTitle('Settings: branding');
  const me = useMember();
  const gate = me.can('branding');
  const { result, retry, setData } = useLoad('branding', (s) => getBranding(s));
  return (
    <div className="sett">
      <section className="sett__section" aria-labelledby="brand-title">
        <h2 id="brand-title" className="sett__h2">
          Logo and colour
        </h2>
        <p className="sett__note">
          Shown on the page where anyone checks one of your certificates, on each person’s own certificate page, and at the top of certificate e-mails.
          The certificate PDF doesn’t change: its look comes from the template.
        </p>
        {result.state === 'loading' && <StateBlock kind="loading" title="Loading the logo and colour…" />}
        {result.state === 'error' && (
          <StateBlock kind="error" title="Couldn’t load the logo and colour" action={<Button onClick={retry}>Try again</Button>}>
            {errorSentence(result.error)}
          </StateBlock>
        )}
        {result.state === 'ok' &&
          (gate.ok ? (
            <>
              <LogoForm brand={result.data} onSaved={setData} />
              <ColourForm brand={result.data} onSaved={setData} />
            </>
          ) : (
            <ReadOnly brand={result.data} reason={gate.reason} />
          ))}
      </section>
    </div>
  );
}

/** Drawn with SVG attributes: the CSP forbids style attributes. */
function Swatch({ color }: { color: string }) {
  return (
    <svg className="branding__swatch" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="0.5" y="0.5" width="23" height="23" rx="3" fill={color} className="branding__swatch-edge" />
    </svg>
  );
}

function ReadOnly({ brand, reason }: { brand: Brand; reason: string }) {
  return (
    <div className="sett__panel">
      <p className="sett__note">{reason}.</p>
      <dl className="sett__facts">
        <dt>Logo</dt>
        <dd>{brand.logoUrl ? <img className="branding__logo" src={brand.logoUrl} alt={`${brand.name} logo`} /> : 'None: pages and e-mails show the name only'}</dd>
        <dt>Colour</dt>
        <dd>
          {brand.color ? (
            <span className="branding__color">
              <Swatch color={brand.color} />
              <code>{brand.color}</code>
            </span>
          ) : (
            'None: pages use the app’s own colour'
          )}
        </dd>
      </dl>
    </div>
  );
}

type Saved = (b: Brand) => void;

function useFailure() {
  const { expire } = useSession();
  return (verb: string, e: ApiError) => {
    if (e.status === 401) {
      expire();
      return null;
    }
    return `Couldn’t ${verb}. ${brandErrorWords(e.code, e.detail) ?? errorSentence(e)}`;
  };
}

function LogoForm({ brand, onSaved }: { brand: Brand; onSaved: Saved }) {
  const failure = useFailure();
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const err = fileTypeError(file?.name, LOGO_FORMATS) ?? (file && file.size > LOGO_MAX_MB * 1024 * 1024 ? `The file is over ${LOGO_MAX_MB} MB. Export it smaller.` : null);
    setFileError(err);
    setSaved('');
    if (err || !file) {
      input.current?.focus();
      return;
    }
    setBusy(true);
    setAlert(null);
    const r = await uploadLogo(file);
    setBusy(false);
    if (!r.ok) return setAlert(failure('upload the logo', r.error));
    onSaved(r.data);
    setFile(null);
    if (input.current) input.current.value = '';
    setSaved('Logo saved. Pages show it now; e-mails sent from now on show it too.');
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setRemoveError(null);
    const r = await updateBranding({ logo: null });
    setBusy(false);
    if (!r.ok) return setRemoveError(failure('remove the logo', r.error));
    setConfirming(false);
    onSaved(r.data);
    setSaved('Logo removed.');
  };

  return (
    <form className="sett__form branding__part" onSubmit={(e) => void submit(e)} noValidate aria-labelledby="brand-logo-title">
      <h3 id="brand-logo-title" className="sett__h3" tabIndex={-1}>
        Logo
      </h3>
      {brand.logoUrl ? (
        <img className="branding__logo" src={brand.logoUrl} alt={`Current logo of ${brand.name}`} />
      ) : (
        <p className="sett__note">No logo yet. Pages and e-mails show only your organisation’s name.</p>
      )}
      <Field
        id="brand-logo-file"
        label={brand.logoUrl ? 'Replace with' : 'Logo file'}
        hint={`${LOGO_FORMATS.words}, up to ${LOGO_MAX_MB} MB. It is resized to fit 512 × 512 px, and details stored in the file (camera, location) are removed. SVG isn’t accepted: export it as PNG.`}
        error={fileError}
      >
        {(a) => (
          <input
            {...a}
            ref={input}
            className="input"
            type="file"
            accept={LOGO_FORMATS.accept}
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setFileError(null);
            }}
          />
        )}
      </Field>
      <p role="status" className="sett__note">
        {saved}
      </p>
      <FormAlert message={alert} />
      <div className="sett__actions">
        <Button type="submit" busy={busy}>
          {busy ? 'Uploading…' : 'Upload logo'}
        </Button>
        {brand.logoUrl && (
          <Button variant="quiet" onClick={() => setConfirming(true)}>
            Remove logo
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={confirming}
        title="Remove the logo?"
        confirm="Remove logo"
        danger
        busy={busy}
        error={removeError}
        onConfirm={() => void remove()}
        onClose={() => setConfirming(false)}
        focusOnClose="brand-logo-title"
      >
        <p>
          The check page, certificate pages and new e-mails stop showing it. E-mails already sent show an empty space where it was. You can upload a logo again at
          any time.
        </p>
      </ConfirmDialog>
    </form>
  );
}

function ColourForm({ brand, onSaved }: { brand: Brand; onSaved: Saved }) {
  const failure = useFailure();
  const [value, setValue] = useState(brand.color ?? '');
  const [error, setError] = useState<string | null>(null);
  const [alert, setAlert] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState<'save' | 'clear' | null>(null);
  const sample = useRef<HTMLDivElement>(null);
  const inks = useMemo(() => [tokenHex('--brand-ink-light') ?? '', tokenHex('--brand-ink-dark') ?? ''] as const, []);
  const appColour = useMemo(() => tokenHex('--accent') ?? '', []);

  const typed = value.trim();
  const valid = isHexColor(typed);
  const choice = valid && inks.every(isHexColor) ? inkOn(typed, inks) : null;
  useBrandColors(sample, choice?.ink ? typed : null, choice?.ink);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setSaved('');
    if (!valid) {
      setError('Enter # and six hex digits (#rrggbb), or use Pick a colour.');
      document.getElementById('brand-color')?.focus();
      return;
    }
    if (choice && !choice.ink) {
      document.getElementById('brand-color')?.focus();
      return;
    }
    setError(null);
    setAlert(null);
    setBusy('save');
    const r = await updateBranding({ color: typed });
    setBusy(null);
    if (!r.ok) return setAlert(failure('save the colour', r.error));
    onSaved(r.data);
    setValue(r.data.color ?? '');
    setSaved('Colour saved.');
  };

  const clear = async () => {
    if (busy) return;
    setSaved('');
    setAlert(null);
    setBusy('clear');
    const r = await updateBranding({ color: null });
    setBusy(null);
    if (!r.ok) return setAlert(failure('remove the colour', r.error));
    onSaved(r.data);
    setValue('');
    setError(null);
    setSaved('Colour removed. Pages use the app’s own colour again.');
    // The Remove button is gone: keep focus on the form, never on <body> (UI-78).
    document.getElementById('brand-color')?.focus();
  };

  // A refused colour is shown at once, before saving: the same rule the server applies.
  const refusal = choice && choice.ink === null ? brandErrorWords('COLOR_LOW_CONTRAST', { best: choice.best }) : null;
  const fieldError = error ?? refusal;

  return (
    <form className="sett__form branding__part" onSubmit={(e) => void save(e)} noValidate aria-labelledby="brand-color-title">
      <h3 id="brand-color-title" className="sett__h3" tabIndex={-1}>
        Colour
      </h3>
      <p className="sett__note">
        Fills the main button on the check and certificate pages, and the line under the e-mail header. Text on it is white or dark, whichever is easier to read;
        a colour on which neither reaches 4.5:1 can’t be saved.
      </p>
      <div className="branding__color-row">
        <Field id="brand-color" label="Brand colour" hint={brand.color ? `Saved: ${brand.color}` : 'None saved: pages use the app’s own colour.'} error={fieldError}>
          {(a) => (
            <input
              {...a}
              className="input branding__hex num"
              value={value}
              maxLength={7}
              spellCheck={false}
              autoComplete="off"
              placeholder="#rrggbb"
              onChange={(e) => {
                setValue(e.target.value);
                setError(null);
              }}
            />
          )}
        </Field>
        <label className="branding__picker">
          <span className="field__label">Pick a colour</span>
          <input type="color" className="branding__picker-input" value={valid ? typed.toLowerCase() : appColour} onChange={(e) => setValue(e.target.value)} />
        </label>
      </div>
      {choice?.ink && (
        <div className="branding__preview" ref={sample}>
          <p className="sett__note">
            Preview: text on it is {choice.ink === inks[0] ? 'white' : 'dark'}, contrast {ratioWords(choice.ratio)}.
          </p>
          <span className="branding__sample" aria-hidden="true">
            Download PDF
          </span>
        </div>
      )}
      <p role="status" className="sett__note">
        {saved}
      </p>
      <FormAlert message={alert} />
      <div className="sett__actions">
        <Button type="submit" variant="primary" busy={busy === 'save'}>
          Save colour
        </Button>
        {brand.color && (
          <Button variant="quiet" busy={busy === 'clear'} onClick={() => void clear()}>
            Remove colour
          </Button>
        )}
      </div>
    </form>
  );
}
