/**
 * Zustand store driving the FrostSlot Operations Console with mock data.
 * Encapsulates all booking, idempotency, rescue approval, override, pickup,
 * demo tool, and system health retry workflows in one predictable state tree.
 */

import { create } from "zustand";

import { computeBookingPreview, generateRescuePlans } from "@/lib/fleet-metrics";
import { addMinutesIso, createInitialMockState } from "@/mocks/seed-data";
import type {
  AuditEvent,
  BookingOutcome,
  BookingRequest,
  DecisionOutcome,
  FailedJob,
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
  idempotencyStore: Record<string, StoredIdempotencyRecord>;
  bookingDrawerOpen: boolean;
  bookingOutcome: BookingOutcome | null;
  decisionOutcome: DecisionOutcome | null;
  partialConfirmOpen: boolean;
  serverUnreachable: boolean;
  isLoading: boolean;
  partnerRequestCount: Record<string, number>;

  openBookingDrawer: () => void;
  closeBookingDrawer: () => void;
  submitBooking: (request: BookingRequest) => BookingOutcome;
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
  retryFailedJob: (jobId: string) => void;
  resetDemo: () => void;
}

function makeAudit(action: string, actor: string, summary: string, incidentId?: string): AuditEvent {
  return {
    id: `AUD-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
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
    idempotencyStore: {} as Record<string, StoredIdempotencyRecord>,
    bookingDrawerOpen: false,
    bookingOutcome: null as BookingOutcome | null,
    decisionOutcome: null as DecisionOutcome | null,
    partialConfirmOpen: false,
    serverUnreachable: false,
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

/** Zustand hook for the FrostSlot Operations Console. */
export const useConsoleStore = create<ConsoleStoreState>((set, get) => ({
  ...createBaseState(),

  openBookingDrawer: () => set({ bookingDrawerOpen: true, bookingOutcome: null }),
  closeBookingDrawer: () => set({ bookingDrawerOpen: false }),

  submitBooking: (request) => {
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

    const outcome: BookingOutcome = {
      kind: "BOOKED",
      httpStatus: 201,
      shipmentId,
      message: `201 BOOKED — Shipment ${shipmentId} (${request.pallets} ${request.zone} pallets) allocated across ${preview.plannedAllocations.map((a) => `${a.truckId} (+${a.allocatedPallets})`).join(", ")}.`,
    };

    const audit = makeAudit(
      "BOOKING_CREATED",
      request.partnerId,
      `Booked ${request.pallets} ${request.zone} pallets (${shipmentId}) on ${request.originHub} → ${request.destinationHub}.`,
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

    set(applyRescueApproval(state, incident, plan.id));
  },

  confirmPartialApproval: () => {
    const state = get();
    const incident = state.incidents.find((i) => i.id === state.activeIncidentId);
    if (!incident || !state.selectedPlanId) return;
    set(applyRescueApproval(state, incident, state.selectedPlanId));
  },

  cancelPartialApproval: () => set({ partialConfirmOpen: false }),

  overrideApprovedPlan: () => {
    const state = get();
    const incident = state.incidents.find((i) => i.id === state.activeIncidentId);
    if (!incident) return;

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
    const state = get();
    const deadline = addMinutesIso(new Date(), 500);
    let succeeded = 0;
    let rejected = 0;

    for (let i = 1; i <= 15; i += 1) {
      const res = get().submitBooking({
        partnerId: `SURGE-PARTNER-${i}`,
        idempotencyKey: `surge-${Date.now()}-${i}`,
        originHub: "Dhaka",
        destinationHub: "Chattogram",
        zone: "CHILLED",
        pallets: 1,
        spoilageDeadline: deadline,
      });
      if (res.kind === "BOOKED") succeeded += 1;
      else rejected += 1;
    }

    const audit = makeAudit(
      "DEMO_FLASH_SURGE",
      "demo-tools",
      `Flash surge finished: ${succeeded} booked (201), ${rejected} rejected (409). Zero oversells.`,
    );
    set({
      auditEvents: [audit, ...get().auditEvents],
      bookingOutcome: {
        kind: succeeded > 0 ? "BOOKED" : "REJECTED",
        httpStatus: succeeded > 0 ? 201 : 409,
        message: `Flash Surge: ${succeeded} bookings succeeded (201), ${rejected} rejected (409 INSUFFICIENT_CAPACITY).`,
      },
    });
    void state;
  },

  runRetryStorm: () => {
    const key = `retry-storm-${Date.now()}`;
    const deadline = addMinutesIso(new Date(), 500);
    let lastOutcome: BookingOutcome | null = null;
    for (let i = 0; i < 5; i += 1) {
      lastOutcome = get().submitBooking({
        partnerId: "PARTNER-PHARMA-01",
        idempotencyKey: key,
        originHub: "Dhaka",
        destinationHub: "Khulna",
        zone: "CHILLED",
        pallets: 2,
        spoilageDeadline: deadline,
      });
    }
    if (lastOutcome) {
      set({ bookingOutcome: lastOutcome });
    }
  },

  triggerCompetingApproval: () => {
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

  toggleServerUnreachable: () =>
    set((state) => ({ serverUnreachable: !state.serverUnreachable })),

  retryFailedJob: (jobId) =>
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
    })),

  resetDemo: () => set(createBaseState()),
}));
