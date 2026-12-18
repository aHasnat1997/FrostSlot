/**
 * Server-side concurrency proof (`HARNESS-CONC-01`):
 * Starts the real NestJS server with `DEMO_MODE=true`, sends 100 concurrent HTTP
 * requests via `httpBurst` (`http.Agent` with `maxSockets: 100`) to
 * `GET /api/test/slow-probe?delayMs=150`, and proves server-side `observedMaxInFlight >= 90`
 * (>= 90% of N).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { httpBurst, TEST_DATABASE_URL, TEST_REDIS_URL } from "../lib/index";

describe("Server-side HTTP Concurrency Proof", () => {
  let closeApp: () => Promise<void>;
  let baseUrl: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.DEMO_MODE = "true";
    process.env.CORS_ORIGIN = "http://localhost:5173";

    const { createApp } = await import("../../../apps/server/src/app.factory");
    const app = await createApp({ logger: false });
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    closeApp = () => app.close();
  });

  afterAll(async () => {
    await closeApp?.();
  });

  it("HARNESS-CONC-01: httpBurst(100) achieves server-side observedMaxInFlight >= 90", async () => {
    const summary = await httpBurst(baseUrl, 100, () => ({
      method: "GET",
      path: "/api/test/slow-probe?delayMs=150",
    }));

    console.log(
      `[HARNESS-CONC-01] total=${summary.total} observedMaxInFlight=${summary.observedMaxInFlight} startSpreadMs=${summary.startSpreadMs.toFixed(3)}ms p50Ms=${summary.p50Ms.toFixed(3)}ms p95Ms=${summary.p95Ms.toFixed(3)}ms maxMs=${summary.maxMs.toFixed(3)}ms`,
    );

    expect(summary.results.every((r) => r.ok && r.status === 200)).toBe(true);
    expect(summary.observedMaxInFlight).not.toBeNull();
    expect(summary.observedMaxInFlight!).toBeGreaterThanOrEqual(90);
    expect(summary.allStartedBeforeFirstFinished).toBe(true);
  });
});
