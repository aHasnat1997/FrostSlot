import type { PrismaClient } from "@FrostSlot/db";

/**
 * Records dispatcher conflict, stale-plan, or blocked-override audit rows in a
 * separate committed transaction so rollbacks never lose the audit trail.
 */
export async function writeConflictAudit(
  prisma: PrismaClient,
  params: {
    incidentId: bigint;
    actor: string;
    action: "RESCUE_CONFLICT" | "RESCUE_STALE" | "OVERRIDE_BLOCKED";
    requestId?: string;
    details: Record<string, unknown>;
    stalePlanId?: bigint;
    replanPayload?: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    if (params.stalePlanId !== undefined) {
      await tx.rescue_plan.update({
        where: { id: params.stalePlanId },
        data: { status: "STALE" },
      });
    }

    const updatedInc = await tx.incident.update({
      where: { id: params.incidentId },
      data: { audit_seq: { increment: 1 } },
      select: { audit_seq: true },
    });

    await tx.audit_event.create({
      data: {
        occurred_at: params.now,
        incident_id: params.incidentId,
        seq: updatedInc.audit_seq,
        actor: params.actor,
        action: params.action,
        outcome: "REJECTED",
        request_id: params.requestId ?? null,
        details: params.details as object,
      },
    });

    if (params.replanPayload) {
      await tx.outbox.create({
        data: {
          topic: "rescue-planning",
          payload: params.replanPayload as object,
          created_at: params.now,
          status: "PENDING",
        },
      });
    }
  });
}
