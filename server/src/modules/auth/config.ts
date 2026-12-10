import { z } from 'zod';
import { log } from '../../log.js';

/** Lane 1's own settings (the lead's config.ts holds the process-wide ones). */
const AuthEnv = z
  .object({
    /** Signs session cookies. 32+ random characters. */
    BETTER_AUTH_SECRET: z.string().min(32),
    /** The address people open; https here turns on Secure cookies. */
    PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }),
    /** Optional comma list of extra browser origins allowed to call /api/auth (the Vite dev server). */
    AUTH_TRUSTED_ORIGINS: z
      .string()
      .optional()
      .transform((s) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean))
      .pipe(z.array(z.url({ protocol: /^https?$/ }))),
  })
  .superRefine((env, ctx) => {
    // .env.example's placeholder counts as unset on a real (https) deployment (SEC-02).
    if (env.PUBLIC_BASE_URL.startsWith('https:') && env.BETTER_AUTH_SECRET.includes('change_me'))
      ctx.addIssue({ code: 'custom', path: ['BETTER_AUTH_SECRET'], message: 'placeholder value' });
  });
export type AuthConfig = z.infer<typeof AuthEnv>;

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const parsed = AuthEnv.safeParse(env);
  if (!parsed.success) {
    // Names only, never values. Logged too, because main.ts logs startup errors without their text.
    const names = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))];
    log('error', 'auth settings missing or invalid; see .env.example', { variables: names });
    throw new Error(`Invalid or missing environment variables: ${names.join(', ')}. See .env.example.`);
  }
  return parsed.data;
}
