/**
 * Declarative registry of all 13 FrostSlot safety mutations (`M1..M13`).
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
    name: "Drop OCC version/capacity guard on trip_compartment.updateMany and drop DB CHECK",
    edits: [
      {
        file: "apps/server/src/bookings/booking-executor.ts",
        target: "                where: {\n                  id: BigInt(alloc.compartmentId),\n                  version: meta.version,\n                  health: \"HEALTHY\",\n                  reserved: { lte: meta.capacity - alloc.pallets },\n                },",
        replacement: "                where: {\n                  id: BigInt(alloc.compartmentId),\n                },",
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
    name: "Keep DB CHECK constraint, drop OCC version/capacity guard on trip_compartment.updateMany",
    edits: [
      {
        file: "apps/server/src/bookings/booking-executor.ts",
        target: "                where: {\n                  id: BigInt(alloc.compartmentId),\n                  version: meta.version,\n                  health: \"HEALTHY\",\n                  reserved: { lte: meta.capacity - alloc.pallets },\n                },",
        replacement: "                where: {\n                  id: BigInt(alloc.compartmentId),\n                },",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/concurrency/concurrency.test.ts", "-t", "TC-CON-01"],
    expectedCatchers: ["TC-CON-01"],
  },
  {
    id: "M3",
    name: "Skip idempotency_key pre-check and claim",
    edits: [
      {
        file: "apps/server/src/bookings/bookings.service.ts",
        target: "        if (stored.response_status !== null && stored.response_body !== null) {",
        replacement: "        if (false && stored.response_status !== null && stored.response_body !== null) {",
      },
      {
        file: "apps/server/src/bookings/booking-executor.ts",
        target: "  const claim = await claimIdempotencyKey(prisma, params);\n  if (!claim.claimed) return claim.outcome;",
        replacement: "  const claim = { claimed: true as const };\n  void claimIdempotencyKey;",
      },
      {
        file: "apps/server/src/bookings/booking-executor.ts",
        target: "            await tx.idempotency_key.update({\n              where: {\n                partner_id_key: { partner_id: params.partnerId, key: params.idempotencyKey },\n              },\n              data: {\n                response_status: 201,\n                response_body: responseBody as unknown as object,\n                shipment_id: shipment.id,\n              },\n            });",
        replacement: "            // M3: skip storing idempotency response",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/concurrency/concurrency.test.ts", "-t", "TC-CON-03"],
    expectedCatchers: ["TC-CON-03"],
  },
  {
    id: "M4",
    name: "Skip expectedVersion/status check on approve CAS",
    edits: [
      {
        file: "apps/server/src/rescue/dispatcher.service.ts",
        target: "            const cas = await tx.incident.updateMany({\n              where: { id: incidentId, version: input.expectedVersion, status: \"AWAITING_APPROVAL\" },\n              data: { status: \"APPROVED\", version: { increment: 1 }, audit_seq: { increment: 1 } },\n            });",
        replacement: "            const cas = await tx.incident.updateMany({\n              where: { id: incidentId },\n              data: { status: \"APPROVED\", version: { increment: 1 }, audit_seq: { increment: 1 } },\n            });",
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
        file: "apps/server/src/rescue/plan-revalidator.ts",
        target: "  if (staleReason) {\n    throw new PlanStaleRollbackError(staleReason);\n  }",
        replacement: "  if (false && staleReason) {\n    throw new PlanStaleRollbackError(staleReason);\n  }",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/integration/dispatcher.integration.test.ts", "-t", "TC-DSP-03"],
    expectedCatchers: ["TC-DSP-03"],
  },
  {
    id: "M6",
    name: "Reverse compartment update order and drop OCC version/capacity guard in approvePlan",
    edits: [
      {
        file: "apps/server/src/rescue/plan-revalidator.ts",
        target: "  for (const compId of sortedCompIds) {",
        replacement: "  for (const compId of [...sortedCompIds].reverse()) {",
      },
      {
        file: "apps/server/src/rescue/plan-revalidator.ts",
        target: "      where: {\n        id: compId,\n        version: comp.version,\n        ...(delta > 0\n          ? { health: \"HEALTHY\", reserved: { lte: comp.capacity - delta } }\n          : { reserved: { gte: -delta } }),\n      },",
        replacement: "      where: { id: compId },",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/concurrency/concurrency.test.ts", "-t", "TC-CON-06"],
    expectedCatchers: ["TC-CON-06"],
  },
  {
    id: "M7",
    name: "Commit partial allocations on capacity shortage instead of returning insufficient",
    edits: [
      {
        file: "apps/server/src/bookings/booking-executor.ts",
        target: "            if (!allocResult.ok) {\n              return {\n                kind: \"insufficient\",\n                requested: allocResult.requested,\n                available: allocResult.available,\n                soldOut: totalFreeOnLane === 0,\n              };\n            }",
        replacement: "            if (!allocResult.ok) {\n              for (const c of candidates) {\n                const take = Math.min(c.capacity - c.reserved, params.pallets);\n                if (take > 0) await tx.trip_compartment.update({ where: { id: BigInt(c.id) }, data: { reserved: { increment: take } } });\n              }\n              return {\n                kind: \"insufficient\",\n                requested: allocResult.requested,\n                available: allocResult.available,\n                soldOut: totalFreeOnLane === 0,\n              };\n            }",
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
    name: "Trust Redis avail cache to grant capacity without PostgreSQL check",
    edits: [
      {
        file: "apps/server/src/bookings/bookings.service.ts",
        target: "      // 4. Sold-out early rejection via Redis (`FR-TRF-02`). NEVER grants capacity.\n      const cachedAvail = await this.redis.getAvailability(req.laneCode, req.zone);\n      if (cachedAvail === \"0\") {",
        replacement: "      // 4. Sold-out early rejection via Redis (`FR-TRF-02`). NEVER grants capacity.\n      const cachedAvail = await this.redis.getAvailability(req.laneCode, req.zone);\n      if (cachedAvail !== null && Number(cachedAvail) >= req.pallets) {\n        return { status: 201, replay: false, body: { id: \"fake\", code: \"SHP-CACHE\", pallets: req.pallets, zone: req.zone, status: \"BOOKED\", allocations: [] } };\n      }\n      if (cachedAvail === \"0\") {",
      },
    ],
    cwd: "apps/server",
    command: ["bun", "run", "vitest", "run", "src/__tests__/integration/traffic.integration.test.ts", "-t", "TC-TRF-05"],
    expectedCatchers: ["TC-TRF-05"],
  },
  {
    id: "M10",
    name: "Omit RESCUE_APPROVED audit_event from decision transaction",
    edits: [
      {
        file: "apps/server/src/rescue/plan-revalidator.ts",
        target: "  await tx.audit_event.create({\n    data: {\n      occurred_at: now,\n      incident_id: incident.id,\n      seq: newSeq,\n      actor,\n      action: auditAction,\n      outcome: \"APPROVED\",\n      request_id: requestId ?? null,\n      details: auditDetails as object,\n    },\n  });",
        replacement: "  // M10: audit event omitted from decision transaction",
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
        target: "        await tx.outbox.create({",
        replacement: "        const { Queue } = await import(\"bullmq\");\n        const { default: Redis } = await import(\"ioredis\");\n        const { env } = await import(\"@FrostSlot/env/server\");\n        const _c = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, connectTimeout: 500 });\n        const _q = new Queue(\"alert-processing\", { connection: _c });\n        try { await _q.add(\"process-alert\", { alertId: alert.id.toString(), eventId: data.eventId, tripCompartmentId: comp.id.toString(), type: data.type, occurredAt: occurredAt.toISOString() }, { jobId: `premature-${data.eventId}` }); } finally { await _q.close().catch(() => {}); _c.disconnect(); }\n        await tx.outbox.create({",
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
