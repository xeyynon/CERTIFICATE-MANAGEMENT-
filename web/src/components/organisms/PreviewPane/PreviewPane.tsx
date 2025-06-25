import type { PreviewState } from '../../../hooks/usePreview';
import { errorSentence } from '../../../lib/errors';
import { formatDateTime } from '../../../lib/format';
import { Button } from '../../atoms/Button/Button';
import './PreviewPane.css';

type Props = {
  preview: PreviewState;
  onRun: () => void;
  /** What this preview is, e.g. "Rendered by the server from version 2, with sample values". */
  note: string;
  /** When set, the button is disabled and this says why (e.g. unsaved changes). */
  disabledReason?: string | null;
  frameTitle: string;
  idPrefix: string;
};

/**
 * The server's own PDF (DEC-006: one renderer, so this is exactly what recipients get) in an iframe
 * from a blob URL, plus a link to open it in a new tab (phones often can't show a PDF inline).
 */
export function PreviewPane({ preview, onRun, note, disabledReason, frameTitle, idPrefix }: Props) {
  return (
    <section className="preview" aria-labelledby={`${idPrefix}-title`}>
      <div className="preview__head">
        <h2 id={`${idPrefix}-title`} className="preview__h2">
          Preview
        </h2>
        <Button onClick={onRun} disabled={!!disabledReason} busy={preview.state === 'loading'} aria-describedby={`${idPrefix}-why`}>
          {preview.state === 'ok' ? 'Make a new preview' : 'Preview the PDF'}
        </Button>
      </div>
      <p id={`${idPrefix}-why`} className="preview__note">
        {disabledReason ?? note}
      </p>
      {preview.state === 'loading' && <p role="status">Rendering the preview…</p>}
      {preview.state === 'error' && (
        <p className="preview__error" role="alert">
          Couldn't render the preview. {errorSentence(preview.error)}
        </p>
      )}
      {preview.state === 'ok' && (
        <>
          <p className="preview__note num">
            Made {formatDateTime(new Date(preview.at).toISOString())}.{' '}
            <a href={preview.url} target="_blank" rel="noopener">
              Open the PDF in a new tab
            </a>{' '}
            (phones often can't show it below).
          </p>
          <iframe className="preview__frame" title={frameTitle} src={preview.url} />
        </>
      )}
    </section>
  );
}
