import type { PrismaClient } from "@FrostSlot/db";

import { isPrismaUniqueViolation } from "../common/prisma-errors";

export interface AlertJobPayload {
  alertId: string;
  eventId: string;
  tripCompartmentId: string;
  truckCode?: string;
  zone?: "CHILLED" | "FROZEN" | null;
  type: "COOLING_FAILURE" | "DELAY";
  delayMinutes?: number | null;
  holdMinutes?: number | null;
  occurredAt: string;
}

export interface ProcessAlertOptions {
  prisma: PrismaClient;
  clock: () => Date;
  onCompartmentFailed?: (laneCode: string, zone: string) => Promise<void>;
}

/**
 * Idempotently opens/reuses the compartment incident via `uq_incident_open`,
 * marks cooling-failed compartments `FAILED` and their active `BOOKED` shipments
 * `AT_RISK`, and emits exactly one `'rescue-planning'` outbox event per new
 * incident using pure Prisma (`C7`).
 */
export async function processAlertJob(
  payload: AlertJobPayload,
  options: ProcessAlertOptions,
): Promise<{ incidentId: string; created: boolean }> {
  const compId = BigInt(payload.tripCompartmentId);
  const comp = await options.prisma.trip_compartment.findUnique({
    where: { id: compId },
    include: {
      lane: {
        include: {
          origin_hub: { select: { code: true } },
          destination_hub: { select: { code: true } },
        },
      },
    },
  });
  if (!comp) {
    throw new Error(`Compartment ${payload.tripCompartmentId} not found`);
  }

  const now = options.clock();
  const occurredAt = new Date(payload.occurredAt);
  const holdMinutes = payload.holdMinutes ?? 60;
  const spoilageDeadline = new Date(occurredAt.getTime() + holdMinutes * 60_000);

  let incidentId: bigint;
  let created = false;

  try {
    const inc = await options.prisma.incident.create({
      data: {
        trip_compartment_id: comp.id,
        kind: payload.type,
        spoilage_deadline: spoilageDeadline,
        opened_at: now,
      },
      select: { id: true },
    });
    incidentId = inc.id;
    created = true;
  } catch (err) {
    if (!isPrismaUniqueViolation(err)) throw err;
    const existing = await options.prisma.incident.findFirst({
      where: { trip_compartment_id: comp.id, status: { not: "COMPLETED" } },
      select: { id: true },
    });
    if (!existing) {
      throw new Error(`Failed to resolve open incident for compartment ${comp.id.toString()}`);
    }
    incidentId = existing.id;
  }

  await options.prisma.$transaction(async (tx) => {
    if (payload.alertId) {
      await tx.alert.updateMany({
        where: { id: BigInt(payload.alertId), incident_id: null },
        data: { incident_id: incidentId },
      });
    }

    if (payload.type === "COOLING_FAILURE") {
      await tx.trip_compartment.updateMany({
        where: { id: comp.id, health: { not: "FAILED" } },
        data: { health: "FAILED", version: { increment: 1 } },
      });

      const activeAllocs = await tx.allocation.findMany({
        where: { trip_compartment_id: comp.id, status: "ACTIVE" },
        select: { shipment_id: true },
      });
      const shipmentIds = [...new Set(activeAllocs.map((a) => a.shipment_id))];
      if (shipmentIds.length > 0) {
        await tx.shipment.updateMany({
          where: { id: { in: shipmentIds }, status: "BOOKED" },
          data: { status: "AT_RISK", version: { increment: 1 } },
        });
      }
    }

    if (created) {
      const updatedInc = await tx.incident.update({
        where: { id: incidentId },
        data: { audit_seq: { increment: 1 } },
        select: { audit_seq: true },
      });

      await tx.audit_event.create({
        data: {
          occurred_at: now,
          incident_id: incidentId,
          seq: updatedInc.audit_seq,
          actor: "iot-sensor",
          action: "INCIDENT_OPENED",
          outcome: "OPENED",
          details: {
            eventId: payload.eventId,
            kind: payload.type,
            zone: comp.zone,
            spoilageDeadline: spoilageDeadline.toISOString(),
          },
        },
      });

      await tx.outbox.create({
        data: {
          topic: "rescue-planning",
          status: "PENDING",
          created_at: now,
          payload: {
            incidentId: incidentId.toString(),
            tripCompartmentId: comp.id.toString(),
            kind: payload.type,
            spoilageDeadline: spoilageDeadline.toISOString(),
          },
        },
      });
    }
  });

  if (payload.type === "COOLING_FAILURE" && options.onCompartmentFailed) {
    const laneCode = `${comp.lane.origin_hub.code}-${comp.lane.destination_hub.code}`;
    await options.onCompartmentFailed(laneCode, comp.zone).catch(() => {});
  }

  return { incidentId: incidentId.toString(), created };
}
