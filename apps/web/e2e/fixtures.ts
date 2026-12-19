import {
  assertInvariants,
  createTestPool,
  TEST_DATABASE_URL,
} from "../../../packages/qa/lib/index";
import { test as base, expect } from "@playwright/test";

type TestPool = ReturnType<typeof createTestPool>;

export const test = base.extend<{ reset: void; dbPool: TestPool }>({
  dbPool: async ({}, use: (pool: TestPool) => Promise<void>) => {
    const pool = createTestPool(5, process.env.TEST_DATABASE_URL ?? TEST_DATABASE_URL);
    try {
      await use(pool);
    } finally {
      await pool.end();
    }
  },
  reset: [
    async ({ request, dbPool }, use) => {
      const res = await request.post("/api/test/reset");
      expect(res.ok()).toBeTruthy();
      await use();
      await assertInvariants(dbPool);
    },
    { auto: true },
  ],
});

export { expect };
