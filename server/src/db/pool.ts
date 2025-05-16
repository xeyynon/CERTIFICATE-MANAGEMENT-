import pg from 'pg';
import { logError } from '../log.js';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export function createPool(connectionString: string, applicationName: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString, application_name: applicationName, max });
  // An idle client losing its connection must not crash the process; the pool replaces it.
  pool.on('error', (err) => {
    logError('idle database client error', err);
  });
  return pool;
}
