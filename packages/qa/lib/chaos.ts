/**
 * Docker Compose chaos helpers for stopping, starting, and waiting for health
 * of services (`test-redis`, `test-db`, `redis`, `db`, `server`, `worker`).
 * Guarantees restoration inside a `finally` block via `withServiceDown`.
 */

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

/** Supported Docker Compose files for chaos testing. */
export interface ComposeOptions {
  composeFile?: string;
  timeoutMs?: number;
}

function getComposeArgs(composeFile = "compose.test.yml"): string[] {
  return ["compose", "-f", composeFile];
}

/**
 * Stops a Docker Compose service cleanly.
 *
 * @param service - Compose service name (e.g., `"test-redis"`, `"test-db"`).
 * @param options - Optional compose file override.
 */
export async function stopService(
  service: string,
  options?: ComposeOptions,
): Promise<void> {
  const overrideContainer =
    service === "test-redis" ? process.env.QA_REDIS_CONTAINER?.trim() : "";
  if (overrideContainer) {
    await execFileAsync("docker", ["stop", overrideContainer], { cwd: REPO_ROOT });
    return;
  }
  const args = [...getComposeArgs(options?.composeFile), "stop", service];
  await execFileAsync("docker", args, { cwd: REPO_ROOT });
}

/**
 * Starts a stopped Docker Compose service and waits until it is healthy.
 *
 * @param service - Compose service name.
 * @param options - Optional compose file and health-wait timeout.
 */
export async function startService(
  service: string,
  options?: ComposeOptions,
): Promise<void> {
  const overrideContainer =
    service === "test-redis" ? process.env.QA_REDIS_CONTAINER?.trim() : "";
  if (overrideContainer) {
    await execFileAsync("docker", ["start", overrideContainer], { cwd: REPO_ROOT });
    await waitForRedisContainerHealthy(overrideContainer, options?.timeoutMs ?? 30_000);
    return;
  }
  const args = [...getComposeArgs(options?.composeFile), "start", service];
  await execFileAsync("docker", args, { cwd: REPO_ROOT });
  await waitForServiceHealthy(service, options);
}

async function waitForRedisContainerHealthy(
  container: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["exec", container, "redis-cli", "ping"],
        { cwd: REPO_ROOT },
      );
      if (stdout.trim() === "PONG") {
        return;
      }
    } catch {
      // Still booting.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for Redis container "${container}" to respond PONG`);
}

/**
 * Polls `docker compose ps --format json` until `service` reports `healthy`
 * (or `running` if no healthcheck is defined), never using a fixed sleep.
 *
 * @param service - Compose service name.
 * @param options - Optional compose file and timeout in ms (default 30s).
 */
export async function waitForServiceHealthy(
  service: string,
  options?: ComposeOptions,
): Promise<void> {
  const composeFile = options?.composeFile ?? "compose.test.yml";
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync(
        "docker",
        [...getComposeArgs(composeFile), "ps", "--format", "json", service],
        { cwd: REPO_ROOT },
      );

      const line = stdout.trim().split("\n")[0];
      if (line) {
        const parsed = JSON.parse(line) as { State?: string; Health?: string };
        const state = parsed.State?.toLowerCase();
        const health = parsed.Health?.toLowerCase();
        if (state === "running" && (!health || health === "healthy")) {
          return;
        }
      }
    } catch {
      // Container may still be starting; continue polling until timeout.
    }

    await new Promise<void>((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(`Timed out waiting for compose service "${service}" to become healthy`);
}

/**
 * Stops `service`, executes `fn()` while the service is down, and ALWAYS
 * restores the service and waits for healthy in a `finally` block.
 *
 * @param service - Compose service name.
 * @param fn - Async test action to execute while the service is down.
 * @param options - Optional compose file and timeout.
 */
export async function withServiceDown<T>(
  service: string,
  fn: () => Promise<T>,
  options?: ComposeOptions,
): Promise<T> {
  await stopService(service, options);
  try {
    return await fn();
  } finally {
    await startService(service, options);
  }
}
