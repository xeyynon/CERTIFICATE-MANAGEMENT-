// The only module that calls the backend (lead-owned; stack.md ST-13/14). Feature modules in api/*.ts
// build on `request`. Answers are typed results and never throw for HTTP errors, so screens can show a
// plain cause (ui-ux.md UI-04). Same-origin, so the session cookie is sent automatically.

export type ApiError = { status: number; code: string; detail?: unknown; reason: string };
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Plain object → JSON; FormData → multipart (the browser sets the boundary). */
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** 'json' (default), 'blob' for files, 'none' for empty answers. */
  expect?: 'json' | 'blob' | 'none';
};

const REASONS: Record<number, string> = {
  400: 'The request was not accepted',
  401: 'You are signed out',
  403: 'You do not have access to this',
  404: 'Not found',
  409: 'This has already changed; reload to see the latest',
  413: 'The file is too large',
  422: 'Some values need fixing',
  429: 'Too many requests; wait a moment and try again',
  503: 'The server is not available right now',
};

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { accept: opts.expect === 'blob' ? '*/*' : 'application/json', ...opts.headers };
  let body: BodyInit | undefined;
  if (opts.body instanceof FormData) body = opts.body;
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(path.startsWith('/') ? path : `/api/${path}`, { method: opts.method ?? 'GET', headers, body, signal: opts.signal });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    return { ok: false, error: { status: 0, code: 'NETWORK', reason: 'The server could not be reached' } };
  }

  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as { error?: string; detail?: unknown } | null;
    return {
      ok: false,
      error: {
        status: res.status,
        code: payload?.error ?? `HTTP_${res.status}`,
        detail: payload?.detail,
        reason: REASONS[res.status] ?? `The server answered ${res.status}`,
      },
    };
  }

  try {
    if (opts.expect === 'none' || res.status === 204) return { ok: true, data: undefined as T };
    if (opts.expect === 'blob') return { ok: true, data: (await res.blob()) as T };
    return { ok: true, data: (await res.json()) as T };
  } catch {
    return { ok: false, error: { status: res.status, code: 'BAD_RESPONSE', reason: 'The server sent an unreadable answer' } };
  }
}

/** GET a JSON path under /api. */
export const getJson = <T>(path: string, signal?: AbortSignal) => request<T>(`/api${path}`, { signal });

export type Health = { status: 'ok'; role: string };
export const getHealth = (signal?: AbortSignal) => getJson<Health>('/health', signal);
