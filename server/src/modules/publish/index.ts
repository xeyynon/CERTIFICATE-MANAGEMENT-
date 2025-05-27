// Phase 3, lane S2: a static copy of public verification data under STATIC_DIR (v/<publicId>.json,
// status/<id>.jwt, .well-known/jwks.json and the static verify page), so certificates still verify with the
// app and the database down. Sync STATIC_DIR to a static host (Cloudflare Pages/R2): MD/sessions/phase3/s2-static-verify.md.
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import type { AppModule, ModuleContext, StaticPublisher } from '../../contracts.js';
import type { Tx } from '../../db/tenant.js';
import { QUEUES } from '../../jobs.js';
import { log } from '../../log.js';
import { PUBLIC_ID } from '../../tokens.js';
import { publishCertificate, publishConfigFromEnv, publishStatusList, type PublishConfig } from './publish.js';

/** A failed write (full disk, permissions) retries with backoff; the files are rebuilt from the database each time. */
export const JOB_OPTIONS = { retryLimit: 5, retryDelay: 30, retryBackoff: true } as const;

export type PublishJob = { tenantId: string; kind: 'certificate' | 'status-list'; id: string };

/**
 * Queues `publish.static` in the caller's transaction (a rolled-back issue or revoke queues nothing).
 * Only enqueues, never touches files: a failure here would roll back the certificate. Queued even when
 * STATIC_DIR is unset, so a worker that has it set never misses a revoke because the web process does not.
 */
// shortcut: one job per certificate (a 10,000-row batch queues 10,000 small jobs); coalesce per batch if the queue becomes a bottleneck.
export function createStaticPublisher(boss?: PgBoss): StaticPublisher {
  async function send(tx: Tx, data: PublishJob): Promise<void> {
    if (!boss) throw new Error('publish: needs the job queue (not available in ROLE=verify)');
    await boss.send(QUEUES.publishStatic, data, { db: tx.jobs, ...JOB_OPTIONS });
  }
  return {
    scheduleCertificate: (tx, tenantId, publicId) => send(tx, { tenantId, kind: 'certificate', id: publicId }),
    scheduleStatusList: (tx, tenantId, statusListId) => send(tx, { tenantId, kind: 'status-list', id: statusListId }),
  };
}

const Job = z.discriminatedUnion('kind', [
  z.object({ tenantId: z.uuid(), kind: z.literal('certificate'), id: z.string().regex(PUBLIC_ID) }),
  z.object({ tenantId: z.uuid(), kind: z.literal('status-list'), id: z.uuid() }),
]);

let offLogged = false;

/** The worker: rewrites the job's file from the current database state. Idempotent. `config` is for tests. */
export function createPublishWorker(config: () => PublishConfig | null = publishConfigFromEnv) {
  return async function handle(data: unknown, ctx: ModuleContext): Promise<void> {
    const cfg = config();
    if (!cfg) {
      if (!offLogged) log('info', 'publish: STATIC_DIR unset, static verify copy is off; jobs are dropped (run republish after setting it)');
      offLogged = true;
      return;
    }
    const job = Job.safeParse(data);
    if (!job.success) {
      log('warn', 'publish.static: job data is not { tenantId, kind, id }; dropped');
      return;
    }
    const { tenantId, kind, id } = job.data;
    const found = kind === 'certificate' ? await publishCertificate(ctx.pool, cfg, tenantId, id) : await publishStatusList(ctx.pool, cfg, tenantId, id);
    // Ids only: a public id names a public record and carries no personal data.
    if (!found) log('warn', 'publish.static: nothing to publish for this tenant; dropped', { kind, id });
  };
}

export const publishModule: AppModule = {
  name: 'publish',
  workers: [{ queue: QUEUES.publishStatic, handle: createPublishWorker() }],
};
