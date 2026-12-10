import { useState, type FormEvent } from 'react';
import { fileTypeError, requiredError, TEMPLATE_FORMATS, TEMPLATE_MAX_MB } from '../../../lib/validate';
import { Button } from '../../atoms/Button/Button';
import { Field } from '../../molecules/Field/Field';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { RoleOptions } from '../../atoms/RoleOptions/RoleOptions';
import './TemplateUploadForm.css';

type Props = { onUpload: (name: string, file: File, defaultRole: string) => Promise<string | null> };

export function TemplateUploadForm({ onUpload }: Props) {
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [role, setRole] = useState('');
  const [errors, setErrors] = useState<{ name?: string | null; file?: string | null }>({});
  const [alert, setAlert] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next = { name: requiredError(name, 'a template name'), file: fileTypeError(file?.name, TEMPLATE_FORMATS) };
    setErrors(next);
    if (next.name || next.file || !file) {
      document.getElementById(next.name ? 'tpl-name' : 'tpl-file')?.focus();
      return;
    }
    setBusy(true);
    setAlert(null);
    const err = await onUpload(name.trim(), file, role);
    setBusy(false);
    setAlert(err);
  };

  return (
    <form className="tpl-upload" onSubmit={(e) => void submit(e)} noValidate>
      <Field id="tpl-name" label="Template name" hint="For your team, e.g. Hackathon winners 2026." error={errors.name}>
        {(a) => <input {...a} className="input" value={name} onChange={(e) => setName(e.target.value)} />}
      </Field>
      <Field
        id="tpl-file"
        label="Certificate design"
        hint={`A ${TEMPLATE_FORMATS.words} image, up to ${TEMPLATE_MAX_MB} MB: the design with empty spaces where names, dates and the QR code will go. Export a PDF design as an image first.`}
        error={errors.file}
      >
        {(a) => <input {...a} className="input" type="file" accept={TEMPLATE_FORMATS.accept} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />}
      </Field>
      <Field id="tpl-role" label="Usually for (optional)" hint="The role this design is for, e.g. Winner. The issue flow suggests it.">
        {(a) => <input {...a} className="input" list="tpl-roles" maxLength={80} value={role} onChange={(e) => setRole(e.target.value)} />}
      </Field>
      <RoleOptions id="tpl-roles" />
      <FormAlert message={alert} />
      <Button type="submit" variant="primary" busy={busy}>
        {busy ? 'Uploading…' : 'Upload and place fields'}
      </Button>
    </form>
  );
}
