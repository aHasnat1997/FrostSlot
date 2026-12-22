/**
 * Stitch-exact System Health page (FR-UI-04) in a 12-column Bento layout:
 * - Top Left (8 cols): 3 equal-width service KPI tiles (API, PostgreSQL, Redis)
 * - Top Right (4 cols): Worker status tile
 * - Bottom Left (8 cols): Queues & workers 2×2 card grid
 * - Bottom Right (4 cols): Failed jobs panel with one-click Retry
 */

import { useEffect } from "react";
import { AlertTriangle, CheckCircle2, Cpu, Database, RotateCw, Server, XCircle, Zap } from "lucide-react";

import { formatClockTime } from "@/lib/fleet-metrics";
import { cn } from "@/lib/utils";
import { useConsoleStore } from "@/stores/useConsoleStore";
import type { ServiceHealth } from "@/types/cold-chain";

function getServiceStatusBadge(
  status: ServiceHealth["status"] | undefined,
  serverUnreachable: boolean,
  isWorker = false,
): { label: string; className: string; Icon: typeof CheckCircle2 } {
  if (serverUnreachable) {
    return { label: "Unreachable", className: "text-danger", Icon: XCircle };
  }
  if (status === "DOWN") {
    return { label: "Offline", className: "text-danger", Icon: XCircle };
  }
  if (status === "DEGRADED") {
    return { label: "Degraded", className: "text-warning", Icon: AlertTriangle };
  }
  return {
    label: isWorker ? "Running" : "Healthy",
    className: "text-success",
    Icon: CheckCircle2,
  };
}

/**
 * Renders the System Health & Queues Bento page (`/system`).
 */
