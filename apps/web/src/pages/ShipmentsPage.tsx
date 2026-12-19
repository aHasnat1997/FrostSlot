/**
 * Stitch-exact Shipments page featuring an 8/4 split layout:
 * - Left (8 cols): Search bar, colored lifecycle filter chips, and interactive table
 * - Right (4 cols): Shipment Status Timeline inspector (`Booked → At risk → Rescue approved → Rescued`)
 */

import { useEffect, useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, Search, Snowflake, Thermometer } from "lucide-react";

import { formatClockTime } from "@/lib/fleet-metrics";
import { cn } from "@/lib/utils";
import { useConsoleStore } from "@/stores/useConsoleStore";
import type { ShipmentStatus } from "@/types/cold-chain";

const STATUS_FILTERS: Array<"ALL" | ShipmentStatus> = [
  "ALL",
  "BOOKED",
  "AT_RISK",
  "RESCUE_APPROVED",
  "RESCUED",
  "STRANDED",
];

function getChipStyle(status: "ALL" | ShipmentStatus, active: boolean): string {
  if (active) return "border-primary bg-primary text-primary-foreground";
  switch (status) {
    case "BOOKED":
      return "border-success/40 bg-surface text-success hover:bg-background";
    case "AT_RISK":
      return "border-danger/40 bg-surface text-danger hover:bg-background";
    case "RESCUE_APPROVED":
      return "border-primary/40 bg-surface text-primary hover:bg-background";
    case "RESCUED":
      return "border-chilled/40 bg-surface text-chilled hover:bg-background";
    case "STRANDED":
      return "border-warning/40 bg-surface text-warning hover:bg-background";
    default:
      return "border-line bg-surface text-ink hover:bg-background";
  }
}

/**
 * Renders the Shipments workspace (`/shipments`).
 */
