/**
 * Structured logging. Error messages are never logged: Drizzle's "Failed query" message carries the
 * query parameters (names, phones, tokens), and pg's `detail` carries row values. Only the error's
 * name and Postgres metadata (code, table, constraint, column) are logged, which name the problem
 * without the data. Checked by test/log.test.ts.
 */

type PgLike = { name?: unknown; code?: unknown; table?: unknown; constraint?: unknown; column?: unknown; cause?: unknown };

export function errorFields(err: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  let e = err as PgLike | undefined;
  for (let depth = 0; e && typeof e === 'object' && depth < 5; depth++) {
    if (!out.error && typeof e.name === 'string') out.error = e.name;
    for (const key of ['code', 'table', 'constraint', 'column'] as const) {
      const v = e[key];
      if (!out[key] && typeof v === 'string' && v.length <= 63) out[key] = v;
    }
    e = e.cause as PgLike | undefined;
  }
  if (!out.error) out.error = typeof err;
  return out;
}

export function log(level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ level, msg, time: new Date().toISOString(), ...extra });
  if (level === 'error') console.error(line);
  else console.log(line);
}

export function logError(msg: string, err: unknown, extra: Record<string, unknown> = {}): void {
  log('error', msg, { ...extra, ...errorFields(err) });
}
