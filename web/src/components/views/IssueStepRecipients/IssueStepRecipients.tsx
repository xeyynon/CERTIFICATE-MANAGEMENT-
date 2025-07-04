import { useState, type FormEvent } from 'react';
import { createRun } from '../../../api/batches';
import type { Event } from '../../../api/events';
import { useSession } from '../../../hooks/useSession';
import { defaultRunName } from '../../../lib/catalog';
import { EMAIL_BODY_MAX, EMAIL_PLACEHOLDERS, EMAIL_SUBJECT_MAX, emailTextError } from '../../../lib/email';
import { errorSentence } from '../../../lib/errors';
import { missingRequired, type Preset } from '../../../lib/presets';
import { missingColumns, parseSample, type Rule } from '../../../lib/rules';
import { readRowErrors, type RowError } from '../../../lib/rowErrors';
import { fileTypeError, requiredError, SHEET_FORMATS, SHEET_MAX_MB, SHEET_MAX_ROWS, sheetLinkError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { RowErrorTable } from '../../organisms/RowErrorTable/RowErrorTable';
import '../IssueView/IssueStep.css';

type Props = {
  event: Event;
  role: string;
  templateVersionId: string;
  preset: Preset | null;
  /** The event's current rules: their columns must be in the list. */
  rules: Rule[];
  onBack: () => void;
  onCreated: (runId: string) => void;
};
type Errors = { name?: string | null; file?: string | null; rows?: string | null; link?: string | null; email?: string | null };

const EXAMPLE = 'name,email\nप्रिया शर्मा,priya@example.org\nKarthikeyan S,karthik@example.org';
// 400 INVALID_SOURCE_URL and 422 SOURCE_UNREADABLE, each with detail.reason (P3 batches/sources.ts).
const LINK_REASONS: Record<string, string> = {
  not_a_url: 'This is not a web address.',
  not_https: 'Use the https:// link.',
  credentials_in_url: 'Leave the user name and password out of the link.',
  port_not_allowed: 'This link uses a port that is not allowed; copy it again from Google Sheets.',
  host_not_allowed: 'Only Google Sheets links (docs.google.com) can be read.',
  not_a_csv_link: 'This is not a CSV link. In Google Sheets choose File, then Share, then Publish to web, and pick Comma-separated values (.csv).',
  redirect_not_allowed: "The sheet isn't published: Google asked for a sign-in. Publish it to the web (sharing is not enough), then try again.",
  too_many_redirects: "The link redirected too many times. Copy the published CSV link again.",
  http_status: "Google didn't send the sheet. Check that it is still published, then try again.",
  not_csv: "Google sent something that isn't CSV. Choose Comma-separated values (.csv) when publishing.",
  timeout: 'Google took more than 10 seconds to send the sheet. Try again.',
  network: "Google Sheets couldn't be reached. Try again in a minute.",
};
const linkProblem = (code: string, detail: unknown): string | null => {
  if (code !== 'INVALID_SOURCE_URL' && code !== 'SOURCE_UNREADABLE') return null;
  return LINK_REASONS[String((detail as { reason?: unknown } | null)?.reason)] ?? "The sheet couldn't be read from this link.";
};
const quoteList = (cols: string[]) => cols.map((c) => `"${c}"`).join(', ');

/** Step 3: the people. The server checks every row; any error lists them all and nothing is saved. */
export function IssueStepRecipients({ event, role, templateVersionId, preset, rules, onBack, onCreated }: Props) {
  const { expire } = useSession();
  const [mode, setMode] = useState<'upload' | 'paste' | 'link'>('upload');
  const [link, setLink] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState('');
  const [name, setName] = useState(defaultRunName(event.name, role));
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<RowError[] | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next: Errors = {
      name: requiredError(name, 'a name for this run'),
      file: mode === 'upload' ? fileTypeError(file?.name, SHEET_FORMATS) : null,
      rows: mode === 'paste' ? pasteError(rows, preset, rules) : null,
      link: mode === 'link' ? sheetLinkError(link) : null,
      email: emailTextError(subject, body),
    };
    setErrors(next);
    const firstId = next.name ? 'w-name' : next.file ? 'w-file' : next.rows ? 'w-rows' : next.link ? 'w-link' : next.email ? 'w-body' : null;
    if (firstId) {
      if (next.email) (document.getElementById('w-email') as HTMLDetailsElement | null)?.setAttribute('open', '');
      document.getElementById(firstId)?.focus();
      return;
    }
    setBusy(true);
    setAlert(null);
    setRowErrors(null);
    const common = { name: name.trim(), eventId: event.id, templateVersionId, role: role.trim(), emailSubject: subject, emailBody: body };
    const r = await createRun(mode === 'upload' && file ? { ...common, file } : mode === 'link' ? { ...common, sourceUrl: link.trim() } : { ...common, rows });
    setBusy(false);
    if (r.ok) return onCreated(r.data.id);
    if (r.error.status === 401) return expire();
    const list = r.error.code === 'INVALID_ROWS' ? readRowErrors(r.error.detail) : null;
    const badLink = mode === 'link' ? linkProblem(r.error.code, r.error.detail) : null;
    if (badLink) {
      setErrors({ link: badLink });
      document.getElementById('w-link')?.focus();
    } else if (list && list.length) {
      setRowErrors(list);
      setAlert('The list has problems, shown below. Nothing was saved.');
    } else if (r.error.status === 413) setAlert(`The file is larger than ${SHEET_MAX_MB} MB. Split it into smaller runs.`);
    else if (r.error.status === 404) setAlert('The event or template is no longer there. Go back and choose again.');
    else setAlert(`Couldn't check the list. ${errorSentence(r.error)}`);
  };

  return (
    <form className="step" onSubmit={(e) => void submit(e)} noValidate>
      <p className="step__note">
        Row 1 is the header. <code>name</code> is required; <code>email</code> is needed to send the certificate by e-mail; <code>id</code> (such as a roll
        number) is optional. Any other column can be printed on the template. Up to {SHEET_MAX_ROWS.toLocaleString('en-IN')} rows; the same person twice is an
        error.
      </p>
      {(preset?.requiredColumns.length || rules.length > 0) && (
        <p className="step__note">
          {preset && preset.requiredColumns.length > 0 && `The ${preset.label} preset needs: ${quoteList(preset.requiredColumns)}. `}
          {rules.length > 0 && `The event's rules check ${quoteList(missingColumns(rules, []))}: the header must use these exact names.`}
        </p>
      )}
      <div className="step__seg" role="group" aria-label="How to add the people">
        <button type="button" aria-pressed={mode === 'upload'} onClick={() => setMode('upload')}>
          Upload a file
        </button>
        <button type="button" aria-pressed={mode === 'paste'} onClick={() => setMode('paste')}>
          Paste rows
        </button>
        <button type="button" aria-pressed={mode === 'link'} onClick={() => setMode('link')}>
          Google Sheet link
        </button>
      </div>
      {mode === 'link' && (
        <Field
          id="w-link"
          label="Published Google Sheet link"
          hint="In Google Sheets: File, then Share, then Publish to web; choose the sheet and Comma-separated values (.csv), then copy the link. The sheet is read once, now; later edits in Google Sheets don't change this run."
          error={errors.link}
        >
          {(a) => <input {...a} className="input" type="url" inputMode="url" autoCapitalize="none" spellCheck={false} value={link} onChange={(e) => setLink(e.target.value)} />}
        </Field>
      )}
      {mode === 'link' ? null : mode === 'upload' ? (
        <Field id="w-file" label="Recipient file" hint={`${SHEET_FORMATS.words}, up to ${SHEET_MAX_MB} MB.`} error={errors.file}>
          {(a) => <input {...a} className="input" type="file" accept={SHEET_FORMATS.accept} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />}
        </Field>
      ) : (
        <Field id="w-rows" label="Rows" hint="Copy the cells from Excel or Google Sheets (tab-separated), or type CSV: one person per line, commas or semicolons between columns." error={errors.rows}>
          {(a) => <textarea {...a} className="input step__paste num" rows={8} spellCheck={false} placeholder={EXAMPLE} value={rows} onChange={(e) => setRows(e.target.value)} />}
        </Field>
      )}
      <Field id="w-name" label="Name of this run" hint="For your team; recipients don't see it." error={errors.name}>
        {(a) => <input {...a} className="input" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <details id="w-email" className="step__more">
        <summary>E-mail to recipients (optional)</summary>
        <div className="step__more-body">
          <p className="step__note">
            Leave both empty to send the default e-mail, which names your organisation, the event and the role. Placeholders:{' '}
            {EMAIL_PLACEHOLDERS.map((p, i) => (
              <span key={p}>
                {i > 0 && ', '}
                <code>{`{{${p}}}`}</code>
              </span>
            ))}
            . The holder's link is always added.
          </p>
          <Field id="w-subject" label="Subject">
            {(a) => <input {...a} className="input" maxLength={EMAIL_SUBJECT_MAX} value={subject} onChange={(e) => setSubject(e.target.value)} />}
          </Field>
          <Field id="w-body" label="Message" error={errors.email}>
            {(a) => <textarea {...a} className="input" rows={6} maxLength={EMAIL_BODY_MAX} value={body} onChange={(e) => setBody(e.target.value)} />}
          </Field>
        </div>
      </details>
      <FormAlert message={alert} />
      <div className="step__actions">
        <Button onClick={onBack}>Back</Button>
        <Button type="submit" variant="primary" busy={busy}>
          {busy ? 'Checking every row…' : 'Check the list and continue'}
        </Button>
      </div>
      {rowErrors && <RowErrorTable errors={rowErrors} />}
    </form>
  );
}

/** Pasted rows: present, and with the columns the preset and the rules need (checked before uploading). */
function pasteError(rows: string, preset: Preset | null, rules: Rule[]): string | null {
  if (!rows.trim()) return 'Paste the rows, starting with the header row';
  const { header } = parseSample(rows);
  const needed = [...missingRequired(preset, header), ...missingColumns(rules, header)];
  const unique = [...new Set(needed)];
  return unique.length ? `The header row has no ${quoteList(unique)} column${unique.length > 1 ? 's' : ''}, which ${unique.length > 1 ? 'are' : 'is'} needed here` : null;
}
