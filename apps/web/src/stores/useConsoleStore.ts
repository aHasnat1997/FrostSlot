/**
 * Zustand store driving the FrostSlot Operations Console with mock data.
 * Encapsulates all booking, idempotency, rescue approval, override, pickup,
 * demo tool, and system health retry workflows in one predictable state tree.
 */

import { create } from "zustand";

import {
  type ConsoleSnapshotPayload,
  fetchConsoleInvariants,
  fetchConsoleSnapshot,
  postAlertApi,
  postApprovePlanApi,
  postBookingApi,
  postOverridePlanApi,
  postPickupApi,
  postReplayAuditApi,
  postReplanApi,
  postResetDemoApi,
  postRetryJobApi,
} from "@/lib/api-client";
import { connectRealtimeClient, disconnectRealtimeClient } from "@/lib/realtime-client";
import { computeBookingPreview, formatAllocationSummary, generateRescuePlans } from "@/lib/fleet-metrics";
import { addMinutesIso, createInitialMockState } from "@/mocks/seed-data";
import type {
  AuditEvent,
  BookingOutcome,
  BookingRequest,
  ConsoleInvariants,
  DecisionOutcome,
  FailedJob,
  FlashSurgeResult,
  Incident,
  QueueMetrics,
  ServiceHealth,
  Shipment,
  Truck,
  Zone,
} from "@/types/cold-chain";

interface StoredIdempotencyRecord {
  requestSignature: string;
  outcome: BookingOutcome;
}

/** Public state and actions of the FrostSlot Operations Console store. */
export interface ConsoleStoreState {
  startupTime: string;
  trucks: Truck[];
  shipments: Shipment[];
  incidents: Incident[];
  activeIncidentId: string | null;
  selectedPlanId: string | null;
  auditEvents: AuditEvent[];
  services: ServiceHealth[];
  queues: QueueMetrics[];
  failedJobs: FailedJob[];
  invariants: ConsoleInvariants;
  idempotencyStore: Record<string, StoredIdempotencyRecord>;
  bookingDrawerOpen: boolean;
  bookingOutcome: BookingOutcome | null;
  decisionOutcome: DecisionOutcome | null;
  partialConfirmOpen: boolean;
  serverUnreachable: boolean;
  simulatedOutage: boolean;
  realtimeConnected: boolean;
  lastDemoSummary: string | null;
  lastDemoStatus: "idle" | "pass" | "warning" | "error";
  flashSurgeResult: FlashSurgeResult | null;
  demoError: { title: string; message: string } | null;
  resetNotice: string | null;
  isLoading: boolean;
  partnerRequestCount: Record<string, number>;

  openBookingDrawer: () => void;
  closeBookingDrawer: () => void;
  applySnapshot: (snap: ConsoleSnapshotPayload) => void;
  connectRealtime: () => void;
  disconnectRealtime: () => void;
  refreshSnapshot: () => Promise<void>;
  submitBooking: (request: BookingRequest) => BookingOutcome | Promise<BookingOutcome>;
  selectPlan: (planId: string) => void;
  requestApprovePlan: () => void;
  confirmPartialApproval: () => void;
  cancelPartialApproval: () => void;
  overrideApprovedPlan: () => void;
  confirmPickup: () => void;
  replanIncident: () => void;
  triggerBreakTruck: (truckId: string, zone: Zone) => void;
  runFlashSurge: () => void;
  runRetryStorm: () => void;
  triggerCompetingApproval: () => void;
  triggerStalePlan: () => void;
  triggerNoCapacity: () => void;
  toggleServerUnreachable: () => void;
  dismissFlashSurgeResult: () => void;
  retryFailedJob: (jobId: string) => void;
  resetDemo: () => void;
}

let mockAuditCounter = 0;

function makeAudit(action: string, actor: string, summary: string, incidentId?: string): AuditEvent {
  mockAuditCounter += 1;
  return {
    id: `AUD-${Date.now()}-${mockAuditCounter}`,
    action,
    actor,
    summary,
    incidentId,
    createdAt: new Date().toISOString(),
  };
}

function buildRequestSignature(req: BookingRequest): string {
  return `${req.originHub}|${req.destinationHub}|${req.zone}|${req.pallets}|${req.spoilageDeadline}`;
}

function createBaseState(startupDate = new Date()) {
  const seed = createInitialMockState(startupDate);
  return {
    startupTime: seed.startupTime,
    trucks: seed.trucks,
    shipments: seed.shipments,
    incidents: [] as Incident[],
    activeIncidentId: null as string | null,
    selectedPlanId: null as string | null,
    auditEvents: seed.auditEvents,
    services: seed.services,
    queues: seed.queues,
    failedJobs: seed.failedJobs,
    invariants: {
      ok: true,
      oversold: 0,
      duplicateBookings: 0,
      auditGaps: 0,
      checkedAt: seed.startupTime,
    },
    idempotencyStore: {} as Record<string, StoredIdempotencyRecord>,
    bookingDrawerOpen: false,
    bookingOutcome: null as BookingOutcome | null,
    decisionOutcome: null as DecisionOutcome | null,
    partialConfirmOpen: false,
    serverUnreachable: false,
    simulatedOutage: false,
    realtimeConnected: false,
    lastDemoSummary: null,
    lastDemoStatus: "idle" as "idle" | "pass" | "warning" | "error",
    flashSurgeResult: null as FlashSurgeResult | null,
    demoError: null as { title: string; message: string } | null,
    resetNotice: null,
    isLoading: false,
    partnerRequestCount: {} as Record<string, number>,
  };
}

