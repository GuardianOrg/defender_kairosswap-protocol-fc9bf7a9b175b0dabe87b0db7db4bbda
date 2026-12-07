import fs from "fs";
import path from "path";
import mysql from "mysql2";
import { DB_HOST, DB_USER, DB_PASSWORD, DB_DATABASE } from "./config";

let pool: mysql.Pool | null = null;

const RDS_CA_PATH = process.env.RDS_CA_PATH || path.join(__dirname, "../certs/rds-global-bundle.pem");

function getSslConfig(): mysql.SslOptions | undefined {
  if (process.env.DB_SSL === "false") return undefined;
  try {
    return { ca: fs.readFileSync(RDS_CA_PATH) };
  } catch {
    // CA bundle not found — fall back to system CAs
    return {};
  }
}

/**
 * Gets or creates the MySQL connection pool.
 * Must be called after initializeSecrets().
 */
export function getPool(): mysql.Pool {
  if (!pool) {
    pool = mysql.createPool({
      host: DB_HOST,
      // Env-only (not in the Secrets Manager payload): the deployed database listens on the
      // default port; a nondefault one only shows up locally, e.g. an SSH tunnel used by
      // infra/schema/migrate.sh for the referral_id backfill.
      port: Number(process.env.DATABASE_PORT || 3306),
      user: DB_USER,
      password: DB_PASSWORD,
      database: DB_DATABASE,
      // Per process. kairosdb01 (db.t3.small) allows ~170 connections and is shared
      // with the dev API and the market-data lambda's burst pools, so prod's budget is
      // 2 workers x 15 = 30 here (see resolveWorkerCount in index.ts).
      connectionLimit: 15,
      // Bound the wait queue: once every connection is busy and 100 callers are
      // already waiting, mysql2 fails the next getConnection immediately (see
      // isPoolExhausted) instead of letting requests pile up until the 30 s
      // server.requestTimeout kills them. Without a queueLimit the queue is unbounded.
      waitForConnections: true,
      queueLimit: 100,
      connectTimeout: 10_000,
      ssl: getSslConfig(),
    });
  }
  return pool;
}

// mysql2 (lib/base/pool.js, v3.20) rejects an over-limit getConnection with a
// plain `new Error("Queue limit reached.")` — no `.code` — so the message is the
// only handle. Kept in one place so routes and the error handler agree on it.
const POOL_QUEUE_LIMIT_MESSAGE = "Queue limit reached.";

/**
 * True when a query failed because the pool's wait queue is full, i.e. the API is
 * saturated rather than broken. Callers forward these to the error handler, which
 * answers 503 + Retry-After so clients back off instead of hanging.
 */
export function isPoolExhausted(err: unknown): boolean {
  return err instanceof Error && err.message === POOL_QUEUE_LIMIT_MESSAGE;
}

/**
 * The same pool with mysql2's promise API — for routes that need a transaction
 * (getConnection / beginTransaction / commit) or plain async/await. Same connection
 * budget and queue limit; a saturated pool rejects with the same error isPoolExhausted
 * recognises.
 */
export const promisePool = () => getPool().promise();

/**
 * Exported db object with query method for use in routes.
 */
export const db = {
  query: (sql: string, params: any[], callback: (err: any, results?: any) => void) => {
    getPool().query(sql, params, callback);
  },
};
