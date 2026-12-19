import http from "node:http";

/**
 * Concurrent burst harness using an explicit release barrier so all `N` workers
 * fire at the exact same instant, recording status, latency, start-time spread,
 * and whether every request started before the first finished.
 */

export interface BurstItemResult<T> {
  /** Zero-based index of the request in the burst. */
  index: number;
  /** High-resolution start timestamp in nanoseconds (`process.hrtime.bigint()`). */
  startedAtNs: bigint;
  /** High-resolution completion timestamp in nanoseconds. */
  finishedAtNs: bigint;
  /** End-to-end execution duration in milliseconds. */
  durationMs: number;
  /** Extracted HTTP/domain status code if returned on `value`. */
  status: number | null;
  /** Resolved return value when `ok` is true. */
  value?: T;
  /** Caught error when `ok` is false. */
  error?: unknown;
  /** Whether `makeRequest` resolved without throwing. */
  ok: boolean;
}

export interface BurstSummary<T> {
  /** Total requests executed in the burst. */
  total: number;
  /** Individual results ordered by request index. */
  results: BurstItemResult<T>[];
  /** Difference in milliseconds between the earliest and latest start timestamps. */
  startSpreadMs: number;
  /** True when the latest start timestamp occurred strictly before the earliest finish timestamp. */
  allStartedBeforeFirstFinished: boolean;
  /** 50th percentile latency in milliseconds. */
  p50Ms: number;
  /** 95th percentile latency in milliseconds. */
  p95Ms: number;
  /** Maximum latency in milliseconds. */
  maxMs: number;
}

function extractStatus(value: unknown): number | null {
  if (value && typeof value === "object" && "status" in value) {
    const raw = (value as { status?: unknown }).status;
    if (typeof raw === "number") return raw;
  }
  return null;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx] ?? 0;
}

/**
 * Releases `n` concurrent executions of `makeRequest(index)` behind a single
 * microtask barrier so all callers start together.
 *
 * @param n - Number of concurrent requests to fire.
 * @param makeRequest - Async factory receiving the 0-based request index.
 * @returns Per-request results, start spread, overlap proof, and latency percentiles.
 */
export async function burst<T>(
  n: number,
  makeRequest: (index: number) => Promise<T>,
): Promise<BurstSummary<T>> {
  if (!Number.isInteger(n) || n < 1) {
    throw new Error("burst(n, ...) requires n >= 1");
  }

  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  let readyCount = 0;
  let notifyAllReady!: () => void;
  const allReady = new Promise<void>((resolve) => {
    notifyAllReady = resolve;
  });

  const tasks = Array.from({ length: n }, async (_, index): Promise<BurstItemResult<T>> => {
    readyCount += 1;
    if (readyCount === n) {
      notifyAllReady();
    }
    await barrier;

    const startedAtNs = process.hrtime.bigint();
    try {
      const value = await makeRequest(index);
      const finishedAtNs = process.hrtime.bigint();
      const durationMs = Number(finishedAtNs - startedAtNs) / 1_000_000;
      return {
        index,
        startedAtNs,
        finishedAtNs,
        durationMs,
        status: extractStatus(value),
        value,
        ok: true,
      };
    } catch (error) {
      const finishedAtNs = process.hrtime.bigint();
      const durationMs = Number(finishedAtNs - startedAtNs) / 1_000_000;
      return {
        index,
        startedAtNs,
        finishedAtNs,
        durationMs,
        status: null,
        error,
        ok: false,
      };
    }
  });

  await allReady;
  releaseBarrier();

  const results = await Promise.all(tasks);

  let minStartNs = results[0]!.startedAtNs;
  let maxStartNs = results[0]!.startedAtNs;
  let minFinishNs = results[0]!.finishedAtNs;
  for (const item of results) {
    if (item.startedAtNs < minStartNs) minStartNs = item.startedAtNs;
    if (item.startedAtNs > maxStartNs) maxStartNs = item.startedAtNs;
    if (item.finishedAtNs < minFinishNs) minFinishNs = item.finishedAtNs;
  }

  const startSpreadMs = Number(maxStartNs - minStartNs) / 1_000_000;
  const sortedLatencies = results.map((r) => r.durationMs).sort((a, b) => a - b);

  return {
    total: n,
    results,
    startSpreadMs,
    allStartedBeforeFirstFinished: maxStartNs < minFinishNs,
    p50Ms: percentile(sortedLatencies, 50),
    p95Ms: percentile(sortedLatencies, 95),
    maxMs: sortedLatencies[sortedLatencies.length - 1] ?? 0,
  };
}

