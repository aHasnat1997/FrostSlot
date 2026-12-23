import { env } from "@FrostSlot/env/server";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

import { PrismaClient } from "../prisma/generated/client";

/**
 * Creates an explicitly sized PostgreSQL connection pool for FrostSlot services.
 *
 * @param connectionString - PostgreSQL connection URI.
 * @param max - Maximum simultaneous connections (default: `env.PG_POOL_MAX`).
 */
export function createDbPool(
  connectionString = env.DATABASE_URL,
  max = env.PG_POOL_MAX,
): Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  });

  // Prevent unhandled 'error' events from crashing API/worker processes when
  // PostgreSQL restarts or terminates idle connections (e.g., SQLSTATE 57P01).
  pool.on("error", (err) => {
    console.error("[pg.Pool] idle client error:", err.message);
  });

  return pool;
}

/**
 * Creates a Prisma 7 client bound to an explicit `pg.Pool` via `@prisma/adapter-pg`.
 *
 * @param pool - Shared `pg.Pool` instance.
 */
export function createPrismaClient(pool: Pool): PrismaClient {
  const adapter = new PrismaPg(pool);
  return new PrismaClient({
    adapter,
    transactionOptions: {
      maxWait: 10_000,
      timeout: 15_000,
    },
  });
}

const defaultPool = createDbPool();
const prisma = createPrismaClient(defaultPool);

export { Pool, PrismaClient };
export type * from "../prisma/generated/enums";
export { seedDemoFleet, seedIfEmpty } from "./seed";
export default prisma;
