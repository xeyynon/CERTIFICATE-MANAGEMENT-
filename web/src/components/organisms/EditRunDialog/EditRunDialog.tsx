import { useState, type FormEvent } from 'react';
import type { Run } from '../../../api/batches';
import { EMAIL_BODY_MAX, EMAIL_SUBJECT_MAX, emailTextError } from '../../../lib/email';
import { requiredError } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { Dialog } from '../../molecules/Dialog/Dialog';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';

type Edit = { name: string; emailSubject: string | null; emailBody: string | null };
type Props = { run: Run | null; onClose: () => void; onSave: (e: Edit) => Promise<string | null> };

/** A draft or returned run: its name and e-mail text. The people can't change; that needs a new run. */
export function EditRunDialog({ run, onClose, onSave }: Props) {
  return (
    <Dialog open={!!run} title="Edit the run" onClose={onClose}>
      {run && <EditForm run={run} onClose={onClose} onSave={onSave} />}
    </Dialog>
  );
}

function EditForm({ run, onClose, onSave }: { run: Run; onClose: () => void; onSave: Props['onSave'] }) {
  const [name, setName] = useState(run.name);
  const [subject, setSubject] = useState(run.emailSubject ?? '');
  const [body, setBody] = useState(run.emailBody ?? '');
  const [errors, setErrors] = useState<{ name?: string | null; email?: string | null }>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next = { name: requiredError(name, 'a name for this run'), email: emailTextError(subject, body) };
    setErrors(next);
    if (next.name || next.email) return document.getElementById(next.name ? 'edit-run-name' : 'edit-run-body')?.focus();
    setBusy(true);
    const failed = await onSave({ name: name.trim(), emailSubject: subject.trim() || null, emailBody: body.trim() || null });
    setBusy(false);
    setAlert(failed);
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="dialog__form">
      <p>To change who gets a certificate, start a new run; the list can't be edited.</p>
      <Field id="edit-run-name" label="Name of this run" error={errors.name}>
        {(a) => <input {...a} className="input" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field id="edit-run-subject" label="E-mail subject" hint="Empty = the default subject.">
        {(a) => <input {...a} className="input" maxLength={EMAIL_SUBJECT_MAX} value={subject} onChange={(e) => setSubject(e.target.value)} />}
      </Field>
      <Field id="edit-run-body" label="E-mail message" hint="Empty = the default message. The holder's link is always added." error={errors.email}>
        {(a) => <textarea {...a} className="input" rows={5} maxLength={EMAIL_BODY_MAX} value={body} onChange={(e) => setBody(e.target.value)} />}
      </Field>
      <FormAlert message={alert} />
      <div className="dialog__actions">
        <Button onClick={onClose}>Not now</Button>
        <Button type="submit" variant="primary" busy={busy}>
          Save changes
        </Button>
      </div>
    </form>
  );
}
