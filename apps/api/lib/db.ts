import postgres from 'postgres';
import { env } from './env';

export type Sql = ReturnType<typeof postgres>;
/** The handle inside sql.begin(). */
export type Tx = postgres.TransactionSql;

declare global {
  // Survives hot reload in `next dev`. On Vercel each instance keeps one small pool.
  var __riftSql: Sql | undefined;
}

export function db(): Sql {
  if (!globalThis.__riftSql) {
    const cfg = env();
    globalThis.__riftSql = postgres(cfg.DATABASE_URL, {
      max: cfg.RIFT_DB_POOL_MAX,
      idle_timeout: cfg.RIFT_DB_IDLE_TIMEOUT_SECONDS,
      connect_timeout: cfg.RIFT_DB_CONNECT_TIMEOUT_SECONDS,
      queue_timeout: cfg.RIFT_DB_QUEUE_TIMEOUT_SECONDS,
      query_timeout: cfg.RIFT_DB_QUERY_TIMEOUT_SECONDS,
      // Sent to the server when each connection opens. A runaway statement is cancelled, and a transaction left open
      // by a stuck caller is closed by the server, so its locks are released.
      connection: {
        statement_timeout: cfg.RIFT_DB_STATEMENT_TIMEOUT_MS,
        idle_in_transaction_session_timeout: cfg.RIFT_DB_IDLE_TX_TIMEOUT_MS,
      },
      // Neon's pooled endpoint runs PgBouncer in transaction mode, which does not support prepared statements.
      prepare: false,
    });
  }
  return globalThis.__riftSql;
}
