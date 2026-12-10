// API keys and webhooks (Phase 2 P2). Owner-only, including the GETs: screens check the role first.
// Secrets (the full key, the signing secret) arrive once in the create answer and are kept only in the
// creating screen's state; nothing here stores them.
import { request } from './client';
import type { Page } from './paging';
import { pageQuery, readList } from './paging';

export type ApiKey = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdByName?: string | null;
};
/** The create answer: `key` is the whole `cmk_<prefix>_<secret>`, shown once. */
export type NewApiKey = ApiKey & { key: string };

export type WebhookEvent = 'certificate.issued' | 'certificate.revoked';
export const WEBHOOK_EVENTS: readonly WebhookEvent[] = ['certificate.issued', 'certificate.revoked'];
export type Webhook = { id: string; url: string; events: WebhookEvent[]; active: boolean; createdAt: string };
/** The create answer: `secret` (whsec_…) signs every delivery and is shown once. */
export type NewWebhook = Webhook & { secret: string };
export type WebhookDelivery = {
  id: string;
  type: string;
  status: 'PENDING' | 'DELIVERED' | 'FAILED';
  attempts: number;
  lastStatusCode: number | null;
  lastError?: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
};

const id = encodeURIComponent;

export const listApiKeys = async (signal?: AbortSignal) => readList<ApiKey>(await request<unknown>('/api/api-keys', { signal }));
export const createApiKey = (name: string) => request<NewApiKey>('/api/api-keys', { method: 'POST', body: { name } });
export const revokeApiKey = (keyId: string) => request<unknown>(`/api/api-keys/${id(keyId)}`, { method: 'DELETE', expect: 'none' });

export const listWebhooks = async (signal?: AbortSignal) => readList<Webhook>(await request<unknown>('/api/webhooks', { signal }));
export const createWebhook = (url: string, events: WebhookEvent[]) => request<NewWebhook>('/api/webhooks', { method: 'POST', body: { url, events } });
export const updateWebhook = (hookId: string, patch: { active?: boolean; events?: WebhookEvent[] }) =>
  request<Webhook>(`/api/webhooks/${id(hookId)}`, { method: 'PATCH', body: patch });
export const deleteWebhook = (hookId: string) => request<unknown>(`/api/webhooks/${id(hookId)}`, { method: 'DELETE', expect: 'none' });
/** One signed call now; not stored in the log and not retried. */
export type WebhookTest = { delivered: boolean; statusCode: number | null; error: string | null };
export const testWebhook = (hookId: string) => request<WebhookTest>(`/api/webhooks/${id(hookId)}/test`, { method: 'POST', body: {} });
export const listDeliveries = (hookId: string, cursor: string | null, signal?: AbortSignal) =>
  request<Page<WebhookDelivery>>(`/api/webhooks/${id(hookId)}/deliveries${pageQuery(cursor)}`, { signal });
export const redeliver = (deliveryId: string) => request<unknown>(`/api/webhook-deliveries/${id(deliveryId)}/redeliver`, { method: 'POST', body: {} });
