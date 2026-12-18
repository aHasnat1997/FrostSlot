import { createDbPool, createPrismaClient, type Pool, type PrismaClient } from "@FrostSlot/db";
import { env } from "@FrostSlot/env/server";
import { Injectable, type OnModuleDestroy } from "@nestjs/common";

/**
 * Explicit PostgreSQL pool & Prisma 7 client lifecycle owner.
 * Pool size (`PG_POOL_MAX`, default 25) and interactive transaction limits
 * (`maxWait: 10_000ms`, `timeout: 15_000ms`) are configured explicitly so
 * high-concurrency bursts do not exhaust PostgreSQL connections.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  readonly pool: Pool;
  readonly prisma: PrismaClient;

  constructor() {
    this.pool = createDbPool(env.DATABASE_URL, env.PG_POOL_MAX);
    this.prisma = createPrismaClient(this.pool);
  }

  async onModuleDestroy(): Promise<void> {
    await this.prisma.$disconnect();
    await this.pool.end();
  }
}