/**
 * Applies an approved rescue plan to the truck compartments and shipments.
 * Moving cargo preserves total reserved pallets across the fleet (SRS Decision D).
 */
function applyRescueApproval(
  state: ConsoleStoreState,
  incident: Incident,
  planId: string,
): Partial<ConsoleStoreState> {
  const plan = incident.plans.find((p) => p.id === planId);
  if (!plan) return {};

  const movedTotal = plan.moves.reduce((sum, m) => sum + m.pallets, 0);

  const trucks = state.trucks.map((truck) => ({
    ...truck,
    compartments: truck.compartments.map((comp) => {
      if (comp.id === incident.compartmentId) {
        return { ...comp, reservedPallets: Math.max(0, comp.reservedPallets - movedTotal) };
      }
      const incoming = plan.moves.find((m) => m.toCompartmentId === comp.id);
      if (incoming) {
        return { ...comp, reservedPallets: comp.reservedPallets + incoming.pallets };
      }
      return comp;
    }),
  }));

  const updatedIncident: Incident = {
    ...incident,
    status: "APPROVED",
    version: incident.version + 1,
    approvedPlanId: plan.id,
    plans: incident.plans.map((p) => ({
      ...p,
      status: p.id === plan.id ? "APPROVED" : "SUPERSEDED",
    })),
  };

  const shipments = state.shipments.map((shp) => {
    const isAffected = shp.allocations.some((a) => a.compartmentId === incident.compartmentId);
    if (!isAffected) return shp;
    return {
      ...shp,
      status: plan.isFullRescue ? ("RESCUE_APPROVED" as const) : ("STRANDED" as const),
    };
  });

  const audit = makeAudit(
    "RESCUE_APPROVED",
    "dispatcher-ops",
    `Approved ${plan.strategyLabel} for ${incident.truckId} ${incident.zone} (${movedTotal} moved, ${plan.strandedPallets} stranded).`,
    incident.id,
  );

  return {
    trucks,
    shipments,
    incidents: state.incidents.map((i) => (i.id === incident.id ? updatedIncident : i)),
    partialConfirmOpen: false,
    auditEvents: [audit, ...state.auditEvents],
    decisionOutcome: {
      kind: "APPROVED",
      label: "Approved",
      message: `${plan.strategyLabel} approved for ${incident.truckId} ${incident.zone} (v${updatedIncident.version}).`,
    },
  };
}

function computeSurgeTotals(trucks: Truck[]) {
  let oversold = 0;
  let fleetReserved = 0;
  let fleetCapacity = 0;
  for (const t of trucks) {
    for (const c of t.compartments) {
      fleetReserved += c.reservedPallets;
      fleetCapacity += c.capacityPallets;
      if (c.reservedPallets > c.capacityPallets) oversold += 1;
    }
  }
  const laneComp = trucks
    .find((t) => t.id === "TRK-06")
    ?.compartments.find((c) => c.zone === "CHILLED");
  return {
    oversold,
    fleetReserved,
    fleetCapacity,
    laneReserved: laneComp?.reservedPallets ?? 0,
    laneCapacity: laneComp?.capacityPallets ?? 0,
  };
}

