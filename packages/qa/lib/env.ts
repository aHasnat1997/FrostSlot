/**
 * Connection configuration for the isolated FrostSlot QA test infrastructure
 * (`compose.test.yml`: PostgreSQL 16 on 5433, Redis 7 on 6380).
 */

/** PostgreSQL connection string for automated QA tests. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:5433/frostslot_test";

/** Redis connection string for automated QA tests. */
export const TEST_REDIS_URL =
  process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6380";
