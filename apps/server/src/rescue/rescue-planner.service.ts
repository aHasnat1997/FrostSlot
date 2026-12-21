import {
  applyAdvisorSafely,
  type AtRiskAllocation,
  generateRescuePlans,
  LocalDeterministicAdvisor,
  type PlanAdvisor,
  type RescueCandidate,
} from "@FrostSlot/domain";
import type { Pool } from "pg";

export interface RescuePlanningJobPayload {
  incidentId: string;
  tripCompartmentId: string;
  kind: "COOLING_FAILURE" | "DELAY";
  spoilageDeadline: string;
}

export interface ProcessRescuePlanningOptions {
  pool: Pool;
  clock: () => Date;
  advisor?: PlanAdvisor;
  advisorTimeoutMs?: number;
}

function computeTransferMinutes(
  tripStatus: "SCHEDULED" | "EN_ROUTE" | "COMPLETED" | "CANCELLED",
  eta: Date,
  now: Date,
): number {
  const etaOffsetMin = Math.max(0, Math.round((eta.getTime() - now.getTime()) / 60_000));
  if (tripStatus === "EN_ROUTE") {
    return 10 + Math.min(8, Math.floor(etaOffsetMin / 40));
  }
  return 20 + Math.min(8, Math.floor(etaOffsetMin / 40));
}

/**
 * Generates and persists ranked rescue plans (or marks `NO_CAPACITY` + `STRANDED`)
 * for an open/awaiting incident inside one PostgreSQL transaction.
 */
