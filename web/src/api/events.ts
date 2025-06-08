// Events (W1): anything certificates are issued for. Replaces programmes (DEC-014).
import type { EventKind, LocationKind } from '../lib/catalog';
import { request } from './client';
import type { Page } from './paging';
import { pageQuery } from './paging';

export type Event = {
  id: string;
  name: string;
  kind: EventKind;
  startsOn: string | null;
  endsOn: string | null;
  locationKind: LocationKind | null;
  location: string | null;
  about: string | null;
  archivedAt: string | null;
};
export type EventInput = Omit<Event, 'id' | 'archivedAt'>;

export const listEvents = (cursor: string | null, signal?: AbortSignal) => request<Page<Event>>(`/api/events${pageQuery(cursor)}`, { signal });
export const getEvent = (id: string, signal?: AbortSignal) => request<Event>(`/api/events/${encodeURIComponent(id)}`, { signal });
export const createEvent = (input: EventInput) => request<Event>('/api/events', { method: 'POST', body: input });
export const updateEvent = (id: string, input: EventInput) => request<Event>(`/api/events/${encodeURIComponent(id)}`, { method: 'PATCH', body: input });
