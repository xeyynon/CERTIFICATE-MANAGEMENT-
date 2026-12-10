import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type ErrorRequestHandler } from 'express';
import type { PgBoss } from 'pg-boss';
import type { Role } from './config.js';
import { HttpError, type AppModule, type AuthGuard, type ModuleContext, type Services } from './contracts.js';
import type { Pool } from './db/pool.js';
import { logError } from './log.js';

export type AppDeps = {
  role: Role;
  /** The pool this process serves from: app role for web/all, verify role for verify. */
  pool: Pool;
  webDistDir?: string;
  /** Express 'trust proxy' hop count, so rate limits key on the visitor, not the proxy (SEC-15). */
  trustProxy?: number;
  /** Phase 1 wiring (main.ts passes the real ones; tests pass what they need). */
  modules?: AppModule[];
  services?: Services;
  boss?: PgBoss;
  authGuard?: AuthGuard;
};

export function createApp({ role, pool, webDistDir, trustProxy = 0, modules = [], services, boss, authGuard }: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    // Same-origin only; no inline scripts, frames or plugins. Checked by test/app.test.ts.
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    next();
  });

  // Health runs a real query, so it fails when the database is unreachable or this role can't log in.
  app.get('/api/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', role });
    } catch {
      res.status(503).json({ status: 'unavailable', role });
    }
  });

  const ctx: ModuleContext | undefined = services ? { role, pool, boss, services } : undefined;
  const isVerify = role === 'verify';

  // Public routers first, before any body parser: Better Auth's handler reads the raw body itself.
  if (ctx) {
    for (const m of modules) {
      if (m.publicRouter && (!isVerify || m.publicInVerifyRole)) app.use(m.publicRouter(ctx));
    }
  }

  app.use(express.json({ limit: '100kb' }));

  // Private routers: every one sits behind the guard (SEC-07: new routes are guarded by default).
  if (ctx && !isVerify) {
    const guard: AuthGuard = authGuard ?? ((_req, _res, next) => next(new HttpError(401, 'UNAUTHENTICATED')));
    const privateApi = express.Router();
    privateApi.use(guard);
    for (const m of modules) if (m.privateRouter) privateApi.use(m.privateRouter(ctx));
    app.use('/api', privateApi);
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND' });
  });

  // Self-host: serve the built SPA from the same process (development uses Vite instead).
  if (!isVerify && webDistDir && existsSync(webDistDir)) {
    app.use(express.static(webDistDir, { index: false, maxAge: '1h' }));
    app.get('/{*path}', (_req, res) => res.sendFile(path.join(webDistDir, 'index.html')));
  }

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, ...(err.detail === undefined ? {} : { detail: err.detail }) });
      return;
    }
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) logError('unhandled request error', err);
    res.status(status).json({ error: status === 500 ? 'INTERNAL' : status === 413 ? 'TOO_LARGE' : 'BAD_REQUEST' });
  };
  app.use(onError);
  return app;
}
