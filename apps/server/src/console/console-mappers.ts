/**
 * Pure presentation formatters for Operations Console snapshots.
 */

export function strategyLabelOf(strategy: string): string {
  switch (strategy) {
    case "FASTEST":
      return "Fastest";
    case "BALANCED":
      return "Balanced";
    case "FEWEST_TRUCKS":
      return "Fewest Trucks";
    case "PARTIAL":
      return "Partial Rescue";
    default:
      return strategy;
  }
}

export function formatAllocationSummary(
  allocations: Array<{ truckCode?: string; pallets?: number }>,
): string {
  if (allocations.length === 0) return "";
  if (allocations.length === 1) {
    return `on ${allocations[0]!.truckCode ?? "?"}`;
  }
  return `split ${allocations.map((a) => `${a.truckCode ?? "?"} ×${a.pallets ?? 0}`).join(", ")}`;
}

export function formatAuditSummary(
  action: string,
  details: Record<string, unknown> | null,
  incidentId: string | null,
): string {
  const d = details ?? {};
  switch (action) {
    case "BOOKING_CREATED": {
      const allocs = Array.isArray(d.allocations)
        ? formatAllocationSummary(d.allocations as Array<{ truckCode?: string; pallets?: number }>)
        : "";
      const count = Number(d.pallets ?? 0);
      return `Booked ${String(d.shipmentCode ?? "")} (${count} ${String(d.zone ?? "")} ${count === 1 ? "pallet" : "pallets"})${allocs ? ` ${allocs}` : ""}.`;
    }
    case "INCIDENT_OPENED":
      return `Incident #${incidentId ?? "?"} opened (${String(d.kind ?? "COOLING_FAILURE")} on ${String(d.zone ?? "compartment")}).`;
    case "PLANS_GENERATED": {
      const rawModel =
        typeof d.advisorModel === "string" && d.advisorModel.length > 0
          ? d.advisorModel.replace(/^(gemini|ollama)\//, "")
          : String(d.advisor ?? "RULES");
      return `Generated ${String(d.planCount ?? 0)} rescue plan(s) for incident #${incidentId ?? "?"} (${rawModel}).`;
    }
    case "PLANS_RERANKED": {
      const rawModel =
        typeof d.advisorModel === "string" && d.advisorModel.length > 0
          ? d.advisorModel.replace(/^(gemini|ollama)\//, "")
          : String(d.advisor ?? "LLM");
      return `AI reranked ${String(d.planCount ?? 0)} rescue plan(s) for incident #${incidentId ?? "?"} (${rawModel}).`;
    }
    case "NO_CAPACITY":
      return `No rescue capacity available for incident #${incidentId ?? "?"}; affected cargo marked stranded.`;
    case "RESCUE_APPROVED":
      return `Approved ${String(d.strategy ?? "plan")} for incident #${incidentId ?? "?"} (${String(d.palletsPlaced ?? 0)} placed, ${String(d.palletsStranded ?? 0)} stranded).`;
    case "RESCUE_OVERRIDDEN":
      return `Overrode incident #${incidentId ?? "?"} to ${String(d.strategy ?? "plan")} (#${String(d.newPlanId ?? "?")}).`;
    case "RESCUE_CONFLICT":
      return `Conflicting decision rejected (409 VERSION_CONFLICT) on incident #${incidentId ?? "?"}.`;
    case "RESCUE_STALE":
      return `Stale plan rejected (409 PLAN_STALE) on incident #${incidentId ?? "?"}: ${String(d.reason ?? "capacity changed")}.`;
    case "PICKUP_COMPLETED":
      return `Cargo pickup confirmed for incident #${incidentId ?? "?"}.`;
    case "OVERRIDE_BLOCKED":
      return `Override blocked after pickup (409 ALREADY_PICKED_UP) on incident #${incidentId ?? "?"}.`;
    case "IDEMPOTENT_REPLAY_BATCH":
      return `Idempotent replays ×${Number(d.replayCount ?? 0)} for key ${String(d.idempotencyKey ?? "?")}.`;
    default:
      return action;
  }
}
