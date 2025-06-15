// Members and invitations (Phase 2 P1). Owner-only, including the GETs: screens check the role first.
import type { MemberRole } from '../lib/roles';
import { request } from './client';
import { readList } from './paging';

export type Member = { userId: string; name: string | null; email: string | null; role: MemberRole; joinedAt: string | null };
export type Invite = { id: string; email: string; role: MemberRole; expiresAt: string; createdAt?: string | null };

const id = encodeURIComponent;

export const listMembers = async (signal?: AbortSignal) => readList<Member>(await request<unknown>('/api/members', { signal }));
export const changeRole = (userId: string, role: MemberRole) => request<Member>(`/api/members/${id(userId)}`, { method: 'PATCH', body: { role } });
export const removeMember = (userId: string) => request<unknown>(`/api/members/${id(userId)}`, { method: 'DELETE', expect: 'none' });

export const listInvites = async (signal?: AbortSignal) => readList<Invite>(await request<unknown>('/api/invites', { signal }));
/** 201: the e-mail with the one-use link is queued; the link itself is never returned. */
export const createInvite = (email: string, role: MemberRole) => request<Invite>('/api/invites', { method: 'POST', body: { email, role } });
export const cancelInvite = (inviteId: string) => request<unknown>(`/api/invites/${id(inviteId)}`, { method: 'DELETE', expect: 'none' });
/** Signed in; the account's e-mail must be the invited one. The organisation becomes the active one. */
export const acceptInvite = (token: string) => request<{ organisationId: string }>('/api/invites/accept', { method: 'POST', body: { token } });
