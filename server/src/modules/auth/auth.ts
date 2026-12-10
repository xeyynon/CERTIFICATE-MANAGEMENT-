import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { z } from 'zod';
import type { Pool } from '../../db/pool.js';
import { log, logError } from '../../log.js';
import { loadAuthConfig } from './config.js';

/**
 * Better Auth reads the client IP from a header only. Our router overwrites this header with the
 * address Express trusts (req.ip), so a client cannot pick its own rate-limit bucket by sending
 * X-Forwarded-For.
 */
export const CLIENT_IP_HEADER = 'x-cm-client-ip';

// Better Auth checks e-mail format and password length (8-128) itself; it does not bound the name.
const UserFields = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  email: z.string().max(254).optional(),
});

export function createAuth(pool: Pool, env: NodeJS.ProcessEnv = process.env) {
  const cfg = loadAuthConfig(env);
  return betterAuth({
    baseURL: cfg.PUBLIC_BASE_URL,
    basePath: '/api/auth',
    secret: cfg.BETTER_AUTH_SECRET,
    database: pool,
    trustedOrigins: cfg.AUTH_TRUSTED_ORIGINS,
    emailAndPassword: { enabled: true },
    // Database storage: counters are shared by every web process and survive restarts (research/04).
    // Defaults: 100 requests / 10 s per IP and path; sign-in and sign-up 3 / 10 s.
    rateLimit: { enabled: true, storage: 'database' },
    advanced: {
      useSecureCookies: cfg.PUBLIC_BASE_URL.startsWith('https:'),
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
      // Explicit, so the origin check also runs under NODE_ENV=test (Better Auth skips it there by default).
      disableOriginCheck: false,
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    telemetry: { enabled: false },
    logger: {
      level: 'warn',
      // Library messages can carry an e-mail address ("Sign-up attempt for existing email: ..."); drop those.
      log: (level, msg, ...args) => {
        const text = `auth library: ${typeof msg === 'string' && !msg.includes('@') ? msg.slice(0, 200) : 'redacted'}`;
        if (level === 'error') logError(text, args.find((a) => a instanceof Error) ?? args[0]);
        else log(level === 'warn' ? 'warn' : 'info', text);
      },
    },
    // Replaces the library's own error printing (it writes to the console): refusals (4xx) are normal
    // traffic and not logged; anything else is logged by name and code only.
    onAPIError: {
      onError: (err) => {
        if (isAPIError(err) && err.statusCode < 500) return;
        logError('auth request failed', err);
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/sign-up/email' && ctx.path !== '/update-user') return;
        if (!UserFields.safeParse(ctx.body ?? {}).success) {
          throw new APIError('BAD_REQUEST', { message: 'Name must be 1-200 characters and e-mail at most 254.' });
        }
      }),
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

// One instance per pool, so the public router and the guard share it. Holds config only, no request data.
const instances = new WeakMap<Pool, Auth>();
export function authFor(pool: Pool): Auth {
  let auth = instances.get(pool);
  if (!auth) instances.set(pool, (auth = createAuth(pool)));
  return auth;
}
