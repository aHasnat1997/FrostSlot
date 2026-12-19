import { TEST_DATABASE_URL, TEST_REDIS_URL } from "@FrostSlot/qa";
import type { INestApplication } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const EXPECTED_PATHS = [
  "/",
  "/api/health",
  "/api/trucks",
  "/api/console/snapshot",
  "/api/system/jobs/{id}/retry",
  "/api/bookings",
  "/api/bookings/async",
  "/api/alerts",
  "/api/incidents/{id}",
  "/api/incidents/{id}/replan",
  "/api/incidents/{id}/approve",
  "/api/incidents/{id}/override",
  "/api/incidents/{id}/pickup",
  "/api/test/reset",
  "/api/test/clock",
  "/api/test/metrics",
  "/api/test/metrics/reset",
  "/api/test/slow-probe",
];

describe("Swagger / OpenAPI 3.0.3 documentation (/api-docs)", () => {
  let app: INestApplication;
  let baseUrl = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.DEMO_MODE = "true";
    process.env.CORS_ORIGIN = "http://localhost:5173";

    const { createApp } = await import("../../app.factory");
    app = await createApp({ logger: false });
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
  });

  it("serves styled Swagger UI HTML at /api-docs/", async () => {
    const res = await fetch(`${baseUrl}/api-docs/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");

    const html = await res.text();
    expect(html).toContain("FrostSlot API Documentation");
    expect(html).toContain("swagger-ui");
    expect(html).toContain("/api-docs/light-only.js");
    expect(html).toContain(".dark-mode-toggle");
  });

  it("serves light-mode enforcement script at /api-docs/light-only.js", async () => {
    const res = await fetch(`${baseUrl}/api-docs/light-only.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");

    const js = await res.text();
    expect(js).toContain("dark-mode");
    expect(js).toContain("MutationObserver");
  });

  it("serves Swagger UI static CSS asset at /api-docs/swagger-ui.css", async () => {
    const res = await fetch(`${baseUrl}/api-docs/swagger-ui.css`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
  });

  it("serves complete OpenAPI 3.0.3 JSON at /api-docs-json and /api-docs/openapi.json", async () => {
    for (const specPath of ["/api-docs-json", "/api-docs/openapi.json"]) {
      const res = await fetch(`${baseUrl}${specPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");

      const spec = (await res.json()) as {
        openapi: string;
        info: { title: string; version: string };
        paths: Record<string, unknown>;
      };
      expect(spec.openapi).toBe("3.0.3");
      expect(spec.info.title).toBe("FrostSlot Cold-Chain API");
      expect(Object.keys(spec.paths).sort()).toEqual([...EXPECTED_PATHS].sort());
    }
  });

  it("bypasses Token Bucket rate limiting on /api-docs* routes", async () => {
    for (let i = 0; i < 15; i++) {
      const res = await fetch(`${baseUrl}/api-docs-json`, {
        headers: { "X-Client-Id": "swagger-bypass-client" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ratelimit-remaining")).toBeNull();
    }
  });

  it("keeps /api/health working alongside mounted Swagger middleware", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { status: string; db: string };
    expect(json.status).toBe("ok");
    expect(json.db).toBe("ok");
  });
});
