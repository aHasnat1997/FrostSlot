import { createDbPool, createPrismaClient, type Pool, type PrismaClient } from "@FrostSlot/db";
import { env } from "@FrostSlot/env/server";
import { Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";

/**
 * Explicit PostgreSQL pool & Prisma 7 client lifecycle owner.
 * Pool size (`PG_POOL_MAX`, default 25) and interactive transaction limits
 * (`maxWait: 10_000ms`, `timeout: 15_000ms`) are configured explicitly so
 * high-concurrency bursts do not exhaust PostgreSQL connections.
 * Pre-warms pooled connections and Prisma's WASM query compiler on startup
 * (fail-open) so the first traffic burst does not pay cold-start latency.
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  readonly pool: Pool;
  readonly prisma: PrismaClient;

  constructor() {
    this.pool = createDbPool(env.DATABASE_URL, env.PG_POOL_MAX);
    this.prisma = createPrismaClient(this.pool);
  }

  async onModuleInit(): Promise<void> {
    const targetConns = Math.min(env.PG_POOL_MAX, env.BOOKING_CONCURRENCY_LIMIT);
    const conns = await Promise.allSettled(
      Array.from({ length: targetConns }, () => this.pool.connect()),
    );
    for (const res of conns) {
      if (res.status === "fulfilled") {
        res.value.release();
      }
    }

    try {
      const epoch = new Date(0);
      await this.prisma.$transaction(
        async (tx) => {
          await tx.lane.findFirst({
            where: {
              origin_hub: { code: "__warmup__" },
              destination_hub: { code: "__warmup__" },
            },
            select: { id: true },
          });
          await tx.partner.findUnique({
            where: { code: "__warmup__" },
            select: {
              id: true,
              code: true,
              rate_limit_per_sec: true,
              idempotency_keys: {
                where: { key: "__warmup__", expires_at: { gt: epoch } },
                select: {
                  request_hash: true,
                  response_status: true,
                  response_body: true,
                  lease_expires_at: true,
                },
                take: 1,
              },
            },
          });
          await tx.idempotency_key.findFirst({
            where: {
              key: "__warmup__",
              expires_at: { gt: epoch },
              partner: { code: "__warmup__" },
            },
            select: {
              partner_id: true,
              request_hash: true,
              response_status: true,
              response_body: true,
            },
          });
          await tx.shipment.findFirst({
            where: { partner_id: -1, external_ref: "__warmup__" },
            select: { id: true },
          });
          await tx.trip_compartment.findMany({
            where: {
              lane_id: -1,
              zone: "CHILLED",
              health: "HEALTHY",
              trip: {
                lane_id: -1,
                status: "SCHEDULED",
                departs_at: { gt: epoch },
              },
            },
            include: { trip: { include: { truck: { select: { code: true } } } } },
            orderBy: { id: "asc" },
          });
          await tx.trip_compartment.updateManyAndReturn({
            where: { id: -1n, health: "HEALTHY", reserved: { lte: 0 } },
            data: { reserved: { increment: 1 }, version: { increment: 1 } },
            select: { id: true, capacity: true, reserved: true },
          });
          await tx.idempotency_key.updateMany({
            where: {
              partner_id: -1,
              key: "__warmup__",
              response_status: null,
              lease_expires_at: epoch,
            },
            data: { response_status: 201, lease_expires_at: null },
          });
          await tx.idempotency_key.deleteMany({
            where: { partner_id: -1, key: "__warmup__", response_status: null },
          });
        },
        { isolationLevel: "ReadCommitted", maxWait: 5_000, timeout: 5_000 },
      );
    } catch {
      // Fail-open warmup when DB is unavailable or unmigrated during startup.
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.prisma.$disconnect();
    await this.pool.end();
  }
}
