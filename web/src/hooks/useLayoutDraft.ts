// The editor's unsaved copy of a template layout. Every change goes through lib/layout.ts, so fields
// always stay on the page. Removing a field can be undone until the next removal or save.
import { useCallback, useMemo, useState } from 'react';
import { clampField, newField, nudge, type LayoutField, type PageSize, type TemplateLayout } from '../lib/layout';

type Draft = { layout: TemplateLayout; selected: number | null; removed: { field: LayoutField; index: number } | null };

export function useLayoutDraft(saved: TemplateLayout, page: PageSize) {
  const [draft, setDraft] = useState<Draft>({ layout: saved, selected: saved.fields.length ? 0 : null, removed: null });
  const dirty = useMemo(() => JSON.stringify(draft.layout) !== JSON.stringify(saved), [draft.layout, saved]);

  const setFields = (fn: (fields: LayoutField[]) => LayoutField[], extra: Partial<Draft> = {}) =>
    setDraft((d) => ({ ...d, ...extra, layout: { ...d.layout, fields: fn(d.layout.fields) } }));

  const select = useCallback((i: number | null) => setDraft((d) => ({ ...d, selected: i })), []);

  const update = useCallback(
    (i: number, patch: Partial<LayoutField>) =>
      setFields((fs) => fs.map((f, j) => (j === i ? clampField({ ...f, ...patch } as LayoutField, page) : f))),
    [page],
  );

  /** Places field i at an absolute position (drag uses the start position + total delta). */
  const place = useCallback(
    (i: number, x: number, y: number) => setFields((fs) => fs.map((f, j) => (j === i ? clampField({ ...f, x, y }, page) : f))),
    [page],
  );

  /** The moved field when the key was an arrow, else null (the key is not handled). */
  const nudgeField = useCallback(
    (i: number, key: string, shift: boolean): LayoutField | null => {
      const f = draft.layout.fields[i];
      const next = f ? nudge(f, key, shift, page) : null;
      if (!next) return null;
      setFields((fs) => fs.map((g, j) => (j === i ? next : g)));
      return next;
    },
    [draft.layout.fields, page],
  );

  const add = useCallback(
    (key: string) =>
      setDraft((d) => ({
        ...d,
        selected: d.layout.fields.length,
        layout: { ...d.layout, fields: [...d.layout.fields, newField(key, page)] },
      })),
    [page],
  );

  const remove = useCallback(
    (i: number) =>
      setDraft((d) => {
        const field = d.layout.fields[i];
        if (!field) return d;
        const fields = d.layout.fields.filter((_, j) => j !== i);
        return { layout: { ...d.layout, fields }, selected: fields.length ? Math.min(i, fields.length - 1) : null, removed: { field, index: i } };
      }),
    [],
  );

  const undoRemove = useCallback(
    () =>
      setDraft((d) => {
        if (!d.removed) return d;
        const fields = [...d.layout.fields];
        fields.splice(d.removed.index, 0, d.removed.field);
        return { layout: { ...d.layout, fields }, selected: d.removed.index, removed: null };
      }),
    [],
  );

  const setShowVerifyDomain = useCallback(
    (on: boolean) => setDraft((d) => ({ ...d, layout: { ...d.layout, showVerifyDomain: on } })),
    [],
  );

  /** After a save: take the server's copy, keep the selection when it still exists. */
  const reset = useCallback(
    (layout: TemplateLayout) =>
      setDraft((d) => ({ layout, selected: d.selected !== null && d.selected < layout.fields.length ? d.selected : null, removed: null })),
    [],
  );

  return { ...draft, dirty, select, update, place, nudgeField, add, remove, undoRemove, setShowVerifyDomain, reset };
}
