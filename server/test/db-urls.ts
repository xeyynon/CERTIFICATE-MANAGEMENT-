import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Tests use their own database (cm_test) on the same server as development. Login roles are
// cluster-wide, so the passwords come from the same .env the dev database uses: running the tests
// never changes the dev roles' passwords.
const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

/** Each parallel lane sets its own CM_TEST_DB (cm_test_<lane>) so test runs never collide. */
export const TEST_DB = process.env.CM_TEST_DB ?? 'cm_test';
if (!/^cm_test[a-z0-9_]{0,20}$/.test(TEST_DB)) throw new Error('CM_TEST_DB must look like cm_test_<lane>');
/** Optional: only these migration prefixes (e.g. "0001,0002,0006"), so a lane is not broken by another lane's half-written migration. */
export const ONLY_MIGRATIONS = process.env.CM_TEST_MIGRATIONS?.split(',').map((x) => x.trim()).filter(Boolean);

const DEFAULTS = {
  owner: 'postgres://cm_owner:cm_dev_only_owner@127.0.0.1:5442/certmgmt',
  app: 'postgres://cm_app:cm_dev_only_app@127.0.0.1:5442/certmgmt',
  verify: 'postgres://cm_verify:cm_dev_only_verify@127.0.0.1:5442/certmgmt',
};

function withDb(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

const owner = process.env.DATABASE_OWNER_URL ?? DEFAULTS.owner;
export const urls = {
  /** Owner on the server's default database, used to drop and create cm_test. */
  admin: owner,
  owner: withDb(owner, TEST_DB),
  app: withDb(process.env.DATABASE_URL ?? DEFAULTS.app, TEST_DB),
  verify: withDb(process.env.VERIFY_DATABASE_URL ?? DEFAULTS.verify, TEST_DB),
};
