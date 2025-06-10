// Templates and template versions, lane 4. Positions are PDF points (lib/layout.ts).
import type { TemplateLayout } from '../lib/layout';
import { request } from './client';
import type { Page } from './paging';
import { pageQuery } from './paging';

export type TemplateSummary = {
  id: string;
  name: string;
  defaultRole?: string | null;
  createdAt?: string | null;
  latestVersion: { id: string; version: number } | null;
};
export type TemplateVersion = {
  id: string;
  version: number;
  pageWidthPt: number;
  pageHeightPt: number;
  layout: TemplateLayout;
  /** True when a batch uses this version: saving the layout then makes a new version. */
  usedByBatches?: boolean;
};
export type TemplateDetail = { id: string; name: string; defaultRole?: string | null; createdAt?: string | null; latestVersion: TemplateVersion };
export type SavedLayout = { templateId: string; versionId: string; version: number; newVersion: boolean };

export const getTemplate = (id: string, signal?: AbortSignal) => request<TemplateDetail>(`/api/templates/${encodeURIComponent(id)}`, { signal });

export const listTemplates = (cursor: string | null, signal?: AbortSignal) =>
  request<Page<TemplateSummary>>(`/api/templates${pageQuery(cursor)}`, { signal });

export function uploadTemplate(name: string, file: File, defaultRole: string) {
  const body = new FormData();
  body.set('name', name);
  if (defaultRole.trim()) body.set('defaultRole', defaultRole.trim());
  body.set('file', file);
  return request<{ id: string; name: string; version: number; versionId: string }>('/api/templates', { method: 'POST', body });
}

export const saveLayout = (templateId: string, layout: TemplateLayout) =>
  request<SavedLayout>(`/api/templates/${encodeURIComponent(templateId)}/layout`, { method: 'PUT', body: { layout } });

/** A new template with the same background and layout, version 1 (W3). */
export const copyTemplate = (id: string) =>
  request<{ id: string; name: string; version: number; versionId?: string }>(`/api/templates/${encodeURIComponent(id)}/copy`, { method: 'POST', body: {} });

/** Same-origin image URL; the session cookie goes with it. */
export const backgroundUrl = (versionId: string) => `/api/template-versions/${encodeURIComponent(versionId)}/background`;

/**
 * The server's own PDF of the saved layout (DEC-006: one renderer). Without values it fills samples;
 * the wizard's review passes the first recipient's values so it shows that real certificate.
 */
export const previewPdf = (versionId: string, values?: Record<string, string>, signal?: AbortSignal) =>
  request<Blob>(`/api/template-versions/${encodeURIComponent(versionId)}/preview`, {
    method: 'POST',
    body: values ? { values } : {},
    expect: 'blob',
    signal,
  });
