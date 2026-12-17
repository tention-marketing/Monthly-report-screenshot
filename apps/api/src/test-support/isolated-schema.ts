import { Pool } from "pg";

/**
 * A PostgreSQL connection string confined to its own schema, so integration suites that run in parallel never drop or
 * truncate each other's tables. The schema is (re)created empty.
 */
export async function isolatedSchemaUrl(baseUrl: string, schema: string): Promise<string> {
  const admin = new Pool({ connectionString: baseUrl });
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally { await admin.end(); }
  const url = new URL(baseUrl);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}
