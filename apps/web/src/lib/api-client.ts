/**
 * Typed REST client connecting the FrostSlot Operations Console to the live
 * NestJS + PostgreSQL + Redis + BullMQ backend (`/api/*`).
 */

import type {
  AuditEvent,
  BookingOutcome,
  BookingRequest,
  ConsoleInvariants,
  DecisionOutcome,
  FailedJob,
  Incident,
  QueueMetrics,
  ServiceHealth,
  Shipment,
  Truck,
  Zone,
} from "@/types/cold-chain";
import { formatAllocationSummary } from "./fleet-metrics";
import { getBrowserClientId } from "./client-identity";

function clientHeaders(clientIdOverride?: string): Record<string, string> {
  return { "X-Client-Id": clientIdOverride ?? getBrowserClientId() };
}

const HUB_NAME_TO_CODE: Record<string, string> = {
  Dhaka: "DHK",
  Chattogram: "CTG",
  Khulna: "KHL",
  Sylhet: "SYL",
  DHK: "DHK",
  CTG: "CTG",
  KHL: "KHL",
  SYL: "SYL",
};

export function toHubCode(nameOrCode: string): string {
  return HUB_NAME_TO_CODE[nameOrCode] ?? nameOrCode;
}

export interface ConsoleSnapshotPayload {
  serverTime: string;
  trucks: Truck[];
  shipments: Shipment[];
  incidents: Incident[];
  auditEvents: AuditEvent[];
  services: ServiceHealth[];
  queues: QueueMetrics[];
  failedJobs: FailedJob[];
  invariants?: ConsoleInvariants;
}

export async function fetchConsoleInvariants(): Promise<ConsoleInvariants> {
  const res = await fetch("/api/console/invariants");
  if (!res.ok) {
    throw new Error(`Invariants request failed with ${res.status}`);
  }
  return (await res.json()) as ConsoleInvariants;
}

export async function fetchConsoleSnapshot(): Promise<ConsoleSnapshotPayload> {
  const res = await fetch("/api/console/snapshot");
  if (!res.ok) {
    throw new Error(`Snapshot request failed with ${res.status}`);
  }
  return (await res.json()) as ConsoleSnapshotPayload;
}

export async function postBookingApi(
  request: BookingRequest,
  options?: { clientIdOverride?: string },
): Promise<BookingOutcome> {
  const res = await fetch("/api/bookings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Partner-Id": request.partnerId,
      "Idempotency-Key": request.idempotencyKey,
      ...clientHeaders(options?.clientIdOverride),
    },
    body: JSON.stringify({
      originHub: toHubCode(request.originHub),
      destinationHub: toHubCode(request.destinationHub),
      zone: request.zone,
      pallets: request.pallets,
      deliverBy: request.spoilageDeadline,
      externalRef: `UI-${request.idempotencyKey}`,
    }),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const isReplay = res.headers.get("x-idempotent-replay") === "true";

  if (res.status === 201 && isReplay) {
    const code = String(data.code ?? "");
    return {
      kind: "IDEMPOTENT_REPLAY",
      httpStatus: 201,
      shipmentId: code,
      message: `Idempotent Replay — returned existing shipment ${code} (not double-booked).`,
    };
  }

  if (res.status === 201) {
    const code = String(data.code ?? "");
    const allocs = Array.isArray(data.allocations)
      ? (data.allocations as Array<{ truckCode?: string; pallets?: number }>)
      : [];
    const summary = formatAllocationSummary(
      allocs.map((a) => ({ truckId: a.truckCode ?? "?", pallets: a.pallets ?? 0 })),
    );
    return {
      kind: "BOOKED",
      httpStatus: 201,
      shipmentId: code,
      message: `201 BOOKED — Shipment ${code} (${request.pallets} ${request.zone} ${request.pallets === 1 ? "pallet" : "pallets"})${summary ? ` allocated ${summary}` : ""}.`,
    };
  }

  if (res.status === 422) {
    return {
      kind: "KEY_REUSED",
      httpStatus: 422,
      message: `422 KEY_REUSED — ${String(data.message ?? "Idempotency key reused with a different payload.")}`,
    };
  }

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after") ?? data.retryAfter ?? 1);
    return {
      kind: "RATE_LIMITED",
      httpStatus: 429,
      retryAfterSeconds: retryAfter,
      message: `429 RATE_LIMITED — ${String(data.message ?? "Too many requests.")} Retry after ${retryAfter}s.`,
    };
  }

  return {
    kind: "REJECTED",
    httpStatus: res.status,
    message: `${res.status} ${String(data.code ?? "INSUFFICIENT_CAPACITY")} — ${String(data.message ?? "Not enough compatible capacity.")}`,
  };
}

