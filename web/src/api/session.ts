// Sign-up, sign-in, sign-out (Better Auth under /api/auth/*), the signed-in user and organisations (W2).
import type { OrganisationKind } from '../lib/catalog';
import type { MemberRole } from '../lib/roles';
import { request } from './client';

export type Organisation = {
  id: string;
  name: string;
  kind: OrganisationKind;
  website: string | null;
  contactEmail: string | null;
  /** Phase 2 (P1): the signed-in user's role here. */
  memberRole?: MemberRole | null;
  /** Phase 2: the approval rule (0-3). Not in CONTRACT.md's /me; requested from P1 (p4-web.md). */
  approvalsRequired?: number;
};
export type Me = {
  user: { id: string; email: string; name: string };
  /** The active organisation, or null before the first one exists. */
  organisation: Organisation | null;
  organisations: Array<{ id: string; name: string; kind: OrganisationKind }>;
};
export type OrganisationInput = { name: string; kind: OrganisationKind; website?: string; contactEmail?: string };

export const getMe = (signal?: AbortSignal) => request<Me>('/api/me', { signal });

// Better Auth answers errors as { code, message }, not { error }, so callers read the HTTP status.
export const signIn = (email: string, password: string) =>
  request<unknown>('/api/auth/sign-in/email', { method: 'POST', body: { email, password } });

export const signUp = (name: string, email: string, password: string) =>
  request<unknown>('/api/auth/sign-up/email', { method: 'POST', body: { name, email, password } });

export const signOut = () => request<unknown>('/api/auth/sign-out', { method: 'POST', body: {} });

/** The new organisation becomes the active one. */
export const createOrganisation = (input: OrganisationInput) =>
  request<{ id: string; name: string; kind: OrganisationKind }>('/api/organisations', { method: 'POST', body: input });

export const activateOrganisation = (id: string) =>
  request<unknown>(`/api/organisations/${encodeURIComponent(id)}/activate`, { method: 'POST', body: {}, expect: 'none' });

/** The active organisation's profile. Empty optional fields are sent as null to clear them. */
export const updateOrganisation = (input: { name: string; kind: OrganisationKind; website: string | null; contactEmail: string | null }) =>
  request<Organisation>('/api/organisation', { method: 'PATCH', body: input });

/** Owner only: how many approvals a run needs before it can be issued (0 = none). */
export const updatePolicy = (approvalsRequired: number) =>
  request<{ approvalsRequired: number }>('/api/organisation/policy', { method: 'PATCH', body: { approvalsRequired } });
