import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

import { PrismaClient } from "../prisma/generated/client";

/**
 * Side-effect-free PostgreSQL pool factory (`packages/db/client`).
 */
export function createDbPool(connectionString: string, max = 25): Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on("error", (err) => {
    console.error("[pg.Pool] idle client error:", err.message);
  });
  return pool;
}

/**
 * Side-effect-free Prisma 7 client factory bound to an explicit `pg.Pool`.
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

export { Pool, PrismaClient };
