// Issue runs ("batches" in the API) and recipients, issuing and certificates (W1), e-mail delivery (W3).
import type { Approvals } from '../lib/approvals';
import type { BatchStatus, Progress } from '../lib/polling';
import type { RowError } from '../lib/rowErrors';
import { request } from './client';
import type { Page } from './paging';
import { pageQuery } from './paging';

export type Run = {
  id: string;
  name: string;
  status: BatchStatus;
  rowCount: number;
  eventId: string;
  role: string;
  templateVersionId: string;
  source?: 'upload' | 'paste' | 'url';
  emailSubject?: string | null;
  emailBody?: string | null;
  createdAt?: string | null;
  issueRequestedAt?: string | null;
  issuedAt?: string | null;
  eventName?: string | null;
  /** Phase 2. Who created the run (no one approves their own run). Requested from P1/P3 (p4-web.md). */
  createdBy?: string | null;
  /** Phase 2 (P1): copied from the policy at submit time. */
  approvalsRequired?: number | null;
  submittedAt?: string | null;
  submittedBy?: string | null;
  /** Phase 2 (P3): the rule version the list was checked with. */
  ruleSetId?: string | null;
};
/** GET /api/batches/:id adds counts. */
export type RunDetail = Run & { recipientCount: number; certificates: { VALID: number; REVOKED: number; REPLACED: number } };
export type Recipient = {
  id: string;
  rowNumber: number;
  /** Optional since DEC-014: e-mail is the usual identity. */
  externalId: string | null;
  fullName: string;
  email: string | null;
  fields?: Record<string, string>;
  /** Phase 2 (P3): false when the row fails the event's rules; such a row is issued only if overridden. */
  eligible?: boolean;
  ineligibleReasons?: string[] | null;
  overrideReason?: string | null;
  overriddenAt?: string | null;
};
export type Certificate = {
  id: string;
  publicId: string;
  status: 'VALID' | 'REVOKED' | 'REPLACED';
  batchId: string;
  recipientId: string;
  externalId: string | null;
  holderName: string;
  email: string | null;
  eventName: string | null;
  role: string | null;
  issuedAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
};
export type Deliveries = { pending: number; sent: number; failed: number };
export type NewRun = {
  name: string;
  eventId: string;
  templateVersionId: string;
  role: string;
  emailSubject: string;
  emailBody: string;
} & ({ file: File; rows?: never; sourceUrl?: never } | { rows: string; file?: never; sourceUrl?: never } | { sourceUrl: string; file?: never; rows?: never });
export type { RowError };

const id = encodeURIComponent;

export const listRuns = (cursor: string | null, signal?: AbortSignal, eventId?: string, status?: BatchStatus) =>
  request<Page<Run>>(`/api/batches${pageQuery(cursor, { ...(eventId ? { eventId } : {}), ...(status ? { status } : {}) })}`, { signal });

export const getRun = (runId: string, signal?: AbortSignal) => request<RunDetail>(`/api/batches/${id(runId)}`, { signal });

export const listRecipients = (runId: string, cursor: string | null, signal?: AbortSignal, eligible?: boolean) =>
  request<Page<Recipient>>(`/api/batches/${id(runId)}/recipients${pageQuery(cursor, eligible === undefined ? {} : { eligible: String(eligible) })}`, { signal });

/** Issue this ineligible person anyway (before issuing); the reason is audited. */
export const overrideRecipient = (runId: string, recipientId: string, reason: string) =>
  request<Recipient>(`/api/batches/${id(runId)}/recipients/${id(recipientId)}/override`, { method: 'POST', body: { reason } });

/** Draft or returned runs: the name and e-mail text can change (null = the default e-mail). */
export const updateRun = (runId: string, patch: { name?: string; emailSubject?: string | null; emailBody?: string | null }) =>
  request<Run>(`/api/batches/${id(runId)}`, { method: 'PATCH', body: patch });

// Approvals (P1). Each answers the run; a 409 means its state changed meanwhile.
export const submitRun = (runId: string) => request<Run>(`/api/batches/${id(runId)}/submit`, { method: 'POST', body: {} });
export const approveRun = (runId: string) => request<Run>(`/api/batches/${id(runId)}/approve`, { method: 'POST', body: {} });
export const returnRun = (runId: string, reason: string) => request<Run>(`/api/batches/${id(runId)}/return`, { method: 'POST', body: { reason } });
export const rejectRun = (runId: string, reason: string) => request<Run>(`/api/batches/${id(runId)}/reject`, { method: 'POST', body: { reason } });
export const listVotes = (runId: string, signal?: AbortSignal) => request<Approvals>(`/api/batches/${id(runId)}/approvals`, { signal });

/** 201 → the run (READY, a draft until issued); 422 INVALID_ROWS → every row error (nothing is saved). */
export function createRun(input: NewRun) {
  const body = new FormData();
  body.set('name', input.name);
  body.set('eventId', input.eventId);
  body.set('templateVersionId', input.templateVersionId);
  body.set('role', input.role);
  // Empty e-mail text = the default text (null on the server).
  if (input.emailSubject.trim()) body.set('emailSubject', input.emailSubject.trim());
  if (input.emailBody.trim()) body.set('emailBody', input.emailBody.trim());
  if (input.file) body.set('file', input.file);
  else if (input.sourceUrl) body.set('sourceUrl', input.sourceUrl);
  else body.set('rows', input.rows ?? '');
  return request<Run>('/api/batches', { method: 'POST', body });
}

/** READY or FAILED with no approval rule; APPROVED (or a FAILED approved run) with one. */
export const issueRun = (runId: string) => request<unknown>(`/api/batches/${id(runId)}/issue`, { method: 'POST', body: {} });

export const getProgress = (runId: string, signal?: AbortSignal) => request<Progress>(`/api/batches/${id(runId)}/progress`, { signal });

export const listCertificates = (filters: Record<string, string>, cursor: string | null, signal?: AbortSignal) =>
  request<Page<Certificate>>(`/api/certificates${pageQuery(cursor, filters)}`, { signal });

export const revokeCertificate = (certId: string, reason: string) =>
  request<Certificate>(`/api/certificates/${id(certId)}/revoke`, { method: 'POST', body: { reason } });

export const resendCertificate = (certId: string) => request<unknown>(`/api/certificates/${id(certId)}/resend`, { method: 'POST', body: {} });

export const getDeliveries = (runId: string, signal?: AbortSignal) => request<Deliveries>(`/api/batches/${id(runId)}/deliveries`, { signal });
