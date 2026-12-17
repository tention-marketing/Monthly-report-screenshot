import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { createPostgresPool } from "./pool.js";
import { loadLocalEnvironment } from "../server-config.js";

export async function runMigrations(pool: Pool, directory = fileURLToPath(new URL("migrations", import.meta.url))): Promise<string[]> {
  // Two API instances starting at once must not both apply a migration (nor race CREATE TABLE IF NOT EXISTS): one
  // session holds this advisory lock and does all the work on that one connection; the other waits, then finds
  // everything applied. One connection only, so even a pool of size 1 cannot deadlock.
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('tention:schema_migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    return await applyPending(client, directory);
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('tention:schema_migrations'))").catch(() => undefined);
    client.release();
  }
}

async function applyPending(client: PoolClient, directory: string): Promise<string[]> {
  const files = (await readdir(directory)).filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
  const applied: string[] = [];
  for (const file of files) {
    const exists = await client.query<{ version: string }>("SELECT version FROM schema_migrations WHERE version = $1", [file]);
    if (exists.rowCount) continue;
    const sql = await readFile(`${directory}/${file}`, "utf8");
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
      await client.query("COMMIT");
      applied.push(file);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }
  return applied;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Local development reads the repository .env, exactly like the API server; the environment takes precedence.
  loadLocalEnvironment(fileURLToPath(new URL("../../../../.env", import.meta.url)));
  const pool = createPostgresPool(process.env.DATABASE_URL);
  try {
    const applied = await runMigrations(pool);
    console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Migrations already up to date.");
  } finally {
    await pool.end();
  }
}
