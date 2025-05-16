import { z } from 'zod';

/** Fixed database role names. Migrations grant to these names, so the URLs must use them. */
export const APP_DB_ROLE = 'cm_app';
export const VERIFY_DB_ROLE = 'cm_verify';

export const ROLES = ['all', 'web', 'worker', 'verify'] as const;
export type Role = (typeof ROLES)[number];

// Each process gets only the credential its role needs: the owner URL belongs to the migrate
// step alone, and a verify process holds only the read-only URL (checked by test/config.test.ts).
const Env = z
  .object({
    ROLE: z.enum(ROLES).default('all'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4100),
    /** Non-owner role used by web and worker. Subject to row-level security. */
    DATABASE_URL: z.url().optional(),
    /** Read-only role used by ROLE=verify: may read public credentials only. */
    VERIFY_DATABASE_URL: z.url().optional(),
    /** Built SPA to serve (self-host); unset in development, where Vite serves the SPA. */
    WEB_DIST_DIR: z.string().optional(),
    /** Reverse proxies in front of the app (Express 'trust proxy' hop count). 0 = none: req.ip is the peer. */
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  })
  .superRefine((env, ctx) => {
    const needs = env.ROLE === 'verify' ? 'VERIFY_DATABASE_URL' : 'DATABASE_URL';
    if (!env[needs]) ctx.addIssue({ code: 'custom', path: [needs], message: 'required for this ROLE' });
    if (env.ROLE === 'verify' && env.DATABASE_URL)
      ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'must not be set for ROLE=verify (least privilege)' });
    if (env.DATABASE_URL && urlUser(env.DATABASE_URL) !== APP_DB_ROLE)
      ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: `must connect as ${APP_DB_ROLE}` });
    if (env.ROLE === 'verify' && env.VERIFY_DATABASE_URL && urlUser(env.VERIFY_DATABASE_URL) !== VERIFY_DB_ROLE)
      ctx.addIssue({ code: 'custom', path: ['VERIFY_DATABASE_URL'], message: `must connect as ${VERIFY_DB_ROLE}` });
  });
export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // List the variable names only; values may be secrets.
    const names = parsed.error.issues.map((i) => `${i.path.join('.')} (${i.message})`).join(', '); // hygiene-ok: zod issue text is ours, never a value
    throw new Error(`Invalid or missing environment variables: ${names}. See .env.example.`);
  }
  return parsed.data;
}

/** The user name in a postgres:// URL. */
export function urlUser(url: string): string {
  return decodeURIComponent(new URL(url).username);
}
