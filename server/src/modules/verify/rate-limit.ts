// Per-IP token bucket (ported from DIVA's pure takeTokens). The arithmetic is one pure function;
// the in-memory map around it is the shortcut.
import type { RequestHandler } from 'express';
import { HttpError } from '../../contracts.js';

export type BucketConfig = { capacity: number; refillPerSec: number };
export type BucketState = { tokens: number; updatedMs: number };
export type TakeResult = { allowed: boolean; retryAfterSec: number };

/** One step: refill for the time elapsed, then take one token if there is one. */
export function takeToken(state: BucketState | null, cfg: BucketConfig, nowMs: number): { state: BucketState; result: TakeResult } {
  const prev = state ?? { tokens: cfg.capacity, updatedMs: nowMs };
  const elapsedSec = Math.max(0, nowMs - prev.updatedMs) / 1000;
  const tokens = Math.min(cfg.capacity, prev.tokens + elapsedSec * cfg.refillPerSec);
  if (tokens >= 1) return { state: { tokens: tokens - 1, updatedMs: nowMs }, result: { allowed: true, retryAfterSec: 0 } };
  // Retry-After is a whole number of seconds, at least 1.
  return { state: { tokens, updatedMs: nowMs }, result: { allowed: false, retryAfterSec: Math.max(1, Math.ceil((1 - tokens) / cfg.refillPerSec)) } };
}

/**
 * Express middleware: 429 + Retry-After once an IP's bucket is empty.
 * shortcut: in-memory, single process; move the bucket to Postgres (or the edge) when there are 2+ verify instances.
 * The key is `req.ip`. Behind a proxy (Cloudflare, nginx) every visitor shares the proxy's IP until the
 * app sets `trust proxy` to the number of proxy hops (lead-owned app.ts; see the lane 9 report).
 */
export function ipRateLimit(cfg: BucketConfig & { maxKeys: number }, now: () => number = Date.now): RequestHandler {
  const buckets = new Map<string, BucketState>();
  return (req, res, next) => {
    const key = req.ip ?? 'unknown';
    const { state, result } = takeToken(buckets.get(key) ?? null, cfg, now());
    // Delete + set keeps the map in least-recently-used order, so the oldest key is evicted first.
    buckets.delete(key);
    buckets.set(key, state);
    if (buckets.size > cfg.maxKeys) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    if (result.allowed) return next();
    res.set('Retry-After', String(result.retryAfterSec));
    next(new HttpError(429, 'RATE_LIMITED'));
  };
}
