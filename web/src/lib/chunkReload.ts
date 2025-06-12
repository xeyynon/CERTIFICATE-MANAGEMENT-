// ChunkErrorBoundary rules (stack.md ST-20): after a deploy an old page asks for chunks that no longer
// exist; reload once to get the new ones, but never loop (at most one reload a minute).

export const CHUNK_RELOAD_KEY = 'cm:chunk-reload:v1';
export const CHUNK_RELOAD_GAP_MS = 60_000;

/** True when the error is a failed dynamic import (browsers word it differently). */
export function isChunkError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /dynamically imported module|Importing a module script failed|error loading dynamically|ChunkLoadError|Unable to preload CSS/i.test(msg);
}

/** Reload when no reload was stamped in the last minute. `lastStamp` is the stored ms time or null. */
export function shouldReload(lastStamp: string | null, now: number): boolean {
  const last = Number(lastStamp);
  return !lastStamp || !Number.isFinite(last) || now - last > CHUNK_RELOAD_GAP_MS;
}
