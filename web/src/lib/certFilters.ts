// Certificate search filters, kept in the URL (stack.md ST-11) so a filtered list can be shared/reloaded.

export const CERT_STATUSES = ['VALID', 'REVOKED', 'REPLACED'] as const;
export type CertFilters = { eventId: string; role: string; status: string; q: string };

export function readFilters(params: URLSearchParams): CertFilters {
  const status = params.get('status') ?? '';
  return {
    eventId: params.get('eventId') ?? '',
    role: params.get('role') ?? '',
    status: (CERT_STATUSES as readonly string[]).includes(status) ? status : '',
    q: params.get('q') ?? '',
  };
}

/** Only non-empty, trimmed filters go into the URL and the API query. */
export function filtersQuery(f: CertFilters): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) if (v.trim()) out[k] = v.trim();
  return out;
}

export const hasFilters = (f: CertFilters) => Object.keys(filtersQuery(f)).length > 0;
