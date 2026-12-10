// Public verify and holder calls (lane 9, W2). No session needed; the holder token goes in a header, never in a URL.
import { request } from './client';

/** The issuing organisation as the public record shows it (kind is a code from ORGANISATION_KINDS). */
export type Issuer = { name: string | null; kind: string | null; website: string | null };

/** GET /api/public/verify/:publicId (CONTRACT-v2.md). Facts are null when the record can't be trusted. */
export type VerifyAnswer = {
  status: 'VALID' | 'REVOKED' | 'REPLACED' | 'INVALID';
  issuer: Issuer | null;
  eventName: string | null;
  role: string | null;
  holderName: string | null;
  issuedOn: string | null; // YYYY-MM-DD
  replacedByPublicId?: string;
};

export type HolderDetails = {
  publicId: string;
  status: 'VALID' | 'REVOKED' | 'REPLACED';
  issuer: Issuer;
  eventName: string | null;
  role: string | null;
  holderName: string | null;
  issuedOn: string | null;
  replacedByPublicId: string | null;
  verifyUrl: string | null;
  linkExpiresAt: string | null;
};

export const getVerify = (publicId: string, signal?: AbortSignal) =>
  request<VerifyAnswer>(`/api/public/verify/${encodeURIComponent(publicId)}`, { signal });

export const lookupVerify = (publicId: string, turnstileToken?: string) =>
  request<VerifyAnswer>('/api/public/verify/lookup', { method: 'POST', body: { publicId, ...(turnstileToken ? { turnstileToken } : {}) } });

export const getHolder = (publicId: string, token: string, signal?: AbortSignal) =>
  request<HolderDetails>(`/api/public/holder/${encodeURIComponent(publicId)}`, { headers: { 'x-holder-token': token }, signal });

export const getHolderFile = (publicId: string, token: string, file: 'certificate.pdf' | 'credential.jwt') =>
  request<Blob>(`/api/public/holder/${encodeURIComponent(publicId)}/${file}`, { headers: { 'x-holder-token': token }, expect: 'blob' });
