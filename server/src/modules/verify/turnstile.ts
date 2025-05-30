// Cloudflare Turnstile server-side check for the typed-lookup form (research/04: free, unlimited challenges).
import { logError } from '../../log.js';

export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export type TurnstileResult = 'ok' | 'failed' | 'unavailable';

/** 'unavailable' when Cloudflare can't be asked (timeout, network, non-2xx): the caller answers 503, not "you failed". */
export async function checkTurnstile(
  secret: string,
  token: string,
  remoteIp: string | undefined,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<TurnstileResult> {
  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) body.set('remoteip', remoteIp);
  try {
    const res = await fetchFn(SITEVERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return 'unavailable';
    const answer = (await res.json()) as { success?: unknown };
    return answer.success === true ? 'ok' : 'failed';
  } catch (err) {
    logError('turnstile siteverify unavailable', err);
    return 'unavailable';
  }
}
