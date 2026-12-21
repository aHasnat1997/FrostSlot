import type { PoolClient } from "pg";

/**
 * Records dispatcher conflict, stale-plan, or blocked-override audit rows in a
 * separate committed transaction so rollbacks never lose the audit trail.
 */
export async function writeConflictAudit(
  client: PoolClient,
  params: {
    incidentId: string;
    actor: string;
    action: "RESCUE_CONFLICT" | "RESCUE_STALE" | "OVERRIDE_BLOCKED";
    requestId?: string;
    details: Record<string, unknown>;
    stalePlanId?: string;
    replanPayload?: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  try {
    await client.query("BEGIN");

    if (params.stalePlanId) {
      await client.query(
        `UPDATE rescue_plan SET status = 'STALE' WHERE id = $1::bigint`,
        [params.stalePlanId],
      );
    }

    const seqRes = await client.query<{ audit_seq: number }>(
      `UPDATE incident
       SET audit_seq = audit_seq + 1
       WHERE id = $1::bigint
       RETURNING audit_seq`,
      [params.incidentId],
    );
    const seq = seqRes.rows[0]?.audit_seq ?? 1;

    await client.query(
      `INSERT INTO audit_event (
         occurred_at, incident_id, seq, actor, action, outcome, request_id, details
       )
       VALUES ($1, $2::bigint, $3, $4, $5, 'REJECTED', $6, $7::jsonb)`,
      [
        params.now,
        params.incidentId,
        seq,
        params.actor,
        params.action,
        params.requestId ?? null,
        JSON.stringify(params.details),
      ],
    );

    if (params.replanPayload) {
      await client.query(
        `INSERT INTO outbox (topic, payload, created_at)
         VALUES ('rescue-planning', $1::jsonb, $2)`,
        [JSON.stringify(params.replanPayload), params.now],
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
