import { Link, useNavigate } from 'react-router';
import { useState } from 'react';
import { copyTemplate, listTemplates, uploadTemplate } from '../../../api/templates';
import { Button } from '../../atoms/Button/Button';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useMember } from '../../../hooks/useMember';
import { usePagedList } from '../../../hooks/usePagedList';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { formatDate, MISSING } from '../../../lib/format';
import { TEMPLATE_FORMATS, TEMPLATE_MAX_MB } from '../../../lib/validate';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { ListFooter } from '../../molecules/ListFooter/ListFooter';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { TemplateUploadForm } from '../../organisms/TemplateUploadForm/TemplateUploadForm';
import './TemplatesView.css';

export function TemplatesView() {
  useDocumentTitle('Templates');
  const addGate = useMember().can('issue');
  const { expire } = useSession();
  const navigate = useNavigate();
  const { list, loadMore, reload } = usePagedList('templates', listTemplates);

  const [copying, setCopying] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copy = async (id: string) => {
    setCopying(id);
    setCopyError(null);
    const r = await copyTemplate(id);
    setCopying(null);
    if (r.ok) navigate(`/templates/${encodeURIComponent(r.data.id)}`);
    else if (r.error.status === 401) expire();
    else setCopyError(`Couldn't copy the template. ${errorSentence(r.error)}`);
  };

  const upload = async (name: string, file: File, defaultRole: string) => {
    const r = await uploadTemplate(name, file, defaultRole);
    if (r.ok) {
      navigate(`/templates/${encodeURIComponent(r.data.id)}`);
      return null;
    }
    if (r.error.status === 401) {
      expire();
      return null;
    }
    const code = r.error.code;
    if (code === 'UNSUPPORTED_FILE_TYPE') return `This file isn't a ${TEMPLATE_FORMATS.words} image. Export the design as PNG or JPEG and upload that.`;
    if (code === 'IMAGE_DIMENSIONS_UNSUPPORTED') return 'This image is too small or too long and thin for a certificate. Use an image at least 300 pixels on its long side, no more than 3 times as long as it is wide.';
    if (code === 'IMAGE_TOO_LARGE') return 'This image has too many pixels. Export it at a smaller size and upload again.';
    if (code === 'INVALID_IMAGE') return "The image couldn't be read. It may be damaged; export it again and upload the new file.";
    if (r.error.status === 413) return `The file is larger than ${TEMPLATE_MAX_MB} MB. Export a smaller image.`;
    return `Couldn't upload the template. ${errorSentence(r.error)}`;
  };

  return (
    <>
      <PageHeader title="Templates">
        <p>Your certificate designs and where the name, role, event and QR code are printed. Make one per role, e.g. Winner and Participant; Copy starts from an existing one.</p>
      </PageHeader>
      <div className="templates">
        <section aria-labelledby="tpl-list-title">
          <h2 id="tpl-list-title" className="templates__h2">
            Your templates
          </h2>
          {list.state === 'loading' && <StateBlock kind="loading" title="Loading templates…" />}
          {list.state === 'error' && <ErrorBlock what="templates" error={list.error} onRetry={reload} />}
          {list.state === 'ok' && list.items.length === 0 && (
            <StateBlock kind="empty" title="No templates yet">
              <p>Upload a certificate design with the form. You'll then place the recipient's name, role, event and QR code on it.</p>
            </StateBlock>
          )}
          {list.state === 'ok' && list.items.length > 0 && (
            <>
              <table className="table table--stack">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Usually for</th>
                    <th scope="col">Version</th>
                    <th scope="col">Added</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((t) => (
                    <tr key={t.id}>
                      <td className="table__wrap" data-label="Name">
                        <Link to={`/templates/${encodeURIComponent(t.id)}`}>{t.name}</Link>
                      </td>
                      <td className="table__wrap" data-label="Usually for">
                        {t.defaultRole || MISSING}
                      </td>
                      <td className="num" data-label="Version">{t.latestVersion?.version ?? MISSING}</td>
                      <td className="num" data-label="Added">{formatDate(t.createdAt)}</td>
                      <td data-label="">
                        {addGate.ok && <Button variant="quiet" busy={copying === t.id} onClick={() => void copy(t.id)} aria-label={`Copy ${t.name}`}>
                          Copy
                        </Button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <FormAlert message={copyError} />
              <ListFooter shown={list.items.length} noun={['template', 'templates']} hasMore={!!list.nextCursor} more={list.more} onMore={loadMore} />
            </>
          )}
        </section>
        <section className="templates__add" aria-labelledby="tpl-add-title">
          <h2 id="tpl-add-title" className="templates__h2">
            Upload a template
          </h2>
          {addGate.ok ? <TemplateUploadForm onUpload={upload} /> : <p className="templates__note">{addGate.reason}.</p>}
        </section>
      </div>
    </>
  );
}
