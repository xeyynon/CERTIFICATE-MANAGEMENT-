import type { Server } from 'node:http';
import type { PgBoss } from 'pg-boss';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import type { ModuleContext } from './contracts.js';
import { createPool, type Pool } from './db/pool.js';
import { QUEUES, createBoss } from './jobs.js';
import { log as writeLog, logError } from './log.js';
import { createAuthGuard, createServices, modules } from './modules/index.js';

const config = loadConfig();
const log = (msg: string, extra: Record<string, unknown> = {}) => writeLog('info', msg, { role: config.ROLE, ...extra });

const closers: Array<() => Promise<unknown>> = [];
const pools: Pool[] = [];

async function start(): Promise<void> {
  const serveHttp = config.ROLE !== 'worker';
  const runWorker = config.ROLE === 'all' || config.ROLE === 'worker';
  const isVerify = config.ROLE === 'verify';

  // verify gets the read-only role, so a bug in that process can't write or read tenant data.
  const pool = createPool(isVerify ? config.VERIFY_DATABASE_URL! : config.DATABASE_URL!, `cm-${config.ROLE}`);
  pools.push(pool);

  // web/all/worker can enqueue; only worker processes run pg-boss maintenance.
  let boss: PgBoss | undefined;
  if (!isVerify) {
    boss = createBoss(config.DATABASE_URL!, { worker: runWorker });
    await boss.start();
    closers.push(() => boss!.stop({ graceful: true }));
  }

  const services = createServices(pool, boss);
  const ctx: ModuleContext = { role: config.ROLE, pool, boss, services };

  if (runWorker && boss) {
    await boss.work(QUEUES.ping, async ([job]) => log('ping job done', { jobId: job?.id }));
    for (const m of modules) {
      for (const w of m.workers ?? []) {
        const opts = { batchSize: w.options?.batchSize ?? 1, ...(w.options?.pollingIntervalSeconds ? { pollingIntervalSeconds: w.options.pollingIntervalSeconds } : {}) };
        await boss.work(w.queue, opts, async (jobs) => {
          for (const job of jobs) await w.handle(job.data, ctx);
        });
      }
    }
    log('worker started');
  }

  if (serveHttp) {
    const app = createApp({
      role: config.ROLE,
      pool,
      webDistDir: config.WEB_DIST_DIR,
      trustProxy: config.TRUST_PROXY,
      modules,
      services,
      boss,
      authGuard: isVerify ? undefined : createAuthGuard({ role: config.ROLE, pool, boss }),
    });
    const server: Server = app.listen(config.PORT, () => log('http listening', { port: config.PORT }));
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') logError(`port ${config.PORT} is already in use: stop the other process or set PORT`, err);
      else logError('http server error', err);
      process.exit(1);
    });
    closers.push(() => new Promise((resolve) => server.close(resolve)));
  }
}

async function shutdown(signal: string): Promise<void> {
  log('shutting down', { signal });
  for (const close of closers.reverse()) await close().catch(() => {});
  for (const pool of pools) await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

start().catch((err: unknown) => {
  logError('failed to start', err, { role: config.ROLE });
  process.exit(1);
});
