// Rebuilds the whole static verify copy from the database (run by an operator, or after a deploy):
//   npx tsx server/src/modules/publish/republish.ts            (dev, from the repo root)
//   node server/dist/modules/publish/republish.js              (in the Docker image)
// Uses DATABASE_URL (the app role: tenant tables through withTenant), STATIC_DIR, PUBLIC_BASE_URL and
// optionally STATIC_PAGE_DIR, from the environment or the repo's .env. Never deletes a file. Prints counts only.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool } from '../../db/pool.js';
import { log, logError } from '../../log.js';
import { publishConfigFromEnv, republishAll } from './publish.js';

const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile); // never overrides variables already set

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    log('error', 'DATABASE_URL is not set (see .env.example)');
    return 2;
  }
  let cfg;
  try {
    cfg = publishConfigFromEnv();
  } catch (err) {
    logError('republish: bad settings', err);
    return 2;
  }
  if (!cfg) {
    log('error', 'STATIC_DIR is not set (see .env.example)');
    return 2;
  }
  const pool = createPool(url, 'cm-republish', 2);
  try {
    const counts = await republishAll(pool, cfg);
    log('info', 'static verify copy rebuilt', { ...counts, staticDir: cfg.staticDir });
    return 0;
  } catch (err) {
    logError('republish failed', err);
    return 1;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
