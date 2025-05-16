import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Db as IDatabase } from 'pg-boss';
import type { Pool, PoolClient } from './pool.js';
import * as schema from './schema.js';

export type Tx = {
  db: NodePgDatabase<typeof schema>;
  /** Pass as `{ db: tx.jobs }` to pg-boss so a job is enqueued in this same transaction. */
  jobs: IDatabase;
  client: PoolClient;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in one transaction with `app.tenant_id` set, so row-level security limits every
 * query to that tenant. The setting is transaction-local and cannot leak to the next user of
 * the pooled connection.
 */
export async function withTenant<T>(pool: Pool, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error('withTenant: tenantId must be a UUID');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn({
      db: drizzle({ client, schema }),
      jobs: { executeSql: (text: string, values?: unknown[]) => client.query(text, values) },
      client,
    });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
