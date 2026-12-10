import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { ONLY_MIGRATIONS, TEST_DB, urls } from './db-urls.js';

/** Recreates the cm_test database (test data only) and migrates it. Needs `npm run db:up`. */
export default async function setup(): Promise<void> {
  // The setup drops and recreates cm_test: never let it point anywhere but this machine.
  const host = new URL(urls.admin).hostname;
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error(`Refusing to recreate ${TEST_DB} on non-local host ${host}. Tests run only against a local database.`);
  }
  const admin = new pg.Client({ connectionString: urls.admin });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(`Cannot reach Postgres for tests (${(err as Error).message}). Start it with: npm run db:up`);
  }
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(TEST_DB)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(TEST_DB)}`);
  } finally {
    await admin.end();
  }
  await migrate({ ownerUrl: urls.owner, appUrl: urls.app, verifyUrl: urls.verify, only: ONLY_MIGRATIONS });
}
