import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { APP_DB_ROLE, VERIFY_DB_ROLE, urlUser } from '../config.js';
import { JOB_SCHEMA, QUEUES } from '../jobs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** server/migrations, from both src/db (tsx) and dist/db (built). */
export const MIGRATIONS_DIR = path.resolve(here, '..', '..', 'migrations');

export type MigrateOptions = {
  ownerUrl: string;
  appUrl: string;
  verifyUrl: string;
  migrationsDir?: string;
  /** Test-only: apply just the files whose names start with one of these prefixes. */
  only?: string[];
  log?: (msg: string) => void;
};

/**
 * Brings a database up to date. Idempotent; safe to run on every deploy.
 * 1. Creates (or re-passwords) the app and verify login roles from their URLs.
 * 2. Applies migrations/NNNN_*.sql in order, each in its own transaction, recorded in schema_migrations
 *    with a SHA-256. Refuses (before changing anything) a migration edited after it was applied, an
 *    applied migration whose file is gone, and a new file that sorts before an applied one (DEP-27).
 * 3. Installs pg-boss's schema and queues, and grants the app role what it needs to use them.
 */
export async function migrate(opts: MigrateOptions): Promise<string[]> {
  const log = opts.log ?? (() => {});
  if (urlUser(opts.appUrl) !== APP_DB_ROLE) throw new Error(`DATABASE_URL must connect as ${APP_DB_ROLE}`);
  if (urlUser(opts.verifyUrl) !== VERIFY_DB_ROLE) throw new Error(`VERIFY_DATABASE_URL must connect as ${VERIFY_DB_ROLE}`);

  const appliedNow: string[] = [];
  const client = new pg.Client({ connectionString: opts.ownerUrl, application_name: 'cm-migrate' });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('cm_migrate'))");
    await ensureLoginRole(client, APP_DB_ROLE, urlPassword(opts.appUrl));
    await ensureLoginRole(client, VERIFY_DB_ROLE, urlPassword(opts.verifyUrl));

    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    await client.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text');
    const dir = opts.migrationsDir ?? MIGRATIONS_DIR;
    const files = (await readdir(dir))
      .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
      .filter((f) => !opts.only || opts.only.some((p) => f.startsWith(p)))
      .sort();
    const sqlByFile = new Map<string, string>();
    for (const f of files) sqlByFile.set(f, await readFile(path.join(dir, f), 'utf8'));
    const sha = (sql: string) => createHash('sha256').update(sql).digest('hex');

    const applied = (await client.query<{ name: string; checksum: string | null }>('SELECT name, checksum FROM schema_migrations ORDER BY name')).rows;
    for (const row of applied) {
      const sql = sqlByFile.get(row.name);
      if (sql === undefined) throw new Error(`Migration ${row.name} was applied but its file is missing`);
      if (row.checksum && row.checksum !== sha(sql)) throw new Error(`Migration ${row.name} was edited after it was applied; add a new migration instead`);
    }
    const lastApplied = applied.at(-1)?.name;
    const pending = files.filter((f) => !applied.some((r) => r.name === f));
    const early = lastApplied ? pending.filter((f) => f < lastApplied) : [];
    if (early.length) throw new Error(`Migration ${early.join(', ')} is out of order: it sorts before the applied ${lastApplied}`);
    // Rows from before checksums existed get theirs now (the file was just shown to be present).
    for (const row of applied.filter((r) => !r.checksum)) {
      await client.query('UPDATE schema_migrations SET checksum = $1 WHERE name = $2', [sha(sqlByFile.get(row.name)!), row.name]);
    }

    for (const file of pending) {
      const sql = sqlByFile.get(file)!;
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [file, sha(sql)]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
      appliedNow.push(file);
      log(`applied ${file}`);
    }

    await installJobQueue(opts.ownerUrl);
    await grantJobQueue(client);
    log('job queue ready');
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('cm_migrate'))").catch(() => {});
    await client.end();
  }
  return appliedNow;
}

async function ensureLoginRole(client: pg.Client, role: string, password: string): Promise<void> {
  // Roles are cluster-wide, but the advisory lock above is per database: parallel test runs on other
  // databases can race here ("tuple concurrently updated" / duplicate role). Retry a few times.
  for (let attempt = 1; ; attempt++) {
    try {
      const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      const verb = exists.rowCount ? 'ALTER' : 'CREATE';
      await client.query(
        `${verb} ROLE ${client.escapeIdentifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ${client.escapeLiteral(password)}`,
      );
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (attempt >= 5 || (code !== 'XX000' && code !== '23505' && code !== '42710')) throw err;
      await new Promise((r) => setTimeout(r, 100 * attempt + Math.floor(Math.random() * 100)));
    }
  }
}

async function installJobQueue(ownerUrl: string): Promise<void> {
  const boss = new PgBoss({
    connectionString: ownerUrl,
    schema: JOB_SCHEMA,
    application_name: 'cm-migrate',
    migrate: true,
    createSchema: true,
    supervise: false,
    schedule: false,
  });
  boss.on('error', () => {});
  await boss.start();
  try {
    for (const name of Object.values(QUEUES)) {
      if (!(await boss.getQueue(name))) await boss.createQueue(name);
    }
  } finally {
    await boss.stop({ graceful: false });
  }
}

async function grantJobQueue(client: pg.Client): Promise<void> {
  const schema = client.escapeIdentifier(JOB_SCHEMA);
  const app = client.escapeIdentifier(APP_DB_ROLE);
  await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${app}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${app}`);
  await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${schema} TO ${app}`);
  await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${app}`);
}

function urlPassword(url: string): string {
  const password = decodeURIComponent(new URL(url).password);
  if (!password) throw new Error('database URL has no password');
  return password;
}

// CLI: `npm run migrate` (dev, via tsx) or `node server/dist/db/migrate.js` (image).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { DATABASE_OWNER_URL, DATABASE_URL, VERIFY_DATABASE_URL } = process.env;
  if (!DATABASE_OWNER_URL || !DATABASE_URL || !VERIFY_DATABASE_URL) {
    console.error('migrate: set DATABASE_OWNER_URL, DATABASE_URL and VERIFY_DATABASE_URL (see .env.example)');
    process.exit(1);
  }
  migrate({ ownerUrl: DATABASE_OWNER_URL, appUrl: DATABASE_URL, verifyUrl: VERIFY_DATABASE_URL, log: (m) => console.log(`migrate: ${m}`) })
    .then((applied) => console.log(`migrate: done (${applied.length} new)`))
    .catch((err: Error) => {
      console.error(`migrate: ${err.message}`);
      process.exit(1);
    });
}