export async function processRescuePlanningJob(
  payload: RescuePlanningJobPayload,
  options: ProcessRescuePlanningOptions,
): Promise<{ status: "AWAITING_APPROVAL" | "NO_CAPACITY" | "SKIPPED"; planCount: number }> {
  const client = await options.pool.connect();
  let inTx = false;

  try {
    await client.query("BEGIN");
    inTx = true;

    const incRes = await client.query<{
      id: string;
      trip_compartment_id: string;
      status: string;
      spoilage_deadline: Date;
    }>(
      `SELECT id::text AS id, trip_compartment_id::text AS trip_compartment_id, status, spoilage_deadline
       FROM incident
       WHERE id = $1::bigint
       FOR UPDATE`,
      [payload.incidentId],
    );

    if (incRes.rows.length === 0) {
      throw new Error(`Incident ${payload.incidentId} not found`);
    }
    const incident = incRes.rows[0]!;
    if (incident.status === "APPROVED" || incident.status === "COMPLETED") {
      await client.query("COMMIT");
      inTx = false;
      return { status: "SKIPPED", planCount: 0 };
    }

    const srcCompRes = await client.query<{
      id: string;
      lane_id: number;
      zone: "CHILLED" | "FROZEN";
    }>(
      `SELECT id::text AS id, lane_id, zone
       FROM trip_compartment
       WHERE id = $1::bigint`,
      [incident.trip_compartment_id],
    );
    if (srcCompRes.rows.length === 0) {
      throw new Error(`Source compartment ${incident.trip_compartment_id} not found`);
    }
    const srcComp = srcCompRes.rows[0]!;

    const allocsRes = await client.query<{
      allocation_id: string;
      shipment_id: string;
      lane_id: number;
      zone: "CHILLED" | "FROZEN";
      pallets: number;
      deliver_by: Date;
    }>(
      `SELECT
         a.id::text AS allocation_id,
         a.shipment_id::text AS shipment_id,
         a.lane_id,
         a.zone,
         a.pallets,
         s.deliver_by
       FROM allocation a
       JOIN shipment s ON s.id = a.shipment_id
       WHERE a.trip_compartment_id = $1::bigint
         AND a.status = 'ACTIVE'
       ORDER BY s.deliver_by ASC, a.id ASC`,
      [srcComp.id],
    );

    const now = options.clock();
    const spoilageDeadline = new Date(incident.spoilage_deadline);

    if (allocsRes.rows.length === 0) {
      // No active cargo to move; still close out as NO_CAPACITY with 0 plans.
      await client.query(
        `UPDATE rescue_plan SET status = 'SUPERSEDED'
         WHERE incident_id = $1::bigint AND status = 'PROPOSED'`,
        [incident.id],
      );
      await client.query(
        `UPDATE incident SET status = 'NO_CAPACITY', version = version + 1
         WHERE id = $1::bigint`,
        [incident.id],
      );
      await client.query("COMMIT");
      inTx = false;
      return { status: "NO_CAPACITY", planCount: 0 };
    }

    const candidatesRes = await client.query<{
      id: string;
      truck_code: string;
      lane_id: number;
      zone: "CHILLED" | "FROZEN";
      capacity: number;
      reserved: number;
      health: "HEALTHY" | "FAILED";
      trip_status: "SCHEDULED" | "EN_ROUTE" | "COMPLETED" | "CANCELLED";
      eta: Date;
    }>(
      `SELECT
         tc.id::text AS id,
         tr.code AS truck_code,
         tc.lane_id,
         tc.zone,
         tc.capacity,
         tc.reserved,
         tc.health,
         t.status AS trip_status,
         t.eta
       FROM trip_compartment tc
       JOIN trip t ON t.id = tc.trip_id
       JOIN truck tr ON tr.id = t.truck_id
       WHERE tc.lane_id = $1
         AND tc.zone = $2
         AND tc.id <> $3::bigint
         AND tc.health = 'HEALTHY'
         AND t.status IN ('SCHEDULED', 'EN_ROUTE')
         AND tc.reserved < tc.capacity
       ORDER BY tc.id ASC`,
      [srcComp.lane_id, srcComp.zone, srcComp.id],
    );

    const domainAllocs: AtRiskAllocation[] = allocsRes.rows.map((a) => ({
      allocationId: a.allocation_id,
      shipmentId: a.shipment_id,
      laneId: String(a.lane_id),
      zone: a.zone,
      pallets: Number(a.pallets),
      deliverBy: new Date(a.deliver_by),
    }));

    const domainCandidates: RescueCandidate[] = candidatesRes.rows.map((c) => {
      const eta = new Date(c.eta);
      return {
        id: c.id,
        truckCode: c.truck_code,
        laneId: String(c.lane_id),
        zone: c.zone,
        capacity: Number(c.capacity),
        reserved: Number(c.reserved),
        health: c.health,
        tripStatus: c.trip_status,
        eta,
        transferMinutes: computeTransferMinutes(c.trip_status, eta, now),
      };
    });

    const planOutput = generateRescuePlans({
      sourceCompartmentId: srcComp.id,
      now,
      spoilageDeadline,
      allocations: domainAllocs,
      candidates: domainCandidates,
    });

    // Supersede only previously PROPOSED plans (preserve STALE / APPROVED history).
    await client.query(
      `UPDATE rescue_plan SET status = 'SUPERSEDED'
       WHERE incident_id = $1::bigint AND status = 'PROPOSED'`,
      [incident.id],
    );

    if (planOutput.status === "NO_CAPACITY") {
      const seqRes = await client.query<{ audit_seq: number }>(
        `UPDATE incident
         SET status = 'NO_CAPACITY', version = version + 1, audit_seq = audit_seq + 1
         WHERE id = $1::bigint
         RETURNING audit_seq`,
        [incident.id],
      );
      await client.query(
        `INSERT INTO audit_event (
           occurred_at, incident_id, seq, actor, action, outcome, details
         )
         VALUES ($1, $2::bigint, $3, 'rescue-planner', 'NO_CAPACITY', 'NO_CAPACITY', $4::jsonb)`,
        [
          now,
          incident.id,
          seqRes.rows[0]!.audit_seq,
          JSON.stringify({ planCount: 0 }),
        ],
      );

      await client.query(
        `UPDATE shipment s
         SET status = 'STRANDED', version = s.version + 1
         FROM allocation a
         WHERE a.shipment_id = s.id
           AND a.trip_compartment_id = $1::bigint
           AND a.status = 'ACTIVE'
           AND s.status IN ('BOOKED', 'AT_RISK')`,
        [srcComp.id],
      );

      await client.query("COMMIT");
      inTx = false;
      return { status: "NO_CAPACITY", planCount: 0 };
    }

    const rankedPlans = await applyAdvisorSafely({
      plans: planOutput.plans,
      advisor: options.advisor ?? LocalDeterministicAdvisor,
      timeoutMs: options.advisorTimeoutMs ?? 1_500,
      spoilageDeadline,
    });

    const genRes = await client.query<{ next_gen: number }>(
      `SELECT COALESCE(MAX(generation), 0) + 1 AS next_gen
       FROM rescue_plan
       WHERE incident_id = $1::bigint`,
      [incident.id],
    );
    const generation = Number(genRes.rows[0]!.next_gen);

    for (let i = 0; i < rankedPlans.length; i++) {
      const plan = rankedPlans[i]!;
      const rank = i + 1;

      const insertPlanRes = await client.query<{ id: string }>(
        `INSERT INTO rescue_plan (
           incident_id, generation, rank, strategy, advisor,
           pallets_total, pallets_placed, done_by, spare_slots,
           score, explanation, status, created_at, advisor_model
         )
         VALUES ($1::bigint, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'PROPOSED', $12, $13)
         RETURNING id::text AS id`,
        [
          incident.id,
          generation,
          rank,
          plan.strategy,
          plan.advisor,
          plan.palletsTotal,
          plan.palletsPlaced,
          plan.doneBy,
          plan.spareSlots,
          plan.score,
          plan.explanation,
          now,
          plan.advisorModel ?? null,
        ],
      );
      const planId = insertPlanRes.rows[0]!.id;

      for (const move of plan.moves) {
        await client.query(
          `INSERT INTO rescue_plan_move (
             plan_id, from_allocation_id, to_trip_compartment_id, pallets
           )
           VALUES ($1::bigint, $2::bigint, $3::bigint, $4)`,
          [planId, move.fromAllocationId, move.toCompartmentId, move.pallets],
        );
      }
    }

    const seqRes = await client.query<{ audit_seq: number }>(
      `UPDATE incident
       SET status = 'AWAITING_APPROVAL', version = version + 1, audit_seq = audit_seq + 1
       WHERE id = $1::bigint
       RETURNING audit_seq`,
      [incident.id],
    );
    await client.query(
      `INSERT INTO audit_event (
         occurred_at, incident_id, seq, actor, action, outcome, details
       )
       VALUES ($1, $2::bigint, $3, 'rescue-planner', 'PLANS_GENERATED', 'READY', $4::jsonb)`,
      [
        now,
        incident.id,
        seqRes.rows[0]!.audit_seq,
        JSON.stringify({
          generation,
          planCount: rankedPlans.length,
          advisor: rankedPlans[0]?.advisor ?? "RULES",
          advisorModel: rankedPlans[0]?.advisorModel ?? null,
        }),
      ],
    );

    await client.query("COMMIT");
    inTx = false;
    return { status: "AWAITING_APPROVAL", planCount: rankedPlans.length };
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback cleanup failure.
      }
    }
    throw err;
  } finally {
    client.release();
  }
}