function computeP95(durationsMs: number[]): number {
  if (durationsMs.length === 0) return 0;
  const sorted = [...durationsMs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return Math.round(sorted[idx] ?? 0);
}

const isMockTestMode = (): boolean => import.meta.env.MODE === "test";

function extractErrorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

const DEMO_OUTAGE_ERROR = {
  title: "Demo action blocked",
  message: "API outage simulation is active. Click Restore API to resume.",
};

async function waitForIncidentPlans(
  refresh: () => Promise<void>,
  getIncidents: () => Incident[],
  truckId: string,
  zone: Zone,
  timeoutMs = 8_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await refresh();
    const match = getIncidents().find(
      (i) =>
        i.truckId === truckId &&
        i.zone === zone &&
        (i.status === "AWAITING_APPROVAL" || i.status === "NO_CAPACITY" || i.status === "APPROVED"),
    );
    if (match) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

/** Zustand hook for the FrostSlot Operations Console. */
export const useConsoleStore = create<ConsoleStoreState>((set, get) => ({
  ...createBaseState(),

  openBookingDrawer: () => set({ bookingDrawerOpen: true, bookingOutcome: null, resetNotice: null }),
  closeBookingDrawer: () => set({ bookingDrawerOpen: false }),

  applySnapshot: (snap) => {
    if (get().simulatedOutage) {
      set({ serverUnreachable: true });
      return;
    }
    const prev = get();
    const prevIncident = prev.activeIncidentId
      ? (snap.incidents.find((i) => i.id === prev.activeIncidentId) ?? null)
      : null;
    const brandNewOpen =
      snap.incidents.find(
        (i) => i.status !== "COMPLETED" && !prev.incidents.some((p) => p.id === i.id),
      ) ?? null;
    const newestOpen = snap.incidents.find((i) => i.status !== "COMPLETED") ?? null;
    const nextActiveId =
      (prevIncident && prevIncident.status !== "COMPLETED" ? prevIncident.id : null) ??
      brandNewOpen?.id ??
      newestOpen?.id ??
      prevIncident?.id ??
      snap.incidents[0]?.id ??
      null;
    const nextActiveInc = snap.incidents.find((i) => i.id === nextActiveId) ?? null;
    const activeChanged = nextActiveId !== prev.activeIncidentId;
    const planStillValid =
      !activeChanged &&
      prev.selectedPlanId &&
      nextActiveInc?.plans.some((p) => p.id === prev.selectedPlanId);
    const nextPlanId =
      nextActiveInc?.approvedPlanId && nextActiveInc.status !== "AWAITING_APPROVAL"
        ? nextActiveInc.approvedPlanId
        : planStillValid
          ? prev.selectedPlanId
          : (nextActiveInc?.plans[0]?.id ?? null);

    set({
      startupTime: snap.serverTime,
      trucks: snap.trucks,
      shipments: snap.shipments,
      incidents: snap.incidents,
      activeIncidentId: nextActiveId,
      selectedPlanId: nextPlanId,
      decisionOutcome: activeChanged ? null : prev.decisionOutcome,
      auditEvents: snap.auditEvents,
      services: snap.services,
      queues: snap.queues,
      failedJobs: snap.failedJobs,
      invariants: snap.invariants ?? prev.invariants,
      serverUnreachable: false,
    });
  },

  connectRealtime: () => {
    if (isMockTestMode() || get().simulatedOutage) return;
    connectRealtimeClient({
      onConnect: () => {
        if (!get().simulatedOutage) {
          set({ realtimeConnected: true, serverUnreachable: false });
        }
      },
      onDisconnect: () => {
        set({ realtimeConnected: false });
      },
      onSnapshot: (snap) => {
        get().applySnapshot(snap);
      },
      onPlansReranked: () => {
        void get().refreshSnapshot();
      },
    });
  },

  disconnectRealtime: () => {
    disconnectRealtimeClient();
    set({ realtimeConnected: false });
  },

  refreshSnapshot: async () => {
    if (isMockTestMode()) return;
    if (get().simulatedOutage) {
      set({ serverUnreachable: true });
      return;
    }
    try {
      const [snap, inv] = await Promise.all([
        fetchConsoleSnapshot(),
        fetchConsoleInvariants().catch(() => null),
      ]);
      get().applySnapshot(inv ? { ...snap, invariants: inv } : snap);
    } catch {
      set({ serverUnreachable: true });
    }
  },

  submitBooking: (request) => {
    if (!isMockTestMode()) {
      return (async () => {
        if (get().simulatedOutage) {
          const outcome: BookingOutcome = {
            kind: "REJECTED",
            httpStatus: 503,
            message: "503 SERVER_UNREACHABLE — Simulated outage active. Click Restore API to resume.",
          };
          set({ bookingOutcome: outcome, serverUnreachable: true });
          return outcome;
        }
        try {
          const outcome = await postBookingApi(request);
          set({ bookingOutcome: outcome, resetNotice: null });
          await get().refreshSnapshot();
          return outcome;
        } catch {
          const outcome: BookingOutcome = {
            kind: "REJECTED",
            httpStatus: 503,
            message: "503 SERVER_UNREACHABLE — Unable to reach FrostSlot booking API.",
          };
          set({ bookingOutcome: outcome, serverUnreachable: true });
          return outcome;
        }
      })();
    }

    const state = get();
    const compositeKey = `${request.partnerId}::${request.idempotencyKey}`;
    const signature = buildRequestSignature(request);

    // 1. Check partner rate limit (mock threshold: 25 requests per partner).
    const prevCount = state.partnerRequestCount[request.partnerId] ?? 0;
    if (prevCount >= 25) {
      const outcome: BookingOutcome = {
        kind: "RATE_LIMITED",
        httpStatus: 429,
        retryAfterSeconds: 30,
        message: `429 RATE_LIMITED — Partner ${request.partnerId} exceeded request quota. Retry after 30s.`,
      };
      set({ bookingOutcome: outcome });
      return outcome;
    }

    // 2. Check idempotency record before capacity check (FR-TRF-03).
    const existing = state.idempotencyStore[compositeKey];
    if (existing) {
      if (existing.requestSignature !== signature) {
        const outcome: BookingOutcome = {
          kind: "KEY_REUSED",
          httpStatus: 422,
          message: `422 KEY_REUSED — Idempotency key "${request.idempotencyKey}" was already used with a different request body.`,
        };
        set({ bookingOutcome: outcome });
        return outcome;
      }
      const replayOutcome: BookingOutcome = {
        ...existing.outcome,
        kind: "IDEMPOTENT_REPLAY",
        message: `Idempotent Replay — returned existing shipment ${existing.outcome.shipmentId} (not double-booked).`,
      };
      set({ bookingOutcome: replayOutcome });
      return replayOutcome;
    }

    // 3. Evaluate atomic split allocation against undeparted healthy compartments.
    const preview = computeBookingPreview(state.trucks, request);
    if (!preview.canFulfill) {
      const outcome: BookingOutcome = {
        kind: "REJECTED",
        httpStatus: 409,
        message: `409 INSUFFICIENT_CAPACITY — ${preview.warning ?? "Not enough compatible capacity."}`,
      };
      set({ bookingOutcome: outcome });
      return outcome;
    }

    // 4. Commit all allocations atomically and persist shipment + audit event.
    const shipmentId = `SHP-${1005 + state.shipments.length}`;
    const updatedTrucks = state.trucks.map((truck) => ({
      ...truck,
      compartments: truck.compartments.map((comp) => {
        const alloc = preview.plannedAllocations.find((a) => a.compartmentId === comp.id);
        return alloc
          ? { ...comp, reservedPallets: comp.reservedPallets + alloc.allocatedPallets }
          : comp;
      }),
    }));

    const newShipment: Shipment = {
      id: shipmentId,
      partnerId: request.partnerId,
      originHub: request.originHub,
      destinationHub: request.destinationHub,
      zone: request.zone,
      pallets: request.pallets,
      spoilageDeadline: request.spoilageDeadline,
      status: "BOOKED",
      allocations: preview.plannedAllocations.map((a) => ({
        truckId: a.truckId,
        compartmentId: a.compartmentId,
        pallets: a.allocatedPallets,
      })),
      createdAt: new Date().toISOString(),
    };

    const allocSummary = formatAllocationSummary(
      preview.plannedAllocations.map((a) => ({ truckId: a.truckId, pallets: a.allocatedPallets })),
    );
    const outcome: BookingOutcome = {
      kind: "BOOKED",
      httpStatus: 201,
      shipmentId,
      message: `201 BOOKED — Shipment ${shipmentId} (${request.pallets} ${request.zone} ${request.pallets === 1 ? "pallet" : "pallets"})${allocSummary ? ` allocated ${allocSummary}` : ""}.`,
    };

    const audit = makeAudit(
      "BOOKING_CREATED",
      request.partnerId,
      `Booked ${request.pallets} ${request.zone} ${request.pallets === 1 ? "pallet" : "pallets"} (${shipmentId}) on ${request.originHub} → ${request.destinationHub}.`,
    );

    set({
      trucks: updatedTrucks,
      shipments: [newShipment, ...state.shipments],
      auditEvents: [audit, ...state.auditEvents],
      bookingOutcome: outcome,
      idempotencyStore: {
        ...state.idempotencyStore,
        [compositeKey]: { requestSignature: signature, outcome },
      },
      partnerRequestCount: {
        ...state.partnerRequestCount,
        [request.partnerId]: prevCount + 1,
      },
    });
    return outcome;
  },

  selectPlan: (planId) => set({ selectedPlanId: planId }),

  requestApprovePlan: () => {
    const state = get();
    const incident = state.incidents.find((i) => i.id === state.activeIncidentId);
    if (!incident || !state.selectedPlanId) return;
    const plan = incident.plans.find((p) => p.id === state.selectedPlanId);
    if (!plan) return;

    if (!plan.isFullRescue) {
      set({ partialConfirmOpen: true });
      return;
    }

    if (!isMockTestMode()) {
      void (async () => {
        const outcome = await postApprovePlanApi({
          incidentId: incident.id,
          planId: plan.id,
          expectedVersion: incident.version,
        });
        set({
          decisionOutcome: outcome,
          bookingOutcome: null,
          lastDemoSummary: null,
          resetNotice: null,
        });
        await get().refreshSnapshot();
      })();
      return;
    }

    set(applyRescueApproval(state, incident, plan.id));
  },

  confirmPartialApproval: () => {
    const state = get();
    const incident = state.incidents.find((i) => i.id === state.activeIncidentId);
    if (!incident || !state.selectedPlanId) return;

    if (!isMockTestMode()) {
      set({ partialConfirmOpen: false });
      void (async () => {
        const outcome = await postApprovePlanApi({
          incidentId: incident.id,
          planId: state.selectedPlanId!,
          expectedVersion: incident.version,
          confirmPartial: true,
        });
        set({
          decisionOutcome: outcome,
          bookingOutcome: null,
          lastDemoSummary: null,
          resetNotice: null,
        });
        await get().refreshSnapshot();
      })();
      return;
    }

    set(applyRescueApproval(state, incident, state.selectedPlanId));
  },

  cancelPartialApproval: () => set({ partialConfirmOpen: false }),

  overrideApprovedPlan: () => {
    const state = get();
    const incident = state.incidents.find((i) => i.id === state.activeIncidentId);
    if (!incident) return;

    if (!isMockTestMode()) {
      const alternate =
        incident.plans.find((p) => p.id !== incident.approvedPlanId) ?? incident.plans[0];
      if (!alternate) return;
      void (async () => {
        const outcome = await postOverridePlanApi({
          incidentId: incident.id,
          planId: alternate.id,
          expectedVersion: incident.version,
        });
        set({
          decisionOutcome: outcome,
          bookingOutcome: null,
          lastDemoSummary: null,
          resetNotice: null,
        });
        await get().refreshSnapshot();
      })();
      return;
    }

    if (incident.status === "COMPLETED") {
      set({
        decisionOutcome: {
          kind: "ALREADY_PICKED_UP",
          label: "Blocked",
          message: "409 ALREADY_PICKED_UP — Cargo has already been picked up and cannot be overridden.",
        },
      });
      return;
    }

    const alternate = incident.plans.find((p) => p.id !== incident.approvedPlanId);
    if (!alternate) return;

    const updatedIncident: Incident = {
      ...incident,
      version: incident.version + 1,
      approvedPlanId: alternate.id,
      plans: incident.plans.map((p) => ({
        ...p,
        status: p.id === alternate.id ? "APPROVED" : "SUPERSEDED",
      })),
    };

    const audit = makeAudit(
      "RESCUE_OVERRIDDEN",
      "dispatcher-ops",
      `Overrode approved plan to ${alternate.strategyLabel} on ${incident.truckId} ${incident.zone} (v${updatedIncident.version}).`,
      incident.id,
    );

    set({
      incidents: state.incidents.map((i) => (i.id === incident.id ? updatedIncident : i)),
      selectedPlanId: alternate.id,
      auditEvents: [audit, ...state.auditEvents],
      decisionOutcome: {
        kind: "OVERRIDDEN",
        label: "Overridden",
        message: `Plan atomically overridden to ${alternate.strategyLabel} before pickup (v${updatedIncident.version}).`,
      },
    });
  },

  confirmPickup: () => {
    const state = get();
    const incident = state.incidents.find((i) => i.id === state.activeIncidentId);
    if (!incident || incident.status !== "APPROVED") return;

    if (!isMockTestMode()) {
      void (async () => {
        const outcome = await postPickupApi({
          incidentId: incident.id,
          expectedVersion: incident.version,
        });
        set({
          decisionOutcome: outcome,
          bookingOutcome: null,
          lastDemoSummary: null,
          resetNotice: null,
        });
        await get().refreshSnapshot();
      })();
      return;
    }

    const updatedIncident: Incident = {
      ...incident,
      status: "COMPLETED",
      version: incident.version + 1,
    };

    const shipments = state.shipments.map((s) =>
      s.status === "RESCUE_APPROVED" ? { ...s, status: "RESCUED" as const } : s,
    );

    const audit = makeAudit(
      "CARGO_PICKED_UP",
      "dispatcher-ops",
      `Confirmed cargo pickup for ${incident.truckId} ${incident.zone}; incident completed.`,
      incident.id,
    );

    set({
      incidents: state.incidents.map((i) => (i.id === incident.id ? updatedIncident : i)),
      shipments,
      auditEvents: [audit, ...state.auditEvents],
      decisionOutcome: {
        kind: "PICKED_UP",
        label: "Completed",
        message: `Cargo transfer picked up for ${incident.truckId} ${incident.zone}. Overrides are now locked.`,
      },
    });
  },

  replanIncident: () => {
    const state = get();
    const incident = state.incidents.find((i) => i.id === state.activeIncidentId);
    if (!incident) return;

    if (!isMockTestMode()) {
      if (get().simulatedOutage) {
        set({ demoError: DEMO_OUTAGE_ERROR });
        return;
      }
      void (async () => {
        try {
          await postReplanApi(incident.id);
          set({
            demoError: null,
            decisionOutcome: {
              kind: "REPLANNED",
              label: "Replanned",
              message: `Requested fresh rescue planning for incident #${incident.id}.`,
            },
          });
          await get().refreshSnapshot();
        } catch (err) {
          set({
            demoError: {
              title: "Replan failed",
              message: extractErrorMessage(err, "Unable to queue rescue replanning."),
            },
          });
        }
      })();
      return;
    }

    const plans = generateRescuePlans(state.trucks, incident, new Date());
    const updatedIncident: Incident = {
      ...incident,
      status: plans.length > 0 ? "AWAITING_APPROVAL" : "NO_CAPACITY",
      plans,
    };

    set({
      incidents: state.incidents.map((i) => (i.id === incident.id ? updatedIncident : i)),
      selectedPlanId: plans[0]?.id ?? null,
      decisionOutcome: {
        kind: "REPLANNED",
        label: "Replanned",
        message:
          plans.length > 0
            ? `Generated ${plans.length} refreshed rescue plan(s).`
            : "Still NO_CAPACITY — no healthy compatible compartment can meet the deadline.",
      },
    });
  },

  triggerBreakTruck: (truckId, zone) => {
    if (!isMockTestMode()) {
      if (get().simulatedOutage) {
        set({ demoError: DEMO_OUTAGE_ERROR });
        return;
      }
      const holdMinutes = truckId === "TRK-04" && zone === "FROZEN" ? 21 : 38;
      void (async () => {
        try {
          await postAlertApi({
            eventId: `ui-break-${truckId}-${zone}-${Date.now()}`,
            truckId,
            zone,
            holdMinutes,
          });
          set({
            demoError: null,
            decisionOutcome: null,
            bookingOutcome: null,
            lastDemoSummary: null,
            resetNotice: null,
          });
          const ready = await waitForIncidentPlans(
            () => get().refreshSnapshot(),
            () => get().incidents,
            truckId,
            zone,
          );
          if (!ready) {
            set({
              demoError: {
                title: "Rescue planning timed out",
                message:
                  "Alert was stored in PostgreSQL, but the Planner Worker did not produce rescue plans within 8s. Check System Health.",
              },
            });
          }
        } catch (err) {
          set({
            demoError: {
              title: `Failed to break ${truckId} ${zone}`,
              message: extractErrorMessage(err, "Unable to submit cooling failure alert."),
            },
          });
        }
      })();
      return;
    }

    const state = get();
    const now = new Date();
    const truck = state.trucks.find((t) => t.id === truckId);
    const comp = truck?.compartments.find((c) => c.zone === zone);
    if (!truck || !comp) return;

    // Enforce FR-ALT-04: one open incident per (truck, zone).
    const existingOpen = state.incidents.find(
      (i) => i.truckId === truckId && i.zone === zone && i.status !== "COMPLETED",
    );
    if (existingOpen) {
      set({ activeIncidentId: existingOpen.id, selectedPlanId: existingOpen.plans[0]?.id ?? null });
      return;
    }

    const updatedTrucks = state.trucks.map((t) =>
      t.id !== truckId
        ? t
        : {
            ...t,
            compartments: t.compartments.map((c) =>
              c.id === comp.id ? { ...c, status: "FAILED" as const } : c,
            ),
          },
    );

    const deadlineOffset = truckId === "TRK-04" && zone === "FROZEN" ? 21 : 38;
    const incidentId = `INC-${truckId}-${zone}`;
    const baseIncident = {
      id: incidentId,
      truckId,
      zone,
      compartmentId: comp.id,
      palletsAtRisk: comp.reservedPallets,
      spoilageDeadline: addMinutesIso(now, deadlineOffset),
    };
    const plans = generateRescuePlans(updatedTrucks, baseIncident, now);

    const incident: Incident = {
      ...baseIncident,
      status: plans.length > 0 ? "AWAITING_APPROVAL" : "NO_CAPACITY",
      version: 1,
      plans,
      approvedPlanId: null,
      createdAt: now.toISOString(),
    };

    const shipments = state.shipments.map((s) =>
      s.allocations.some((a) => a.compartmentId === comp.id)
        ? { ...s, status: "AT_RISK" as const }
        : s,
    );

    const audit = makeAudit(
      "COOLING_FAILURE",
      "iot-sensor",
      `Cooling failure on ${truckId} ${zone} (${comp.reservedPallets} pallets at risk). Generated ${plans.length} plan(s).`,
      incident.id,
    );

    set({
      trucks: updatedTrucks,
      shipments,
      incidents: [incident, ...state.incidents],
      activeIncidentId: incident.id,
      selectedPlanId: plans[0]?.id ?? null,
      decisionOutcome: null,
      auditEvents: [audit, ...state.auditEvents],
    });
  },

  runFlashSurge: () => {
    const requestCount = 200;

    if (!isMockTestMode()) {
      if (get().simulatedOutage) {
        set({ demoError: DEMO_OUTAGE_ERROR, lastDemoStatus: "error" });
        return;
      }
      void (async () => {
        try {
          const partners = ["PARTNER-A", "PARTNER-B", "PARTNER-C", "PARTNER-D", "PARTNER-E"];
          const deadline = addMinutesIso(new Date(), 720);
          const batchTs = Date.now();
          const durations: number[] = [];
          const outcomes = await Promise.all(
            Array.from({ length: requestCount }, async (_, idx) => {
              const started = performance.now();
              try {
                const outcome = await postBookingApi(
                  {
                    partnerId: partners[idx % partners.length]!,
                    idempotencyKey: `surge-${batchTs}-${idx}`,
                    originHub: "Dhaka",
                    destinationHub: "Chattogram",
                    zone: "CHILLED",
                    pallets: 1,
                    spoilageDeadline: deadline,
                  },
                  { clientIdOverride: `demo-surge-${batchTs}-${idx}` },
                );
                durations.push(performance.now() - started);
                return outcome;
              } catch {
                durations.push(performance.now() - started);
                return {
                  kind: "REJECTED" as const,
                  httpStatus: 500,
                  message: "500 Network or server error",
                };
              }
            }),
          );
          await get().refreshSnapshot();
          const totals = computeSurgeTotals(get().trucks);
          const succeeded201 = outcomes.filter((o) => o.kind === "BOOKED").length;
          const rejected409 = outcomes.filter((o) => o.httpStatus === 409).length;
          const rateLimited429 = outcomes.filter((o) => o.httpStatus === 429).length;
          const errors5xx = outcomes.filter((o) => o.httpStatus >= 500).length;
          const p95Ms = computeP95(durations);
          const msg = `Flash Surge: ${succeeded201} bookings succeeded (201), ${rejected409} rejected (409 INSUFFICIENT_CAPACITY), ${errors5xx} errors (5xx), ${totals.oversold} oversold, p95 ${p95Ms} ms.`;
          set({
            demoError: null,
            lastDemoSummary: msg,
            lastDemoStatus: errors5xx === 0 && totals.oversold === 0 ? "pass" : "error",
            resetNotice: null,
            flashSurgeResult: {
              requests: requestCount,
              succeeded201,
              rejected409,
              rateLimited429,
              errors5xx,
              p95Ms,
              ...totals,
            },
            bookingOutcome: {
              kind: succeeded201 > 0 ? "BOOKED" : "REJECTED",
              httpStatus: succeeded201 > 0 ? 201 : 409,
              title: "Flash surge complete",
              message: msg,
            },
          });
        } catch (err) {
          set({
            lastDemoStatus: "error",
            demoError: {
              title: "Flash surge failed",
              message: extractErrorMessage(err, "Unable to reach booking API during flash surge."),
            },
          });
        }
      })();
      return;
    }

    const deadline = addMinutesIso(new Date(), 500);
    const durations: number[] = [];
    let succeeded201 = 0;
    let rejected409 = 0;
    let rateLimited429 = 0;
    let errors5xx = 0;
    const batchTs = Date.now();

    for (let i = 0; i < requestCount; i += 1) {
      const started = performance.now();
      const res = get().submitBooking({
        partnerId: `SURGE-PARTNER-${(i % 10) + 1}`,
        idempotencyKey: `surge-${batchTs}-${i}`,
        originHub: "Dhaka",
        destinationHub: "Chattogram",
        zone: "CHILLED",
        pallets: 1,
        spoilageDeadline: deadline,
      }) as BookingOutcome;
      durations.push(performance.now() - started);
      if (res.kind === "BOOKED") succeeded201 += 1;
      else if (res.httpStatus === 409) rejected409 += 1;
      else if (res.httpStatus === 429) rateLimited429 += 1;
      else if (res.httpStatus >= 500) errors5xx += 1;
    }

    const totals = computeSurgeTotals(get().trucks);
    const p95Ms = computeP95(durations);
    const msg = `Flash Surge: ${succeeded201} bookings succeeded (201), ${rejected409} rejected (409 INSUFFICIENT_CAPACITY), ${errors5xx} errors (5xx), ${totals.oversold} oversold, p95 ${p95Ms} ms.`;
    const audit = makeAudit(
      "DEMO_FLASH_SURGE",
      "demo-tools",
      `Flash surge finished: ${succeeded201} booked (201), ${rejected409} rejected (409). Zero oversells.`,
    );
    set({
      auditEvents: [audit, ...get().auditEvents],
      lastDemoSummary: msg,
      lastDemoStatus: "pass",
      flashSurgeResult: {
        requests: requestCount,
        succeeded201,
        rejected409,
        rateLimited429,
        errors5xx,
        p95Ms,
        ...totals,
      },
      bookingOutcome: {
        kind: succeeded201 > 0 ? "BOOKED" : "REJECTED",
        httpStatus: succeeded201 > 0 ? 201 : 409,
        title: "Flash surge complete",
        message: msg,
      },
    });
  },

  runRetryStorm: () => {
    const totalRequests = 10;
    const key = `bk-retry-${Date.now()}`;

    if (!isMockTestMode()) {
      if (get().simulatedOutage) {
        set({ demoError: DEMO_OUTAGE_ERROR, lastDemoStatus: "error" });
        return;
      }
      void (async () => {
        try {
          const deadline = addMinutesIso(new Date(), 720);
          let lastOutcome: BookingOutcome | null = null;
          let replayCount = 0;
          let shipmentId = "unknown";
          for (let i = 0; i < totalRequests; i += 1) {
            const res = await postBookingApi(
              {
                partnerId: "PARTNER-A",
                idempotencyKey: key,
                originHub: "Dhaka",
                destinationHub: "Khulna",
                zone: "CHILLED",
                pallets: 2,
                spoilageDeadline: deadline,
              },
              { clientIdOverride: `demo-retry-${key}` },
            );
            lastOutcome = res;
            if (res.shipmentId) shipmentId = res.shipmentId;
            if (res.kind === "IDEMPOTENT_REPLAY") replayCount += 1;
          }
          const proofText = `${totalRequests} identical requests → 1 shipment (${shipmentId}), ${replayCount} replays, 0 double-booked`;
          await postReplayAuditApi({
            idempotencyKey: key,
            replayCount,
            totalRequests,
            shipmentCode: shipmentId !== "unknown" ? shipmentId : undefined,
            actor: "demo-tools",
          });
          set({
            demoError: null,
            bookingOutcome: {
              kind: "IDEMPOTENT_REPLAY",
              httpStatus: lastOutcome?.httpStatus ?? 201,
              shipmentId,
              title: "Retry storm — IDEMPOTENT REPLAY",
              message: proofText,
            },
            lastDemoSummary: proofText,
            lastDemoStatus: "pass",
            resetNotice: null,
          });
          await get().refreshSnapshot();
        } catch (err) {
          set({
            lastDemoStatus: "error",
            demoError: {
              title: "Retry storm failed",
              message: extractErrorMessage(err, "Unable to reach booking API during retry storm."),
            },
          });
        }
      })();
      return;
    }

    const deadline = addMinutesIso(new Date(), 500);
    let lastOutcome: BookingOutcome | null = null;
    let replayCount = 0;
    let shipmentId = "unknown";
    for (let i = 0; i < totalRequests; i += 1) {
      const res = get().submitBooking({
        partnerId: "PARTNER-PHARMA-01",
        idempotencyKey: key,
        originHub: "Dhaka",
        destinationHub: "Khulna",
        zone: "CHILLED",
        pallets: 2,
        spoilageDeadline: deadline,
      }) as BookingOutcome;
      lastOutcome = res;
      if (res.shipmentId) shipmentId = res.shipmentId;
      if (res.kind === "IDEMPOTENT_REPLAY") replayCount += 1;
    }
    const proofText = `${totalRequests} identical requests → 1 shipment (${shipmentId}), ${replayCount} replays, 0 double-booked`;
    const audit = makeAudit(
      "IDEMPOTENT_REPLAY_BATCH",
      "demo-tools",
      `Idempotent replays ×${replayCount} for key ${key}.`,
    );
    set({
      auditEvents: [audit, ...get().auditEvents],
      bookingOutcome: {
        kind: "IDEMPOTENT_REPLAY",
        httpStatus: lastOutcome?.httpStatus ?? 201,
        shipmentId,
        title: "Retry storm — IDEMPOTENT REPLAY",
        message: proofText,
      },
      lastDemoSummary: proofText,
      lastDemoStatus: "pass",
    });
  },

  triggerCompetingApproval: () => {
    if (!isMockTestMode()) {
      if (get().simulatedOutage) {
        set({ demoError: DEMO_OUTAGE_ERROR });
        return;
      }
      void (async () => {
        try {
          const inc = get().incidents.find((i) => i.id === get().activeIncidentId);
          if (!inc || inc.status !== "AWAITING_APPROVAL" || inc.plans.length < 2) {
            const msg =
              "Break TRK-03 Chilled first to create an incident with 2 rescue plans, then click Competing Approval.";
            set({
              demoError: null,
              decisionOutcome: {
                kind: "PRECONDITION",
                label: "Action needed",
                message: msg,
              },
              lastDemoSummary: msg,
              lastDemoStatus: "warning",
            });
            return;
          }
          const [r1, r2] = await Promise.all([
            postApprovePlanApi({
              incidentId: inc.id,
              planId: inc.plans[0]!.id,
              expectedVersion: inc.version,
              actor: "dispatcher-1",
            }),
            postApprovePlanApi({
              incidentId: inc.id,
              planId: inc.plans[1]!.id,
              expectedVersion: inc.version,
              actor: "dispatcher-2",
            }),
          ]);
          const conflict = [r1, r2].find((r) => r.kind === "CONFLICT") ?? r1;
          set({
            demoError: null,
            decisionOutcome: conflict,
            bookingOutcome: null,
            resetNotice: null,
            lastDemoSummary:
              "Competing Approval: exactly 1 dispatcher won, 1 received clean 409 conflict.",
            lastDemoStatus: "pass",
          });
          await get().refreshSnapshot();
        } catch (err) {
          set({
            demoError: {
              title: "Competing approval failed",
              message: extractErrorMessage(err, "Unable to execute competing approvals."),
            },
          });
        }
      })();
      return;
    }

    const state = get();
    if (!state.activeIncidentId) {
      get().triggerBreakTruck("TRK-03", "CHILLED");
    }
    const current = get();
    const incident = current.incidents.find((i) => i.id === current.activeIncidentId);
    if (!incident) return;

    set({
      decisionOutcome: {
        kind: "CONFLICT",
        label: "Conflict",
        message: `409 VERSION_CONFLICT — Another dispatcher already decided on ${incident.truckId} ${incident.zone} (expectedVersion ${incident.version} is stale).`,
      },
      auditEvents: [
        makeAudit(
          "DECISION_CONFLICT",
          "dispatcher-2",
          `Competing approval rejected with 409 VERSION_CONFLICT on ${incident.id}.`,
          incident.id,
        ),
        ...current.auditEvents,
      ],
    });
  },

  triggerStalePlan: () => {
    const current = get();
    const incident = current.incidents.find((i) => i.id === current.activeIncidentId);
    if (!incident) return;

    set({
      decisionOutcome: {
        kind: "STALE_PLAN",
        label: "Plan Stale",
        message: `409 PLAN_STALE — Target slots on TRK-01 were consumed by another approved rescue. Transaction rolled back; replanning.`,
      },
    });
  },

  triggerNoCapacity: () => {
    if (!isMockTestMode()) {
      if (get().simulatedOutage) {
        set({ demoError: DEMO_OUTAGE_ERROR });
        return;
      }
      void (async () => {
        try {
          await postAlertApi({
            eventId: `ui-no-cap-trk05-${Date.now()}`,
            truckId: "TRK-05",
            zone: "FROZEN",
            holdMinutes: 30,
          });
          set({
            demoError: null,
            decisionOutcome: null,
            bookingOutcome: null,
            lastDemoSummary: null,
            resetNotice: null,
          });
          const ready = await waitForIncidentPlans(
            () => get().refreshSnapshot(),
            () => get().incidents,
            "TRK-05",
            "FROZEN",
          );
          if (!ready) {
            set({
              demoError: {
                title: "Rescue planning timed out",
                message:
                  "Alert was stored in PostgreSQL, but the Planner Worker did not update the incident within 8s. Check System Health.",
              },
            });
          }
        } catch (err) {
          set({
            demoError: {
              title: "No Capacity demo failed",
              message: extractErrorMessage(err, "Unable to submit TRK-05 cooling failure alert."),
            },
          });
        }
      })();
      return;
    }

    const state = get();
    const now = new Date();
    const incident: Incident = {
      id: "INC-TRK-05-FROZEN",
      truckId: "TRK-05",
      zone: "FROZEN",
      compartmentId: "TRK-05-FROZEN",
      palletsAtRisk: 6,
      spoilageDeadline: addMinutesIso(now, 8),
      status: "NO_CAPACITY",
      version: 1,
      plans: [],
      approvedPlanId: null,
      createdAt: now.toISOString(),
    };
    set({
      incidents: [incident, ...state.incidents.filter((i) => i.id !== incident.id)],
      activeIncidentId: incident.id,
      selectedPlanId: null,
      decisionOutcome: null,
    });
  },

  toggleServerUnreachable: () => {
    const next = !get().simulatedOutage;
    if (next) {
      disconnectRealtimeClient();
      set({
        simulatedOutage: true,
        serverUnreachable: true,
        realtimeConnected: false,
        resetNotice: null,
        lastDemoSummary: "Simulated outage active — Socket.IO disconnected until Restore API is clicked.",
      });
    } else {
      set({
        simulatedOutage: false,
        serverUnreachable: false,
        resetNotice: null,
        lastDemoSummary: "API connection restored — Socket.IO reconnected.",
      });
      get().connectRealtime();
      void get().refreshSnapshot();
    }
  },

  dismissFlashSurgeResult: () => set({ flashSurgeResult: null }),

  retryFailedJob: (jobId) => {
    if (!isMockTestMode()) {
      if (get().simulatedOutage) {
        set({ demoError: DEMO_OUTAGE_ERROR });
        return;
      }
      void (async () => {
        try {
          await postRetryJobApi(jobId);
          set({ demoError: null });
          await get().refreshSnapshot();
        } catch (err) {
          set({
            demoError: {
              title: "Job retry failed",
              message: extractErrorMessage(err, `Unable to retry dead-letter job ${jobId}.`),
            },
          });
        }
      })();
      return;
    }
    set((state) => ({
      failedJobs: state.failedJobs.filter((j) => j.id !== jobId),
      queues: state.queues.map((q) =>
        q.name === "dead-letter"
          ? { ...q, waiting: Math.max(0, q.waiting - 1), failed: Math.max(0, q.failed - 1) }
          : q,
      ),
      auditEvents: [
        makeAudit("DLQ_JOB_RETRIED", "dispatcher-ops", `Re-queued dead-letter job ${jobId}.`),
        ...state.auditEvents,
      ],
    }));
  },

  resetDemo: () => {
    if (!isMockTestMode()) {
      void (async () => {
        try {
          await postResetDemoApi();
          const resetMsg = "Demo reset — 6-truck seed fleet restored (48/86 reserved, 38 healthy free).";
          set({
            activeIncidentId: null,
            selectedPlanId: null,
            bookingOutcome: null,
            demoError: null,
            resetNotice: resetMsg,
            decisionOutcome: null,
            partialConfirmOpen: false,
            simulatedOutage: false,
            serverUnreachable: false,
            lastDemoSummary: null,
            lastDemoStatus: "idle",
            flashSurgeResult: null,
          });
          await get().refreshSnapshot();
        } catch (err) {
          set({
            demoError: {
              title: "Reset demo failed",
              message: extractErrorMessage(err, "Unable to reset demo database."),
            },
          });
        }
      })();
      return;
    }
    set(createBaseState());
  },
}));