export function SystemHealthPage() {
  const services = useConsoleStore((s) => s.services);
  const serverUnreachable = useConsoleStore((s) => s.serverUnreachable);
  const queues = useConsoleStore((s) => s.queues);
  const failedJobs = useConsoleStore((s) => s.failedJobs);
  const retryFailedJob = useConsoleStore((s) => s.retryFailedJob);

  const refreshSnapshot = useConsoleStore((s) => s.refreshSnapshot);
  const connectRealtime = useConsoleStore((s) => s.connectRealtime);

  useEffect(() => {
    if (import.meta.env.MODE === "test") return;
    void refreshSnapshot();
    connectRealtime();
  }, [refreshSnapshot, connectRealtime]);

  const primaryServices = services.filter((s) => s.id !== "worker");
  const workerService = services.find((s) => s.id === "worker");
  const workerBadge = getServiceStatusBadge(workerService?.status, serverUnreachable, true);
  const WorkerStatusIcon = workerBadge.Icon;
  const totalWaiting = queues.reduce((sum, q) => sum + q.waiting, 0);
  const totalActive = queues.reduce((sum, q) => sum + q.active, 0);
  const totalFailed = queues.reduce((sum, q) => sum + q.failed, 0);

  return (
    <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-5 sm:px-6">
      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12">
        {/* Top Left (8 cols): 3 Service KPI Tiles */}
        <div className="grid grid-cols-1 items-stretch gap-4 sm:grid-cols-3 lg:col-span-8">
          {primaryServices.map((service) => {
            const Icon =
              service.id === "postgres" ? Database : service.id === "redis" ? Zap : Server;
            const badge = getServiceStatusBadge(service.status, serverUnreachable);
            return (
              <article
                key={service.id}
                data-testid={`service-${service.id}`}
                className={cn(
                  "flex h-full flex-col justify-between gap-3 rounded-md border bg-surface p-4 shadow-sm",
                  badge.label === "Healthy" ? "border-line" : "border-warning/50",
                  (badge.label === "Offline" || badge.label === "Unreachable") &&
                    "border-danger/50",
                )}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-muted-ink">{service.name}</span>
                  <Icon
                    className={cn(
                      "size-[18px]",
                      service.id === "redis" ? "text-chilled" : "text-primary",
                    )}
                    aria-hidden="true"
                  />
                </div>
                <div className="flex items-baseline gap-2">
                  <span className="text-[18px] font-semibold text-ink tabular-nums">
                    {service.latencyMs} ms
                  </span>
                  <span className="text-[13px] text-muted-ink">latency</span>
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-line pt-2 text-[13px] text-muted-ink">
                  <span className="truncate">{service.detail}</span>
                  <span className={cn("shrink-0 text-[12px] font-semibold", badge.className)}>
                    {badge.label}
                  </span>
                </div>
              </article>
            );
          })}
        </div>

        {/* Top Right (4 cols): Worker Status Tile */}
        <section
          aria-label="Worker status"
          data-testid="service-worker"
          className={cn(
            "flex flex-col justify-between gap-3 rounded-md border bg-surface p-4 shadow-sm lg:col-span-4",
            workerBadge.label === "Running"
              ? "border-line"
              : workerBadge.label === "Degraded"
                ? "border-warning/50"
                : "border-danger/50",
          )}
        >
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-semibold text-muted-ink">
              {workerService?.name ?? "Planner Worker"}
            </span>
            <span
              role="status"
              className={cn(
                "inline-flex items-center gap-1 text-[12px] font-semibold",
                workerBadge.className,
              )}
            >
              <WorkerStatusIcon className="size-3.5" aria-hidden="true" />
              <span>{workerBadge.label}</span>
            </span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="inline-flex items-center gap-1.5 text-[18px] font-semibold text-ink">
              <Cpu className="size-4 text-primary" aria-hidden="true" />
              {workerBadge.label === "Running" ? "Heartbeat active" : "Heartbeat unavailable"}
            </span>
            <span className="text-[13px] text-muted-ink">
              {workerService?.detail ?? "BullMQ consumer"}
            </span>
          </div>
          <div className="flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink tabular-nums">
            <span>
              Waiting: {totalWaiting} · Active: {totalActive}
            </span>
            <span
              className={cn(
                "text-[12px] font-semibold",
                totalFailed > 0 ? "text-danger" : "text-success",
              )}
            >
              Failed: {totalFailed}
            </span>
          </div>
        </section>

        {/* Bottom Left (8 cols): Queues & workers 2×2 Sub-Grid */}
        <section
          aria-labelledby="queue-heading"
          className="flex flex-col gap-4 rounded-md border border-line bg-surface p-4 shadow-sm lg:col-span-8"
        >
          <header className="flex items-center justify-between border-b border-line pb-3">
            <div className="flex items-center gap-3">
              <h1
                id="queue-heading"
                className="font-heading text-[20px] leading-[28px] font-semibold text-ink"
              >
                Queues &amp; workers
              </h1>
              <span className="text-[13px] text-muted-ink tabular-nums">
                {queues.length} queues
              </span>
            </div>
            <span className="text-[13px] text-muted-ink tabular-nums">
              {totalWaiting + totalActive} jobs in flight
            </span>
          </header>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {queues.map((queue) => {
              const hasFailed = queue.failed > 0;
              return (
                <article
                  key={queue.name}
                  data-testid={`queue-row-${queue.name}`}
                  className={cn(
                    "flex flex-col gap-2 rounded-md border p-3.5",
                    hasFailed
                      ? "border-danger/50 bg-danger/5"
                      : "border-line bg-background/50",
                  )}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-title text-[16px] font-semibold text-ink">
                      {queue.name}
                    </span>
                    <span
                      className={cn(
                        "text-[12px] font-semibold",
                        hasFailed ? "text-danger" : "text-success",
                      )}
                    >
                      {hasFailed ? `${queue.failed} failed` : "Healthy"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[13px] text-muted-ink tabular-nums">
                    <span>
                      Waiting: {queue.waiting} · Active: {queue.active}
                    </span>
                    <span className={cn("font-semibold", hasFailed ? "text-danger" : "text-ink")}>
                      {queue.failed} failed
                    </span>
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        {/* Bottom Right (4 cols): Failed Jobs */}
        <section
          aria-labelledby="failed-jobs-heading"
          className="flex flex-col gap-3 rounded-md border border-line bg-surface p-4 shadow-sm lg:col-span-4"
        >
          <header className="flex items-center justify-between border-b border-line pb-3">
            <h2
              id="failed-jobs-heading"
              className="font-heading text-[20px] leading-[28px] font-semibold text-ink"
            >
              Failed jobs
            </h2>
            <span className="text-[12px] font-semibold text-muted-ink tabular-nums">
              {failedJobs.length} in DLQ
            </span>
          </header>

          {failedJobs.length === 0 ? (
            <p className="py-6 text-center text-[13px] text-muted-ink">
              No failed jobs in dead-letter queue.
            </p>
          ) : (
            <div className="flex flex-col gap-2.5">
              {failedJobs.map((job) => (
                <div
                  key={job.id}
                  data-testid={`failed-job-${job.id}`}
                  className="flex flex-col gap-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-[13px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-ink tabular-nums">{job.id}</span>
                    <span className="text-[12px] text-muted-ink tabular-nums">
                      {job.attempts} attempts · {formatClockTime(job.failedAt)}
                    </span>
                  </div>
                  <p className="text-[12px] text-muted-ink">{job.error}</p>
                  <button
                    type="button"
                    onClick={() => retryFailedJob(job.id)}
                    className="inline-flex items-center justify-center gap-1.5 self-start rounded-sm border border-line bg-surface px-2.5 py-1 text-[12px] font-semibold text-ink hover:bg-background"
                  >
                    <RotateCw className="size-3" aria-hidden="true" />
                    <span>Retry</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
