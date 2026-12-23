/**
 * Real-stack Playwright E2E runner:
 * 1. Ensures `compose.test.yml` (PostgreSQL 16 + Redis 7) is running & healthy.
 * 2. Resets schema to `docs/frostslot-schema.sql` + `docs/frostslot-seed.sql`.
 * 3. Starts the real NestJS API server (`DEMO_MODE=true`), `FrostSlotWorkerRuntime`,
 *    and Vite dev server proxying `/api` to the API server.
 * 4. Runs `bunx playwright test` (forwarding any extra CLI flags, e.g., `--repeat-each=5`).
 * 5. Cleans up all spawned processes in `finally`.
 */

import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import {
  createTestPool,
  loadDemoSeed,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
} from "../lib/index";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const API_PORT = 5055;
const WEB_PORT = 5175;
const API_URL = `http://127.0.0.1:${API_PORT}`;
const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;

async function waitForHttp(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Server still booting.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function spawnProc(cmd: string, args: string[], env: Record<string, string>, cwd = REPO_ROOT): ChildProcess {
  return spawn(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: "inherit",
  });
}

async function runCommand(cmd: string, args: string[], env: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve) => {
    const child = spawnProc(cmd, args, env);
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}

async function main() {
  const extraArgs = process.argv.slice(2);
  const infraCode = await runCommand("docker", ["compose", "-f", "compose.test.yml", "up", "-d", "--wait"]);
  if (infraCode !== 0) {
    process.exit(infraCode);
  }

  const pool = createTestPool(5, TEST_DATABASE_URL);
  try {
    await resetDatabaseSchema(pool);
    await loadDemoSeed(pool);
  } finally {
    await pool.end();
  }

  const serverEnv = {
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    PORT: String(API_PORT),
    CORS_ORIGIN: WEB_URL,
    DEMO_MODE: "true",
    AI_PROVIDER: "rules",
    OUTBOX_POLL_MS: "40",
    WORKER_BACKOFF_MS: "40",
  };

  const apiProc = spawnProc("bun", ["run", "--cwd", "apps/server", "start"], serverEnv);
  const workerProc = spawnProc("bun", ["run", "apps/server/dist/worker.mjs"], serverEnv);
  const webProc = spawnProc(
    "bun",
    ["run", "--cwd", "apps/web", "dev", "--", "--port", String(WEB_PORT), "--host", "127.0.0.1"],
    { VITE_API_URL: API_URL },
  );

  try {
    await waitForHttp(`${API_URL}/api/health`, 30_000);
    await waitForHttp(`${WEB_URL}/`, 30_000);

    const exitCode = await runCommand(
      "bunx",
      ["playwright", "test", ...extraArgs],
      {
        E2E_BASE_URL: WEB_URL,
        TEST_DATABASE_URL,
        TEST_REDIS_URL,
      },
    );
    process.exitCode = exitCode;
  } finally {
    for (const proc of [webProc, workerProc, apiProc]) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore already exited processes.
      }
    }
  }
}

main().catch((err) => {
  console.error("E2E runner failed:", err);
  process.exit(1);
});