export interface HttpBurstRequest {
  method: "GET" | "POST";
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface HttpBurstResponse {
  status: number;
  body: unknown;
  rawBody: string;
}

export interface HttpBurstSummary extends BurstSummary<HttpBurstResponse> {
  /** Server-reported maximum simultaneous in-flight requests during this burst (when metrics endpoint is available). */
  observedMaxInFlight: number | null;
}

function sendHttpRequest(
  baseUrl: URL,
  agent: http.Agent,
  reqSpec: HttpBurstRequest,
): Promise<HttpBurstResponse> {
  return new Promise((resolve, reject) => {
    const payload =
      reqSpec.body !== undefined ? JSON.stringify(reqSpec.body) : undefined;
    const headers: Record<string, string> = {
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(payload !== undefined
        ? { "Content-Length": String(Buffer.byteLength(payload)) }
        : {}),
      ...(reqSpec.headers ?? {}),
    };

    const req = http.request(
      {
        hostname: baseUrl.hostname,
        port: baseUrl.port ? Number(baseUrl.port) : 80,
        path: reqSpec.path,
        method: reqSpec.method,
        headers,
        agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = rawBody;
          if (rawBody.length > 0) {
            try {
              parsed = JSON.parse(rawBody);
            } catch {
              parsed = rawBody;
            }
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, rawBody });
        });
      },
    );

    req.on("error", reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * Releases `n` real HTTP requests simultaneously using an explicit `http.Agent`
 * with `maxSockets: n` (no 6-socket cap), and reads `/api/test/metrics` afterward
 * to report `observedMaxInFlight` when `DEMO_MODE=true`.
 *
 * @param baseUrlString - Base HTTP URL of the running server (e.g. `http://127.0.0.1:5050`).
 * @param n - Number of concurrent HTTP requests.
 * @param makeRequest - Factory producing request spec for index `0..n-1`.
 */
export async function httpBurst(
  baseUrlString: string,
  n: number,
  makeRequest: (index: number) => HttpBurstRequest,
): Promise<HttpBurstSummary> {
  const baseUrl = new URL(baseUrlString);
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: n,
    maxFreeSockets: n,
  });

  try {
    // Reset server-side in-flight metrics before burst if DEMO_MODE metrics endpoint exists.
    try {
      await sendHttpRequest(baseUrl, agent, {
        method: "POST",
        path: "/api/test/metrics/reset",
      });
    } catch {
      // Ignore if metrics endpoint is unavailable.
    }

    const summary = await burst(n, (idx) =>
      sendHttpRequest(baseUrl, agent, makeRequest(idx)),
    );

    let observedMaxInFlight: number | null = null;
    try {
      const metricsRes = await sendHttpRequest(baseUrl, agent, {
        method: "GET",
        path: "/api/test/metrics",
      });
      if (
        metricsRes.status === 200 &&
        metricsRes.body &&
        typeof metricsRes.body === "object" &&
        "maxObservedInFlight" in metricsRes.body
      ) {
        const val = (metricsRes.body as { maxObservedInFlight?: unknown })
          .maxObservedInFlight;
        if (typeof val === "number") {
          observedMaxInFlight = val;
        }
      }
    } catch {
      observedMaxInFlight = null;
    }

    return {
      ...summary,
      observedMaxInFlight,
    };
  } finally {
    agent.destroy();
  }
}
