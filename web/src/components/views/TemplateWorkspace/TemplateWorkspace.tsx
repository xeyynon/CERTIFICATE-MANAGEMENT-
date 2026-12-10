import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { backgroundUrl, getTemplate, saveLayout, type TemplateDetail } from '../../../api/templates';
import { useLayoutDraft } from '../../../hooks/useLayoutDraft';
import { usePreview } from '../../../hooks/usePreview';
import { useSession } from '../../../hooks/useSession';
import { errorSentence } from '../../../lib/errors';
import { pageSizeName } from '../../../lib/layout';
import { Button } from '../../atoms/Button/Button';
import { FormAlert } from '../../molecules/FormAlert/FormAlert';
import { PageHeader } from '../../molecules/PageHeader/PageHeader';
import { FieldCanvas } from '../../organisms/FieldCanvas/FieldCanvas';
import { FieldPanel } from '../../organisms/FieldPanel/FieldPanel';
import { PreviewPane } from '../../organisms/PreviewPane/PreviewPane';
import './TemplateWorkspace.css';

type Props = { detail: TemplateDetail; onSaved: (d: TemplateDetail) => void };

/** The field editor: place fields in PDF points, save, then preview the server's PDF. */
export function TemplateWorkspace({ detail, onSaved }: Props) {
  const { expire } = useSession();
  const v = detail.latestVersion;
  const page = useMemo(() => ({ widthPt: v.pageWidthPt, heightPt: v.pageHeightPt }), [v.pageWidthPt, v.pageHeightPt]);
  const draft = useLayoutDraft(v.layout, page);
  const { preview, run } = usePreview(v.id);
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);

  // Closing the tab with unsaved changes asks first (in-app links don't; see the report).
  useEffect(() => {
    if (!draft.dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [draft.dirty]);

  // aria-disabled, not disabled, while there is nothing to save: focus stays on the button after a save.
  const save = async () => {
    if (!draft.dirty) return;
    setSaving(true);
    setSaveError(null);
    setSaveNote('');
    const r = await saveLayout(detail.id, draft.layout);
    if (!r.ok) {
      setSaving(false);
      if (r.error.status === 401) return expire();
      setSaveError(
        r.error.code === 'INVALID_LAYOUT'
          ? 'The server refused this layout: a field is outside the page or has a value it does not accept. Check the positions and sizes.'
          : `Couldn't save the layout. ${errorSentence(r.error)}`,
      );
      return;
    }
    const fresh = await getTemplate(detail.id);
    setSaving(false);
    const next: TemplateDetail = fresh.ok
      ? fresh.data
      : { ...detail, latestVersion: { ...v, id: r.data.versionId, version: r.data.version, layout: draft.layout, usedByBatches: false } };
    draft.reset(next.latestVersion.layout);
    onSaved(next);
    setSaveNote(
      r.data.newVersion
        ? `Saved as version ${r.data.version}. Version ${v.version} is used by a batch, so it stays as it was.`
        : `Saved version ${r.data.version}.`,
    );
  };

  return (
    <div className="workspace">
      <PageHeader
        title={detail.name}
        actions={
          <Button variant="primary" busy={saving} aria-disabled={!draft.dirty || undefined} onClick={() => void save()} aria-describedby="save-state">
            Save layout
          </Button>
        }
      >
        <p>
          <Link to="/templates">Templates</Link> · version {v.version} · {pageSizeName(page)}
        </p>
      </PageHeader>
      <p id="save-state" className="workspace__state" role="status">
        {draft.dirty ? 'Unsaved changes.' : saveNote || 'All changes saved.'}
        {v.usedByBatches && draft.dirty && ` A batch uses version ${v.version}, so saving makes version ${v.version + 1}.`}
      </p>
      <FormAlert message={saveError} />
      <div className="workspace__grid">
        <div className="workspace__stage">
          <FieldCanvas
            page={page}
            backgroundSrc={backgroundUrl(v.id)}
            fields={draft.layout.fields}
            selected={draft.selected}
            onSelect={draft.select}
            onPlace={draft.place}
            onNudge={draft.nudgeField}
          />
          <p className="workspace__help">
            Drag a field, or select it and use the arrow keys: 1 point per press, 10 with Shift. The boxes only show positions; the preview shows the real result.
          </p>
        </div>
        <FieldPanel
          fields={draft.layout.fields}
          selected={draft.selected}
          onSelect={draft.select}
          onUpdate={draft.update}
          onRemove={draft.remove}
          onAdd={draft.add}
          removed={draft.removed?.field ?? null}
          onUndoRemove={draft.undoRemove}
          showVerifyDomain={draft.layout.showVerifyDomain}
          onShowVerifyDomain={draft.setShowVerifyDomain}
        />
      </div>
      <PreviewPane
        idPrefix="editor-preview"
        preview={preview}
        onRun={() => void run()}
        disabledReason={draft.dirty ? 'Save the layout first: the preview is rendered by the server from the saved layout.' : null}
        note={`Rendered by the server from version ${v.version}, with sample values. Its QR code leads to "not found".`}
        frameTitle={`Preview of version ${v.version} (PDF)`}
      />
    </div>
  );
}
