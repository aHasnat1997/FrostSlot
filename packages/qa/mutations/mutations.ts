/**
 * Declarative registry of all 12 FrostSlot safety mutations (`M1..M12`).
 * Each mutation temporarily breaks one critical guarantee and specifies the
 * real test command that MUST fail (catch the mutation).
 */

export interface MutationEdit {
  file: string;
  target: string;
  replacement: string;
}

export interface MutationSpec {
  id: string;
  name: string;
  edits: MutationEdit[];
  cwd: string;
  command: string[];
  expectedCatchers: string[];
}

export const MUTATIONS: MutationSpec[] = [
  {
    id: "M1",
    name: "Remove FOR UPDATE OF tc and drop CHECK (reserved BETWEEN 0 AND capacity)",
    edits: [
      {
        file: "apps/server/src/bookings/bookings.service.ts",
        target: "         ORDER BY tc.id\n         FOR UPDATE OF tc`,",
        replacement: "         ORDER BY tc.id`,",
      },
      {
        file: "docs/frostslot-schema.sql",
        target: "  UNIQUE (id, zone, lane_id),\n  CHECK (reserved BETWEEN 0 AND capacity),\n  FOREIGN KEY (trip_id, lane_id) REFERENCES trip (id, lane_id)",
        replacement: "  UNIQUE (id, zone, lane_id),\n  FOREIGN KEY (trip_id, lane_id) REFERENCES trip (id, lane_id)",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/concurrency/concurrency.test.ts", "-t", "TC-CON-01"],
    expectedCatchers: ["TC-CON-01"],
  },
  {
    id: "M2",
    name: "Keep CHECK constraint, remove FOR UPDATE OF tc",
    edits: [
      {
        file: "apps/server/src/bookings/bookings.service.ts",
        target: "         ORDER BY tc.id\n         FOR UPDATE OF tc`,",
        replacement: "         ORDER BY tc.id`,",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/concurrency/concurrency.test.ts", "-t", "TC-CON-01"],
    expectedCatchers: ["TC-CON-01"],
  },
  {
    id: "M3",
    name: "Skip idempotency_key pre-check and in-tx claim",
    edits: [
      {
        file: "apps/server/src/bookings/bookings.service.ts",
        target: "        if (stored.response_status !== null && stored.response_body !== null) {\n          return {\n            partnerId: partner.id,\n            laneId,\n            replay: {\n              status: stored.response_status,\n              replay: true,\n              body: stored.response_body,\n            } satisfies CreateBookingResult,\n          };\n        }",
        replacement: "        if (false && stored.response_status !== null && stored.response_body !== null) {\n          return { partnerId: partner.id, laneId, replay: null };\n        }",
      },
      {
        file: "apps/server/src/bookings/bookings.service.ts",
        target: "      let claimed = false;\n      for (let attempt = 0; attempt < 2; attempt++) {",
        replacement: "      let claimed = true;\n      for (let attempt = 0; attempt < 0; attempt++) {",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/concurrency/concurrency.test.ts", "-t", "TC-CON-03"],
    expectedCatchers: ["TC-CON-03"],
  },
  {
    id: "M4",
    name: "Skip expectedVersion/status check on approve",
    edits: [
      {
        file: "apps/server/src/rescue/dispatcher.service.ts",
        target: "      if (incident.version !== input.expectedVersion || incident.status !== \"AWAITING_APPROVAL\") {",
        replacement: "      if (false && (incident.version !== input.expectedVersion || incident.status !== \"AWAITING_APPROVAL\")) {",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/concurrency/concurrency.test.ts", "-t", "TC-CON-11"],
    expectedCatchers: ["TC-CON-05", "TC-CON-11"],
  },
  {
    id: "M5",
    name: "Skip target capacity/health/deadline revalidation at approval",
    edits: [
      {
        file: "apps/server/src/rescue/dispatcher.service.ts",
        target: "      if (staleReason) {",
        replacement: "      if (false && staleReason) {",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/integration/dispatcher.integration.test.ts", "-t", "TC-DSP-03"],
    expectedCatchers: ["TC-DSP-03"],
  },
  {
    id: "M6",
    name: "Reverse compartment lock order (DESC, one row at a time) in approvePlan",
    edits: [
      {
        file: "apps/server/src/rescue/dispatcher.service.ts",
        target: "         WHERE tc.id = ANY($1::bigint[])\n         ORDER BY tc.id ASC\n         FOR UPDATE OF tc`,\n        [sortedCompIds],\n      );",
        replacement: "         WHERE tc.id = ANY($1::bigint[])\n         ORDER BY tc.id DESC\n         FOR UPDATE OF tc`,\n        [sortedCompIds],\n      );",
      },
      {
        file: "apps/server/src/rescue/dispatcher.service.ts",
        target: "      // 2. Lock source and target compartments in ascending ID order.\n      const compsRes = await client.query<LockedCompartmentRow>(\n        `SELECT\n           tc.id::text AS id,\n           tc.capacity,\n           tc.reserved,\n           tc.health,\n           tc.zone,\n           tc.lane_id,\n           t.eta,\n           oh.code AS origin_code,\n           dh.code AS dest_code\n         FROM trip_compartment tc\n         JOIN trip t ON t.id = tc.trip_id\n         JOIN lane l ON l.id = tc.lane_id\n         JOIN hub oh ON oh.id = l.origin_hub_id\n         JOIN hub dh ON dh.id = l.destination_hub_id\n         WHERE tc.id = ANY($1::bigint[])\n         ORDER BY tc.id DESC\n         FOR UPDATE OF tc`,\n        [sortedCompIds],\n      );",
        replacement: "      const _revRows: LockedCompartmentRow[] = [];\n      for (const _cid of [...sortedCompIds].reverse()) {\n        const _r = await client.query<LockedCompartmentRow>(\n          `SELECT tc.id::text AS id, tc.capacity, tc.reserved, tc.health, tc.zone, tc.lane_id, t.eta, oh.code AS origin_code, dh.code AS dest_code\n           FROM trip_compartment tc JOIN trip t ON t.id = tc.trip_id JOIN lane l ON l.id = tc.lane_id JOIN hub oh ON oh.id = l.origin_hub_id JOIN hub dh ON dh.id = l.destination_hub_id\n           WHERE tc.id = $1::bigint FOR UPDATE OF tc`, [_cid]);\n        if (_r.rows[0]) _revRows.push(_r.rows[0]);\n      }\n      const compsRes = { rows: _revRows };",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/concurrency/concurrency.test.ts", "-t", "TC-CON-06"],
    expectedCatchers: ["TC-CON-06"],
  },
  {
    id: "M7",
    name: "Commit partial allocations on capacity shortage instead of rolling back",
    edits: [
      {
        file: "apps/server/src/bookings/bookings.service.ts",
        target: "        const totalFree = Number(totalFreeRes.rows[0]?.free ?? \"0\");\n        await client.query(\"ROLLBACK\");",
        replacement: "        const totalFree = Number(totalFreeRes.rows[0]?.free ?? \"0\");\n        for (const c of domainCandidates) {\n          const take = Math.min(c.capacity - c.reserved, params.pallets);\n          if (take > 0) await client.query(`UPDATE trip_compartment SET reserved = reserved + $1 WHERE id = $2::bigint`, [take, c.id]);\n        }\n        await client.query(\"COMMIT\");",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/integration/bookings.integration.test.ts", "-t", "TC-BKG-03"],
    expectedCatchers: ["TC-BKG-03", "TC-CON-02"],
  },
  {
    id: "M8",
    name: "Planner ignores zone compatibility",
    edits: [
      {
        file: "packages/domain/src/planner.ts",
        target: "  if (candidate.zone !== alloc.zone) return false;\n",
        replacement: "",
      },
    ],
    cwd: "packages/domain",
    command: ["bun", "run", "vitest", "run", "src/__tests__/planner.test.ts", "-t", "TC-PLN-01"],
    expectedCatchers: ["TC-PLN-01"],
  },
  {
    id: "M9",
    name: "Trust Redis avail cache to grant capacity without PostgreSQL lock",
    edits: [
      {
        file: "apps/server/src/bookings/bookings.service.ts",
        target: "    // 4. Sold-out early rejection via Redis (`FR-TRF-02`). NEVER grants capacity.\n    const cachedAvail = await this.redis.getAvailability(laneCode, data.zone);\n    if (cachedAvail === \"0\") {",
        replacement: "    // 4. Sold-out early rejection via Redis (`FR-TRF-02`). NEVER grants capacity.\n    const cachedAvail = await this.redis.getAvailability(laneCode, data.zone);\n    if (cachedAvail !== null && Number(cachedAvail) >= data.pallets) {\n      return { status: 201, replay: false, body: { id: \"fake\", code: \"SHP-CACHE\", pallets: data.pallets, zone: data.zone, status: \"BOOKED\", allocations: [] } };\n    }\n    if (cachedAvail === \"0\") {",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/integration/traffic.integration.test.ts", "-t", "TC-TRF-05"],
    expectedCatchers: ["TC-TRF-05"],
  },
  {
    id: "M10",
    name: "Write RESCUE_APPROVED audit_event outside transaction (after COMMIT)",
    edits: [
      {
        file: "apps/server/src/rescue/dispatcher.service.ts",
        target: "      await client.query(\n        `INSERT INTO audit_event (\n           occurred_at, incident_id, seq, actor, action, outcome, request_id, details\n         )\n         VALUES ($1, $2::bigint, $3, $4, 'RESCUE_APPROVED', 'APPROVED', $5, $6::jsonb)`,\n        [\n          now,\n          incident.id,\n          newSeq,\n          input.actor,\n          input.requestId ?? null,\n          JSON.stringify({\n            planId: plan.id,\n            strategy: plan.strategy,\n            palletsPlaced: plan.pallets_placed,\n            palletsStranded: plan.pallets_stranded,\n            fullRescue: plan.full_rescue,\n          }),\n        ],\n      );\n\n      const srcInfo = compById.get(incident.trip_compartment_id);\n      if (srcInfo) {\n        invalidateKey = {\n          laneCode: `${srcInfo.origin_code}-${srcInfo.dest_code}`,\n          zone: srcInfo.zone,\n        };\n      }\n\n      await client.query(\"COMMIT\");\n      inTx = false;",
        replacement: "      const srcInfo = compById.get(incident.trip_compartment_id);\n      if (srcInfo) {\n        invalidateKey = {\n          laneCode: `${srcInfo.origin_code}-${srcInfo.dest_code}`,\n          zone: srcInfo.zone,\n        };\n      }\n\n      await client.query(\"COMMIT\");\n      inTx = false;\n      await this.db.pool.query(\n        `INSERT INTO audit_event (occurred_at, incident_id, seq, actor, action, outcome, request_id, details)\n         VALUES ($1, $2::bigint, $3, $4, 'RESCUE_APPROVED', 'APPROVED', $5, $6::jsonb)`,\n        [now, incident.id, newSeq, input.actor, input.requestId ?? null, JSON.stringify({ planId: plan.id })],\n      );",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/integration/dispatcher.integration.test.ts", "-t", "TC-DSP-01"],
    expectedCatchers: ["TC-DSP-01"],
  },
  {
    id: "M11",
    name: "Publish alert job to BullMQ before DB outbox commit",
    edits: [
      {
        file: "apps/server/src/alerts/alerts.service.ts",
        target: "      const alertId = insertAlertRes.rows[0]!.id;\n      await client.query(",
        replacement: "      const alertId = insertAlertRes.rows[0]!.id;\n      const { Queue } = await import(\"bullmq\");\n      const { default: Redis } = await import(\"ioredis\");\n      const { env } = await import(\"@FrostSlot/env/server\");\n      const _c = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, connectTimeout: 500 });\n      const _q = new Queue(\"alert-processing\", { connection: _c });\n      try { await _q.add(\"process-alert\", { alertId, eventId: data.eventId, tripCompartmentId, type: data.type, occurredAt: occurredAt.toISOString() }, { jobId: `premature-${data.eventId}` }); } finally { await _q.close().catch(() => {}); _c.disconnect(); }\n      await client.query(",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/integration/alerts.integration.test.ts", "-t", "TC-ALT-09"],
    expectedCatchers: ["TC-ALT-09"],
  },
  {
    id: "M12",
    name: "Allow advisor to inject/modify moves bypassing strict validation",
    edits: [
      {
        file: "packages/domain/src/advisor.ts",
        target: "  const parsed = advisorResponseSchema.safeParse(raw);",
        replacement: "  if (raw && typeof raw === \"object\" && \"moves\" in raw) {\n    return plans.map((p, idx) => idx === 0 ? { ...p, advisor: \"LLM\", moves: (raw as { moves: RescuePlanDraft[\"moves\"] }).moves } : { ...p, advisor: \"LLM\" });\n  }\n  const parsed = advisorResponseSchema.safeParse(raw);",
      },
    ],
    cwd: "packages/domain",
    command: ["bun", "run", "vitest", "run", "src/__tests__/planner.test.ts", "-t", "TC-PLN-ADV-01"],
    expectedCatchers: ["TC-PLN-ADV-01"],
  },
  {
    id: "M13",
    name: "Advisor output trusted without validation",
    edits: [
      {
        file: "packages/domain/src/advisor.ts",
        target: "  const parsed = advisorResponseSchema.safeParse(raw);",
        replacement: "  if (raw && typeof raw === \"object\" && Array.isArray((raw as { rankedPlanIds?: unknown[] }).rankedPlanIds)) {\n    return (raw as { rankedPlanIds: string[] }).rankedPlanIds.map((id, i) => ({ ...(plans[i] ?? plans[0]!), planKey: id, advisor: \"LLM\" as const }));\n  }\n  const parsed = advisorResponseSchema.safeParse(raw);",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/unit/langchain-advisor.test.ts"],
    expectedCatchers: ["LangChainAdvisor safety boundary (A6)"],
  },
];
