import { Pool, type PoolClient, type PoolConfig } from "pg";
import { ReportPersistenceError } from "@tention/report-domain";

/**
 * PostgreSQL pool settings, from the environment. One bounded pool is shared by every repository of the process
 * (createSharedPostgresPool), so the API holds at most PG_POOL_MAX connections however many requests arrive; waiting
 * requests queue for a connection and fail after PG_CONNECTION_TIMEOUT_MS instead of hanging.
 */
export function postgresPoolConfig(databaseUrl: string, environment: NodeJS.ProcessEnv = process.env): PoolConfig {
  const positive = (key: string, fallback: number) => {
    const value = Number(environment[key]);
    return Number.isInteger(value) && value > 0 ? value : fallback;
  };
  return {
    connectionString: databaseUrl,
    max: positive("PG_POOL_MAX", 10),
    idleTimeoutMillis: positive("PG_IDLE_TIMEOUT_MS", 30_000),
    connectionTimeoutMillis: positive("PG_CONNECTION_TIMEOUT_MS", 10_000),
    // A runaway query never pins a pooled connection: the server cancels it.
    statement_timeout: positive("PG_STATEMENT_TIMEOUT_MS", 30_000),
    application_name: "tention-reports-api",
  };
}

export function createPostgresPool(databaseUrl: string | undefined, environment: NodeJS.ProcessEnv = process.env): Pool {
  if (!databaseUrl) {
    throw new ReportPersistenceError("DATABASE_UNAVAILABLE", "DATABASE_URL is required for PostgreSQL storage.");
  }
  const pool = new Pool(postgresPoolConfig(databaseUrl, environment));
  // An idle connection dropped by the server (restart, failover) must not crash the process; the pool replaces it.
  pool.on("error", (error) => { console.error(JSON.stringify({ level: "error", msg: "PostgreSQL idle connection error", code: (error as { code?: string }).code ?? null })); });
  return pool;
}

const shared = new Map<string, Pool>();
/** The process-wide pool for one database URL (repositories share it; never one pool or client per request). */
export function createSharedPostgresPool(databaseUrl: string | undefined, environment: NodeJS.ProcessEnv = process.env): Pool {
  if (!databaseUrl) return createPostgresPool(databaseUrl, environment);
  let pool = shared.get(databaseUrl);
  if (!pool) { pool = createPostgresPool(databaseUrl, environment); shared.set(databaseUrl, pool); }
  return pool;
}

/** Pool usage for observability: open, idle and waiting connections. */
export function poolStats(pool: Pool): { total: number; idle: number; waiting: number } {
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}

const brokenClients = new WeakSet<PoolClient>();
/** ROLLBACK that never masks the original error; a connection that cannot roll back is marked for destruction. */
export async function rollback(client: PoolClient): Promise<void> {
  try { await client.query("ROLLBACK"); } catch { brokenClients.add(client); }
}
/** Returns the connection to the pool, or destroys it when its transaction could not be rolled back. */
export function release(client: PoolClient): void {
  client.release(brokenClients.has(client) ? true : undefined);
}
