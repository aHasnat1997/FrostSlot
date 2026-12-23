import {
  createTestPool,
  loadDemoSeed,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
} from "@FrostSlot/qa";
import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("GET /api/console/invariants (U13)", () => {
  let app: INestApplication;
  let baseUrl = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.DEMO_MODE = "true";
    process.env.CORS_ORIGIN = "http://localhost:5173";

    const pool = createTestPool(2, TEST_DATABASE_URL);
    try {
      await resetDatabaseSchema(pool);
      await loadDemoSeed(pool);
    } finally {
      await pool.end();
    }

    const { createApp } = await import("../../app.factory");
    app = await createApp({ logger: false });
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
  });

  it("U13: returns live zero-violation invariant summary computed from PostgreSQL", async () => {
    const res = await fetch(`${baseUrl}/api/console/invariants`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      oversold: number;
      duplicateBookings: number;
      auditGaps: number;
      checkedAt: string;
    };
    expect(body.ok).toBe(true);
    expect(body.oversold).toBe(0);
    expect(body.duplicateBookings).toBe(0);
    expect(body.auditGaps).toBe(0);
    expect(typeof body.checkedAt).toBe("string");
  });
});