export function ShipmentsPage() {
  const refreshSnapshot = useConsoleStore((s) => s.refreshSnapshot);
  const shipments = useConsoleStore((s) => s.shipments);
  const startupTime = useConsoleStore((s) => s.startupTime);
  const [filter, setFilter] = useState<"ALL" | ShipmentStatus>("ALL");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (import.meta.env.MODE === "test") return;
    void refreshSnapshot();
    const timer = window.setInterval(() => {
      void refreshSnapshot();
    }, 1_500);
    return () => window.clearInterval(timer);
  }, [refreshSnapshot]);

  const filteredShipments = useMemo(() => {
    const q = query.trim().toLowerCase();
    return shipments.filter((s) => {
      const matchesStatus = filter === "ALL" || s.status === filter;
      const matchesQuery =
        !q ||
        s.id.toLowerCase().includes(q) ||
        s.partnerId.toLowerCase().includes(q) ||
        s.allocations.some((a) => a.truckId.toLowerCase().includes(q));
      return matchesStatus && matchesQuery;
    });
  }, [shipments, filter, query]);

  const activeShipment =
    filteredShipments.find((s) => s.id === selectedId) ?? filteredShipments[0] ?? null;

  return (
    <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-5 sm:px-6">
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        {/* Left 8 cols: Filters + Table */}
        <section
          aria-labelledby="shipments-heading"
          className="flex flex-col overflow-hidden rounded-md border border-line bg-surface shadow-sm lg:col-span-8"
        >
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3.5">
            <div className="flex items-center gap-3">
              <h1
                id="shipments-heading"
                className="font-heading text-[20px] leading-[28px] font-semibold text-ink"
              >
                Shipments
              </h1>
              <span className="text-[13px] text-muted-ink tabular-nums">
                {shipments.length} active · Demo clock {formatClockTime(startupTime)}
              </span>
            </div>
            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-ink"
                aria-hidden="true"
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search ID, partner, truck..."
                aria-label="Search shipments"
                className="w-full rounded-sm border border-line bg-background/50 py-1.5 pr-3 pl-9 text-[13px] text-ink placeholder:text-muted-ink focus:border-primary focus:bg-surface focus:ring-1 focus:ring-primary focus:outline-none"
              />
            </div>
          </header>

          <div
            className="flex flex-wrap items-center gap-2 border-b border-line bg-background/50 px-4 py-2.5"
            role="group"
            aria-label="Filter by shipment status"
          >
            {STATUS_FILTERS.map((status) => (
              <button
                key={status}
                type="button"
                onClick={() => setFilter(status)}
                className={cn(
                  "rounded-sm border px-2.5 py-1 text-[12px] font-semibold transition-colors duration-150",
                  getChipStyle(status, filter === status),
                )}
              >
                {status === "ALL" ? `All (${shipments.length})` : status}
              </button>
            ))}
          </div>

          <div className="overflow-x-auto">
            {filteredShipments.length === 0 ? (
              <p className="py-10 text-center text-[13px] text-muted-ink">
                No shipments match the selected filter.
              </p>
            ) : (
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-line bg-background">
                    <th className="px-4 py-2.5 text-[12px] font-semibold text-ink">Shipment ID</th>
                    <th className="px-4 py-2.5 text-[12px] font-semibold text-ink">Partner</th>
                    <th className="px-4 py-2.5 text-[12px] font-semibold text-ink">Zone</th>
                    <th className="px-4 py-2.5 text-[12px] font-semibold text-ink">Pallets</th>
                    <th className="px-4 py-2.5 text-[12px] font-semibold text-ink">Allocation</th>
                    <th className="px-4 py-2.5 text-[12px] font-semibold text-ink">
                      Spoilage deadline
                    </th>
                    <th className="px-4 py-2.5 text-[12px] font-semibold text-ink">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line bg-surface">
                  {filteredShipments.map((shipment) => {
                    const isSelected = activeShipment?.id === shipment.id;
                    const isRisk = shipment.status === "AT_RISK" || shipment.status === "STRANDED";
                    return (
                      <tr
                        key={shipment.id}
                        data-testid={`shipment-row-${shipment.id}`}
                        onClick={() => setSelectedId(shipment.id)}
                        className={cn(
                          "cursor-pointer transition-colors duration-150 hover:bg-background",
                          isSelected && "bg-primary/5",
                        )}
                      >
                        <td className="px-4 py-3 text-[14px] font-semibold text-primary tabular-nums">
                          {shipment.id}
                        </td>
                        <td className="px-4 py-3 text-[13px] text-ink">{shipment.partnerId}</td>
                        <td className="px-4 py-3">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 text-[12px] font-semibold",
                              shipment.zone === "CHILLED" ? "text-chilled" : "text-frozen",
                            )}
                          >
                            {shipment.zone === "CHILLED" ? (
                              <Thermometer className="size-3.5" aria-hidden="true" />
                            ) : (
                              <Snowflake className="size-3.5" aria-hidden="true" />
                            )}
                            <span>{shipment.zone.toLowerCase()}</span>
                          </span>
                        </td>
                        <td className="px-4 py-3 text-[14px] font-semibold text-ink tabular-nums">
                          {shipment.pallets}
                        </td>
                        <td className="px-4 py-3 text-[13px] font-semibold text-ink tabular-nums">
                          {shipment.allocations
                            .map((a) => `${a.pallets} on ${a.truckId}`)
                            .join(", ")}
                        </td>
                        <td
                          className={cn(
                            "px-4 py-3 text-[14px] font-semibold tabular-nums",
                            isRisk ? "text-danger" : "text-ink",
                          )}
                        >
                          {formatClockTime(shipment.spoilageDeadline)}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            role="status"
                            className={cn(
                              "inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[12px] font-semibold",
                              getChipStyle(shipment.status, false),
                            )}
                          >
                            {isRisk ? (
                              <AlertCircle className="size-3.5" aria-hidden="true" />
                            ) : (
                              <CheckCircle2 className="size-3.5" aria-hidden="true" />
                            )}
                            <span>{shipment.status}</span>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>

        {/* Right 4 cols: Shipment Status Timeline */}
        <aside
          aria-labelledby="timeline-heading"
          className="flex flex-col gap-4 rounded-md border border-line bg-surface p-4 shadow-sm lg:col-span-4"
        >
          {activeShipment ? (
            <>
              <header className="flex items-center justify-between border-b border-line pb-3">
                <div>
                  <h2
                    id="timeline-heading"
                    className="font-heading text-[20px] leading-[28px] font-semibold text-ink tabular-nums"
                  >
                    {activeShipment.id}
                  </h2>
                  <p className="text-[13px] text-muted-ink tabular-nums">
                    {activeShipment.partnerId} · {activeShipment.pallets}{" "}
                    {activeShipment.zone.toLowerCase()} pallets
                  </p>
                </div>
                <span
                  role="status"
                  className={cn(
                    "inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 text-[12px] font-semibold",
                    getChipStyle(activeShipment.status, false),
                  )}
                >
                  {activeShipment.status}
                </span>
              </header>

              <div className="flex items-center justify-between rounded-sm border border-line bg-background/50 px-3 py-2 text-[13px]">
                <span className="text-muted-ink">Spoilage deadline</span>
                <span className="text-[14px] font-semibold text-ink tabular-nums">
                  {formatClockTime(activeShipment.spoilageDeadline)}
                </span>
              </div>

              <div className="flex flex-col gap-1">
                <h3 className="mb-2 text-[12px] font-semibold text-muted-ink">Status timeline</h3>
                <ol className="ml-2.5 flex flex-col gap-4 border-l-2 border-line pl-4">
                  <li className="relative flex items-center justify-between">
                    <span className="absolute -left-[21px] h-2.5 w-2.5 rounded-full bg-success ring-4 ring-surface" />
                    <span className="font-title text-[16px] font-semibold text-ink">Booked</span>
                    <span className="text-[13px] font-semibold text-ink tabular-nums">
                      {formatClockTime(activeShipment.createdAt)}
                    </span>
                  </li>
                  <li className="relative flex items-center justify-between">
                    <span
                      className={cn(
                        "absolute -left-[21px] h-2.5 w-2.5 rounded-full ring-4 ring-surface",
                        activeShipment.status !== "BOOKED" ? "bg-danger" : "bg-line",
                      )}
                    />
                    <span
                      className={cn(
                        activeShipment.status !== "BOOKED"
                          ? "font-title text-[16px] font-semibold text-danger"
                          : "text-[14px] text-muted-ink",
                      )}
                    >
                      At risk
                    </span>
                    <span className="text-[13px] text-muted-ink tabular-nums">
                      {activeShipment.status !== "BOOKED" ? "Triggered" : "—"}
                    </span>
                  </li>
                  <li className="relative flex items-center justify-between">
                    <span
                      className={cn(
                        "absolute -left-[21px] h-2.5 w-2.5 rounded-full ring-4 ring-surface",
                        activeShipment.status === "RESCUE_APPROVED" ||
                          activeShipment.status === "RESCUED"
                          ? "bg-primary"
                          : "bg-line",
                      )}
                    />
                    <span className="text-[14px] text-muted-ink">Rescue approved</span>
                    <span className="text-[13px] text-muted-ink">
                      {activeShipment.status === "RESCUE_APPROVED" ||
                      activeShipment.status === "RESCUED"
                        ? "Done"
                        : "—"}
                    </span>
                  </li>
                  <li className="relative flex items-center justify-between">
                    <span
                      className={cn(
                        "absolute -left-[21px] h-2.5 w-2.5 rounded-full ring-4 ring-surface",
                        activeShipment.status === "RESCUED" ? "bg-success" : "bg-line",
                      )}
                    />
                    <span className="text-[14px] text-muted-ink">Rescued</span>
                    <span className="text-[13px] text-muted-ink">
                      {activeShipment.status === "RESCUED" ? "Completed" : "—"}
                    </span>
                  </li>
                </ol>
              </div>
            </>
          ) : (
            <p className="py-6 text-center text-[13px] text-muted-ink">
              Select a shipment to inspect its lifecycle timeline.
            </p>
          )}
        </aside>
      </div>
    </main>
  );
}
