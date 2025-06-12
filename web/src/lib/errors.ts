// What to do next for a failed request (ui-ux.md UI-150: what failed + likely cause + what to do).
// The cause comes from api/client.ts (`reason`); this adds the next step.

export type ErrorLike = { status: number; reason: string };

export function nextStep(e: ErrorLike): string {
  if (e.status === 0) return 'Check the connection, then try again.';
  if (e.status === 401) return 'Sign in again to continue.';
  if (e.status === 403) return 'Ask your organisation owner for access.';
  if (e.status === 404) return 'It may have been removed, or the link is wrong.';
  if (e.status === 413) return 'Use a smaller file.';
  if (e.status === 429) return 'Wait a minute, then try again.';
  if (e.status >= 500) return 'Try again in a minute. If it keeps happening, the server needs attention.';
  return 'Try again.';
}

/** "The server could not be reached. Check the connection, then try again." */
export function errorSentence(e: ErrorLike): string {
  return `${e.reason}. ${nextStep(e)}`;
}
