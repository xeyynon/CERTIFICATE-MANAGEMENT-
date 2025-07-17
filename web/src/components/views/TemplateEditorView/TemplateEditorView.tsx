import { useParams } from 'react-router';
import { getTemplate } from '../../../api/templates';
import { useDocumentTitle } from '../../../hooks/useDocumentTitle';
import { useLoad } from '../../../hooks/useLoad';
import { ButtonLink } from '../../atoms/ButtonLink/ButtonLink';
import { ErrorBlock } from '../../molecules/ErrorBlock/ErrorBlock';
import { StateBlock } from '../../molecules/StateBlock/StateBlock';
import { TemplateWorkspace } from '../TemplateWorkspace/TemplateWorkspace';

/** /templates/:id: loads the template and its latest version, then hands over to the editor. */
export function TemplateEditorView() {
  const id = useParams().id ?? '';
  const { result, retry, setData } = useLoad(`template:${id}`, (signal) => getTemplate(id, signal));
  useDocumentTitle(result.state === 'ok' ? result.data.name : 'Template');
  if (result.state === 'loading') return <StateBlock kind="loading" title="Loading the template…" />;
  if (result.state === 'error') {
    if (result.error.status === 404)
      return (
        <StateBlock kind="empty" title="Template not found" action={<ButtonLink to="/templates">Back to templates</ButtonLink>}>
          <p>It may have been removed, or the link is wrong.</p>
        </StateBlock>
      );
    return <ErrorBlock what="the template" error={result.error} onRetry={retry} />;
  }
  return <TemplateWorkspace key={id} detail={result.data} onSaved={setData} />;
}
