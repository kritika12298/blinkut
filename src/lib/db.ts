import pg from 'pg';
import { config } from './config.ts';
import { log, errInfo } from './log.ts';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(service: string, max = config.pgPoolMax): Db {
  const pool = new pg.Pool({
    // Each service may have its own database; by default they share one server with a schema each.
    connectionString: process.env[`${service.toUpperCase()}_DATABASE_URL`] ?? config.databaseUrl,
    max,
    application_name: `blinkut-${service}`,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
    options: '-c statement_timeout=10000 -c idle_in_transaction_session_timeout=15000',
  });
  pool.on('error', (err) => log.error('postgres pool error', errInfo(err)));
  return pool;
}

export async function tx<T>(db: Db, fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    c.release();
    return r;
  } catch (err) {
    // A connection whose rollback fails is unusable, so discard it instead of pooling it.
    await c.query('ROLLBACK').then(() => c.release(), (e: Error) => c.release(e));
    throw err;
  }
}

/** Idempotent DDL, serialised so replicas can start together. */
export async function migrate(db: Db, schema: string, ddl: string) {
  await tx(db, async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('blinkut-migrate'))`);
    await c.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await c.query(ddl);
  });
}

/** Errors that will go away on their own: retry forever, never dead-letter. */
export function isTransient(err: unknown): boolean {
  const { code = '', message = '' } = err as { code?: string; message?: string };
  return (
    /^(08|53|57P|40001|40P01|55P03|57014)/.test(code) ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(code) ||
    /Connection terminated|timeout exceeded when trying to connect|Connection is closed/i.test(message)
  );
}
