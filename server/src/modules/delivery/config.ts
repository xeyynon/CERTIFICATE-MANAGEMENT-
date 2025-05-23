// Lane 8 settings, read from the environment only when the worker sends its first e-mail.
import { z } from 'zod';

const Env = z.object({
  /** smtp://user:pass@host:port or smtps://...; may hold a password, so it is never printed. */
  SMTP_URL: z.url({ protocol: /^smtps?$/ }),
  /** "Certificates <certificates@example.org>": the address SPF/DKIM/DMARC are set up for (research/03). */
  MAIL_FROM: z.string().trim().min(3).max(200).regex(/^[^\r\n]*[^\s@<>]+@[A-Za-z0-9.-]+>?$/),
  PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }).transform((u) => u.replace(/\/+$/, '')),
  /**
   * Messages per second per worker process (nodemailer pool `rateLimit`). Default 2: a 10k batch then takes
   * about 83 minutes, gentle enough for a new sending domain. Raise it only within the provider's limit.
   */
  MAIL_RATE_PER_SECOND: z.coerce.number().int().min(1).max(50).default(2),
  /**
   * Dev only: allow plain smtp:// to a non-local host (the compose Mailpit is reached as `mail`).
   * Default false: smtp:// to anything but this machine must upgrade with STARTTLS.
   */
  SMTP_ALLOW_PLAINTEXT: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});

/** `mailAddress`: MAIL_FROM's bare address. The From display name is each organisation's name (send.ts). */
export type DeliveryConfig = z.infer<typeof Env> & { mailDomain: string; mailAddress: string };

export function loadDeliveryConfig(env: NodeJS.ProcessEnv = process.env): DeliveryConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Variable names only; SMTP_URL may carry a password.
    const names = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))].join(', ');
    throw new Error(`Invalid or missing delivery settings: ${names}. See .env.example (Lane 8).`);
  }
  const mailDomain = /@([A-Za-z0-9.-]+)>?$/.exec(parsed.data.MAIL_FROM)?.[1] ?? 'localhost';
  const mailAddress = /([^\s@<>]+@[A-Za-z0-9.-]+)>?$/.exec(parsed.data.MAIL_FROM)![1]!;
  return { ...parsed.data, mailDomain, mailAddress };
}
