// Signing-key admin (run by an operator, never by the app):
//   npx tsx server/src/modules/credentials/keys-cli.ts generate        new ACTIVE key; the previous ACTIVE key is RETIRED
//   npx tsx server/src/modules/credentials/keys-cli.ts ensure          generate only if no ACTIVE key has its private file here (idempotent)
//   npx tsx server/src/modules/credentials/keys-cli.ts list
//   npx tsx server/src/modules/credentials/keys-cli.ts retire <kid>    keeps the public key forever; stops signing with it
//   npx tsx server/src/modules/credentials/keys-cli.ts resign          queue standards.resign for every organisation
//                                                                       (adds the Data Integrity copy; a running worker does the work)
// Uses DATABASE_OWNER_URL (the app role may only read public_keys) and SIGNING_KEYS_DIR, from the
// environment or the repo's .env. Prints kids and statuses only, never key material.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool } from '../../db/pool.js';
import { createBoss } from '../../jobs.js';
import { log, logError } from '../../log.js';
import { ensureKey, generateKey, keysDirFromEnv, listKeys, retireKey } from './keys.js';
import { enqueueResign } from './resign.js';

const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile); // never overrides variables already set

const USAGE = 'usage: keys-cli.ts generate | ensure | list | retire <kid> | resign';

async function main(): Promise<number> {
  const [command, arg] = process.argv.slice(2);
  if (!['generate', 'ensure', 'list', 'retire', 'resign'].includes(command ?? '') || (command === 'retire' && !arg)) {
    log('error', USAGE);
    return 2;
  }
  const ownerUrl = process.env.DATABASE_OWNER_URL;
  const dir = keysDirFromEnv();
  if (!ownerUrl) {
    log('error', 'DATABASE_OWNER_URL is not set (see .env.example)');
    return 2;
  }
  if ((command === 'generate' || command === 'ensure') && !dir) {
    log('error', 'SIGNING_KEYS_DIR is not set (see .env.example)');
    return 2;
  }
  const pool = createPool(ownerUrl, 'cm-keys-cli', 1);
  try {
    if (command === 'generate') {
      const { kid, retired } = await generateKey(pool, dir!);
      log('info', 'signing key generated and ACTIVE', { kid, retired, keysDir: dir });
    } else if (command === 'ensure') {
      const { kid, generated } = await ensureKey(pool, dir!);
      log('info', generated ? 'signing key generated and ACTIVE' : 'ACTIVE signing key present; nothing to do', { kid, keysDir: dir });
    } else if (command === 'resign') {
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM tenants ORDER BY id');
      const boss = createBoss(ownerUrl, { worker: false });
      await boss.start();
      try {
        log('info', 'standards.resign queued', { organisations: await enqueueResign(boss, rows.map((r) => r.id)) });
      } finally {
        await boss.stop();
      }
    } else if (command === 'list') {
      for (const k of await listKeys(pool, dir)) log('info', 'key', { ...k });
    } else {
      if (!(await retireKey(pool, arg!))) {
        log('error', 'no ACTIVE key with that kid', { kid: arg });
        return 1;
      }
      log('info', 'key RETIRED; it still verifies old credentials and never signs again', { kid: arg });
    }
    return 0;
  } catch (err) {
    logError('keys-cli failed', err);
    return 1;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