export async function postBookingAsyncApi(
  request: BookingRequest,
  options?: { clientIdOverride?: string },
): Promise<{ status: number; jobId?: string; message?: string }> {
  const res = await fetch("/api/bookings/async", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Partner-Id": request.partnerId,
      "Idempotency-Key": request.idempotencyKey,
      ...clientHeaders(options?.clientIdOverride),
    },
    body: JSON.stringify({
      originHub: toHubCode(request.originHub),
      destinationHub: toHubCode(request.destinationHub),
      zone: request.zone,
      pallets: request.pallets,
      deliverBy: request.spoilageDeadline,
      externalRef: `UI-ASYNC-${request.idempotencyKey}`,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return {
    status: res.status,
    jobId: typeof data.jobId === "string" ? data.jobId : undefined,
    message: typeof data.message === "string" ? data.message : undefined,
  };
}

export async function postAlertApi(input: {
  eventId: string;
  truckId: string;
  zone: Zone;
  holdMinutes: number;
  occurredAt?: string;
}): Promise<number> {
  const res = await fetch("/api/alerts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      eventId: input.eventId,
      truckId: input.truckId,
      zone: input.zone,
      type: "COOLING_FAILURE",
      holdMinutes: input.holdMinutes,
      occurredAt: input.occurredAt ?? new Date().toISOString(),
    }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(
      `Alert request failed (${res.status}): ${String(data.message ?? data.code ?? res.statusText)}`,
    );
  }
  return res.status;
}

export async function postApprovePlanApi(input: {
  incidentId: string;
  planId: string;
  expectedVersion: number;
  actor?: string;
  confirmPartial?: boolean;
}): Promise<DecisionOutcome> {
  const res = await fetch(`/api/incidents/${input.incidentId}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...clientHeaders() },
    body: JSON.stringify({
      planId: input.planId,
      expectedVersion: input.expectedVersion,
      actor: input.actor ?? "dispatcher-ops",
      confirmPartial: input.confirmPartial,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

  if (res.ok) {
    return {
      kind: "APPROVED",
      label: "Approved",
      message: `Plan #${input.planId} approved for incident #${input.incidentId} (v${String(data.version ?? "?")}).`,
    };
  }

  if (data.code === "PLAN_STALE") {
    return {
      kind: "STALE_PLAN",
      label: "Stale plan",
      message: `409 PLAN_STALE — ${String(data.message ?? "Target capacity changed; refreshing rescue plans.")}`,
    };
  }

  return {
    kind: "CONFLICT",
    label: "Conflict",
    message: `${res.status} ${String(data.code ?? "VERSION_CONFLICT")} — ${String(data.message ?? "Another dispatcher already decided this incident.")}`,
  };
}

export async function postOverridePlanApi(input: {
  incidentId: string;
  planId: string;
  expectedVersion: number;
  actor?: string;
  confirmPartial?: boolean;
}): Promise<DecisionOutcome> {
  const res = await fetch(`/api/incidents/${input.incidentId}/override`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...clientHeaders() },
    body: JSON.stringify({
      planId: input.planId,
      expectedVersion: input.expectedVersion,
      actor: input.actor ?? "dispatcher-ops",
      confirmPartial: input.confirmPartial,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

  if (res.ok) {
    return {
      kind: "OVERRIDDEN",
      label: "Overridden",
      message: `Plan overridden to #${input.planId} (v${String(data.version ?? "?")}).`,
    };
  }

  if (data.code === "ALREADY_PICKED_UP") {
    return {
      kind: "ALREADY_PICKED_UP",
      label: "Override blocked",
      message: `409 ALREADY_PICKED_UP — ${String(data.message ?? "Cargo already picked up.")}`,
    };
  }

  return {
    kind: "CONFLICT",
    label: "Conflict",
    message: `${res.status} ${String(data.code ?? "VERSION_CONFLICT")} — ${String(data.message ?? "Override conflicted.")}`,
  };
}

export async function postPickupApi(input: {
  incidentId: string;
  expectedVersion: number;
  actor?: string;
}): Promise<DecisionOutcome> {
  const res = await fetch(`/api/incidents/${input.incidentId}/pickup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...clientHeaders() },
    body: JSON.stringify({
      expectedVersion: input.expectedVersion,
      actor: input.actor ?? "dock-lead",
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

  if (res.ok) {
    return {
      kind: "PICKED_UP",
      label: "Picked up",
      message: `Cargo pickup completed for incident #${input.incidentId} (v${String(data.version ?? "?")}).`,
    };
  }

  return {
    kind: "CONFLICT",
    label: "Conflict",
    message: `${res.status} ${String(data.code ?? "VERSION_CONFLICT")} — ${String(data.message ?? "Pickup failed.")}`,
  };
}

export async function postReplanApi(incidentId: string): Promise<void> {
  const res = await fetch(`/api/incidents/${incidentId}/replan`, { method: "POST" });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(
      `Replan request failed (${res.status}): ${String(data.message ?? data.code ?? res.statusText)}`,
    );
  }
}

export async function postRetryJobApi(jobId: string): Promise<void> {
  const res = await fetch(`/api/system/jobs/${jobId}/retry`, { method: "POST" });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(
      `Retry job failed (${res.status}): ${String(data.message ?? data.code ?? res.statusText)}`,
    );
  }
}

export async function postResetDemoApi(): Promise<void> {
  const res = await fetch("/api/test/reset", { method: "POST" });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(
      `Reset demo failed (${res.status}): ${String(data.message ?? data.code ?? res.statusText)}`,
    );
  }
}

export async function postReplayAuditApi(input: {
  idempotencyKey: string;
  replayCount: number;
  totalRequests: number;
  shipmentCode?: string;
  actor?: string;
}): Promise<void> {
  const res = await fetch("/api/console/audit/replays", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...clientHeaders() },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new Error(
      `Replay audit failed (${res.status}): ${String(data.message ?? data.code ?? res.statusText)}`,
    );
  }
}
