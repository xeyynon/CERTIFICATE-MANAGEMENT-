// Organisation branding (Phase 3, S3): the owner's Settings screen and the public brand of a certificate.
import { request } from './client';

/** `textColor` is the server's choice for text on `color`; `logoUrl` is a same-origin path. Nulls mean "not set". */
export type Brand = { name: string; color: string | null; textColor: string | null; logoUrl: string | null };

export const getBranding = (signal?: AbortSignal) => request<Brand>('/api/organisation/branding', { signal });

/** `color: null` clears the colour; `logo: null` removes the logo. */
export const updateBranding = (patch: { color?: string | null; logo?: null }) => request<Brand>('/api/organisation/branding', { method: 'PATCH', body: patch });

export function uploadLogo(file: File) {
  const body = new FormData();
  body.set('file', file);
  return request<Brand>('/api/organisation/logo', { method: 'POST', body });
}

/** Public, no session: the brand of the organisation that issued this certificate. */
export const getBrand = (publicId: string, signal?: AbortSignal) => request<Brand>(`/api/public/brand/${encodeURIComponent(publicId)}`, { signal });
