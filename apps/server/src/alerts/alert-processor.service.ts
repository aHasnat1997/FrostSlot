import type { Pool } from "pg";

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
  pool: Pool;
  clock: () => Date;
  onCompartmentFailed?: (laneCode: string, zone: string) => Promise<void>;
}

/**
 * Idempotently opens/reuses the compartment incident, marks cooling-failed
 * compartments `FAILED` and their active `BOOKED` shipments `AT_RISK`, and emits
 * exactly one `'rescue-planning'` outbox event per new incident (`DATABASE.md §6.3`).
 */
export async function processAlertJob(
  payload: AlertJobPayload,
  options: ProcessAlertOptions,
): Promise<{ incidentId: string; created: boolean }> {
  const client = await options.pool.connect();
  let inTx = false;
  let failedLaneCacheKey: { laneCode: string; zone: string } | null = null;

  try {
    await client.query("BEGIN");
    inTx = true;

    const compRes = await client.query<{
      id: string;
      zone: "CHILLED" | "FROZEN";
      origin_code: string;
      dest_code: string;
    }>(
      `SELECT
         tc.id::text AS id,
         tc.zone,
         oh.code AS origin_code,
         dh.code AS dest_code
       FROM trip_compartment tc
       JOIN lane l ON l.id = tc.lane_id
       JOIN hub oh ON oh.id = l.origin_hub_id
       JOIN hub dh ON dh.id = l.destination_hub_id
       WHERE tc.id = $1::bigint
       FOR UPDATE OF tc`,
      [payload.tripCompartmentId],
    );

    if (compRes.rows.length === 0) {
      throw new Error(`Compartment ${payload.tripCompartmentId} not found`);
    }
    const comp = compRes.rows[0]!;
    const now = options.clock();
    const occurredAt = new Date(payload.occurredAt);
    const holdMinutes = payload.holdMinutes ?? 60;
    const spoilageDeadline = new Date(occurredAt.getTime() + holdMinutes * 60_000);

    const incInsertRes = await client.query<{ id: string }>(
      `INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
       VALUES ($1::bigint, $2, $3, $4)
       ON CONFLICT (trip_compartment_id) WHERE status <> 'COMPLETED' DO NOTHING
       RETURNING id::text AS id`,
      [comp.id, payload.type, spoilageDeadline, now],
    );

    const created = incInsertRes.rows.length > 0;
    let incidentId: string;
    if (created) {
      incidentId = incInsertRes.rows[0]!.id;
    } else {
      const existingInc = await client.query<{ id: string }>(
        `SELECT id::text AS id
         FROM incident
         WHERE trip_compartment_id = $1::bigint AND status <> 'COMPLETED'
         LIMIT 1`,
        [comp.id],
      );
      if (existingInc.rows.length === 0) {
        throw new Error(`Failed to resolve open incident for compartment ${comp.id}`);
      }
      incidentId = existingInc.rows[0]!.id;
    }

    if (payload.alertId) {
      await client.query(
        `UPDATE alert
         SET incident_id = $1::bigint
         WHERE id = $2::bigint AND incident_id IS NULL`,
        [incidentId, payload.alertId],
      );
    }

    if (payload.type === "COOLING_FAILURE") {
      await client.query(
        `UPDATE trip_compartment
         SET health = 'FAILED', version = version + 1
         WHERE id = $1::bigint AND health <> 'FAILED'`,
        [comp.id],
      );

      await client.query(
        `UPDATE shipment s
         SET status = 'AT_RISK', version = s.version + 1
         FROM allocation a
         WHERE a.shipment_id = s.id
           AND a.trip_compartment_id = $1::bigint
           AND a.status = 'ACTIVE'
           AND s.status = 'BOOKED'`,
        [comp.id],
      );

      failedLaneCacheKey = {
        laneCode: `${comp.origin_code}-${comp.dest_code}`,
        zone: comp.zone,
      };
    }

    if (created) {
      const seqRes = await client.query<{ audit_seq: number }>(
        `UPDATE incident
         SET audit_seq = audit_seq + 1
         WHERE id = $1::bigint
         RETURNING audit_seq`,
        [incidentId],
      );
      await client.query(
        `INSERT INTO audit_event (
           occurred_at, incident_id, seq, actor, action, outcome, details
         )
         VALUES ($1, $2::bigint, $3, 'iot-sensor', 'INCIDENT_OPENED', 'OPENED', $4::jsonb)`,
        [
          now,
          incidentId,
          seqRes.rows[0]!.audit_seq,
          JSON.stringify({
            eventId: payload.eventId,
            kind: payload.type,
            zone: comp.zone,
            spoilageDeadline: spoilageDeadline.toISOString(),
          }),
        ],
      );

      await client.query(
        `INSERT INTO outbox (topic, payload, created_at)
         VALUES ('rescue-planning', $1::jsonb, $2)`,
        [
          JSON.stringify({
            incidentId,
            tripCompartmentId: comp.id,
            kind: payload.type,
            spoilageDeadline: spoilageDeadline.toISOString(),
          }),
          now,
        ],
      );
    }

    await client.query("COMMIT");
    inTx = false;

    if (failedLaneCacheKey && options.onCompartmentFailed) {
      await options
        .onCompartmentFailed(failedLaneCacheKey.laneCode, failedLaneCacheKey.zone)
        .catch(() => {});
    }

    return { incidentId, created };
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
