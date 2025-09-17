// Server status codes → words and marks (ui-status.md UI-154/155: the normal state is a plain muted
// word; abnormal states get shape + colour + word). Unknown codes are shown as they come, never hidden.

export type Mark = 'none' | 'empty-ring' | 'part-ring' | 'check' | 'slash-ring' | 'warning';
export type Tone = 'muted' | 'normal' | 'danger';
export type StatusView = { word: string; mark: Mark; tone: Tone };

const STATUSES: Record<string, StatusView> = {
  // issue runs ("batches" in the API)
  READY: { word: 'Ready to issue', mark: 'empty-ring', tone: 'normal' },
  DRAFT: { word: 'Draft: not issued', mark: 'empty-ring', tone: 'normal' },
  PENDING_APPROVAL: { word: 'Waiting for approval', mark: 'empty-ring', tone: 'normal' },
  APPROVED: { word: 'Approved: ready to issue', mark: 'empty-ring', tone: 'normal' },
  RETURNED: { word: 'Returned for changes', mark: 'warning', tone: 'normal' },
  REJECTED: { word: 'Rejected', mark: 'slash-ring', tone: 'danger' },
  ISSUING: { word: 'Issuing', mark: 'part-ring', tone: 'normal' },
  ISSUED: { word: 'Issued', mark: 'none', tone: 'muted' },
  FAILED: { word: 'Failed', mark: 'warning', tone: 'danger' },
  // certificates
  VALID: { word: 'Valid', mark: 'none', tone: 'muted' },
  REVOKED: { word: 'Revoked', mark: 'slash-ring', tone: 'danger' },
  REPLACED: { word: 'Replaced', mark: 'slash-ring', tone: 'muted' },
  // deliveries
  PENDING: { word: 'E-mail queued', mark: 'empty-ring', tone: 'muted' },
  SENT: { word: 'E-mail sent', mark: 'none', tone: 'muted' },
};

// Webhook deliveries have their own words: PENDING there is a retry, not a queued e-mail.
const WEBHOOK_STATUSES: Record<string, StatusView> = {
  DELIVERED: { word: 'Delivered', mark: 'none', tone: 'muted' },
  PENDING: { word: 'Retrying', mark: 'part-ring', tone: 'normal' },
  FAILED: { word: 'Failed', mark: 'warning', tone: 'danger' },
};

export function webhookStatusView(code: string | null | undefined): StatusView {
  if (!code) return { word: '—', mark: 'none', tone: 'muted' };
  return WEBHOOK_STATUSES[code] ?? { word: code, mark: 'none', tone: 'normal' };
}

export function statusView(code: string | null | undefined): StatusView {
  if (!code) return { word: '—', mark: 'none', tone: 'muted' };
  return STATUSES[code] ?? { word: code, mark: 'none', tone: 'normal' };
}
