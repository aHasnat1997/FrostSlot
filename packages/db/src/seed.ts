/**
 * Idempotent FrostSlot database seed runner.
 * Executes `docs/frostslot-seed.sql` when the `hub` table is empty.
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Pool } from "pg";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const SEED_SQL_PATH = path.join(REPO_ROOT, "docs", "frostslot-seed.sql");

/**
 * Seeds the database from `docs/frostslot-seed.sql` if not already seeded.
 *
 * @param connectionString - PostgreSQL connection URI.
 * @returns `true` if seed was inserted, `false` if already present.
 */
export async function seedIfEmpty(connectionString: string): Promise<boolean> {
  const pool = new Pool({ connectionString, max: 2 });
  try {
    const existing = await pool.query<{ cnt: number }>("SELECT COUNT(*)::int AS cnt FROM hub");
    if ((existing.rows[0]?.cnt ?? 0) > 0) {
      return false;
    }
    const sql = readFileSync(SEED_SQL_PATH, "utf8");
    await pool.query(sql);
    return true;
  } finally {
    await pool.end();
  }
}

if (import.meta.main) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error("DATABASE_URL is required to run seed");
  }
  const inserted = await seedIfEmpty(dbUrl);
  console.log(inserted ? "Seeded FrostSlot demo fleet." : "FrostSlot demo fleet already seeded.");
}
