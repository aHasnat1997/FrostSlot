/**
 * Real PostgreSQL connection pool, clean schema reset (`docs/frostslot-schema.sql`),
 * and deterministic demo seed loader (`docs/frostslot-seed.sql`).
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { Pool } from "pg";

import { TEST_DATABASE_URL } from "./env";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const SCHEMA_SQL_PATH = path.join(REPO_ROOT, "docs", "frostslot-schema.sql");
const SEED_SQL_PATH = path.join(REPO_ROOT, "docs", "frostslot-seed.sql");

/**
 * Creates a real `pg.Pool` connected to the QA test database.
 *
 * @param max - Maximum simultaneous connections in the pool (size >= burst N for concurrency tests).
 * @param connectionString - Optional override connection string.
 * @returns Configured `pg.Pool`.
 */
export function createTestPool(
  max = 20,
  connectionString = TEST_DATABASE_URL,
): Pool {
  return new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  });
}

/**
 * Drops and recreates the `public` schema and applies `docs/frostslot-schema.sql`.
 *
 * @param pool - Active PostgreSQL pool.
 */
export async function resetDatabaseSchema(pool: Pool): Promise<void> {
  const schemaSql = readFileSync(SCHEMA_SQL_PATH, "utf8");
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await client.query(schemaSql);
  } finally {
    client.release();
  }
}

/**
 * Loads `docs/frostslot-seed.sql` into an initialized schema.
 *
 * @param pool - Active PostgreSQL pool.
 */
export async function loadDemoSeed(pool: Pool): Promise<void> {
  const seedSql = readFileSync(SEED_SQL_PATH, "utf8");
  const client = await pool.connect();
  try {
    await client.query(seedSql);
  } finally {
    client.release();
  }
}
