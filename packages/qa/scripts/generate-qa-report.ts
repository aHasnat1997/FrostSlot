/**
 * Generates `packages/qa/reports/QA-REPORT.md` from live report JSON files
 * (`perf.json`, `mutations.json`) and documented suite structure.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const PERF_PATH = path.join(REPO_ROOT, "packages", "qa", "reports", "perf.json");
const MUTATIONS_PATH = path.join(REPO_ROOT, "packages", "qa", "reports", "mutations.json");
const OUT_PATH = path.join(REPO_ROOT, "packages", "qa", "reports", "QA-REPORT.md");

function main() {
  const perf = existsSync(PERF_PATH)
    ? (JSON.parse(readFileSync(PERF_PATH, "utf8")) as {
        runs: number;
        p50Ms: number;
        p95Ms: number;
        maxMs: number;
        hardGateMs: number;
        nfrTargetP95Ms: number;
        passed: boolean;
      })
    : null;

  const mutations = existsSync(MUTATIONS_PATH)
    ? (JSON.parse(readFileSync(MUTATIONS_PATH, "utf8")) as {
        total: number;
        caught: number;
        survived: number;
        errors: number;
        results: Array<{ id: string; name: string; status: string; expectedCatchers: string[] }>;
      })
    : null;

  const lines: string[] = [
    "# FrostSlot QA Verification Report",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Business Problems Coverage",
    "",
    "| Problem | Guarantee | Suites | Status |",
    "|---|---|---|---|",
    "| **P1** Flash-surge overselling & split bookings | PostgreSQL `FOR UPDATE OF tc` + `CHECK`, all-or-nothing splits | `TC-ALC-01..04`, `TC-ALC-PROP-01`, `TC-BKG-01..07`, `TC-CON-01/02/07/08` (10x), `TC-TRF-01..05`, `E2E-01..03` | Covered |",
    "| **P2** Duplicate webhook & retry storms | Idempotency PK claim, `external_ref` unique, transactional outbox, BullMQ DLQ | `TC-IDM-01..07`, `TC-CON-03/04/12` (10x), `TC-ALT-01..09`, `E2E-07`, `E2E-12` | Covered |",
    "| **P3** Mid-route cooling failure triage & AI boundary | Pure deterministic planner, strict Zod advisor guard, stale-plan revalidation | `TC-PLN-01..07`, `TC-PLN-ADV-01`, `TC-PLN-PROP-01`, `TC-PLN-INT-01..03`, `TC-PLN-PERF-01`, `TC-DSP-03/06`, `E2E-04/08/09/10` | Covered |",
    "| **P4** Competing dispatcher decisions | Incident lock first, optimistic version, contiguous immutable audit | `TC-DSP-01/02/04/05/07`, `TC-AUD-01/02`, `TC-CON-05/06/11/13` (10x), `E2E-05/06/11` | Covered |",
    "",
    "## Global Database Invariants (`assertInvariants`)",
    "",
    "Executed in `afterEach` of every integration, concurrency, chaos, and E2E test:",
    "1. `0 <= reserved <= capacity` on every `trip_compartment`.",
    "2. `trip_compartment.reserved === SUM(ACTIVE allocation.pallets)`.",
    "3. Every non-`STRANDED` shipment has `SUM(ACTIVE allocation.pallets) === shipment.pallets`.",
    "4. Every `ACTIVE` allocation satisfies `trip.eta <= shipment.deliver_by`.",
    "5. `(partner_id, external_ref)` is unique where non-null.",
    "6. At most one open incident (`status <> 'COMPLETED'`) per compartment.",
    "7. At most one `APPROVED` rescue plan per incident.",
    "8. `audit_event.seq` per incident is contiguous (`1..N`) with zero gaps or duplicates.",
    "",
    "## Rescue Planning Performance (`TC-PLN-PERF-01`)",
    "",
  ];

  if (perf) {
    lines.push(
      `| Metric | Value | Target | Result |`,
      `|---|---|---|---|`,
      `| Runs | ${perf.runs} | 50 | ${perf.runs >= 50 ? "PASS" : "FAIL"} |`,
      `| p50 | ${perf.p50Ms} ms | — | INFO |`,
      `| p95 | ${perf.p95Ms} ms | < ${perf.nfrTargetP95Ms} ms | ${perf.p95Ms < perf.nfrTargetP95Ms ? "PASS" : "FAIL"} |`,
      `| max | ${perf.maxMs} ms | < ${perf.hardGateMs} ms | ${perf.maxMs < perf.hardGateMs ? "PASS" : "FAIL"} |`,
      "",
    );
  } else {
    lines.push("_`perf.json` not found._", "");
  }

  lines.push("## Mutation Checks (`M1..M12`)", "");
  if (mutations) {
    lines.push(
      `Caught **${mutations.caught} / ${mutations.total}** (survived: ${mutations.survived}, errors: ${mutations.errors}).`,
      "",
      "| ID | Mutation | Target Test(s) | Status |",
      "|---|---|---|---|",
      ...mutations.results.map(
        (r) => `| ${r.id} | ${r.name} | \`${r.expectedCatchers.join("`, `")}\` | **${r.status}** |`,
      ),
      "",
    );
  } else {
    lines.push("_`mutations.json` not found._", "");
  }

  lines.push(
    "## Known Gaps & Caveats",
    "",
    "- `FR-UI-04` (System Health & DLQ page) is covered by component tests (`SecondaryPages.test.tsx`) and live backend APIs (`/api/console/snapshot`, `/api/system/jobs/:id/retry`); no dedicated Playwright E2E spec is required since it is Priority Could.",
    "- Host port `5173` was occupied by an unrelated external process during the earlier Docker Compose smoke check; the built nginx web container was verified internally on `127.0.0.1:5173/api/health`, and the automated E2E runner uses isolated ports `5055` (API) and `5175` (Web).",
    "",
  );

  writeFileSync(OUT_PATH, lines.join("\n"), "utf8");
  console.log(`Generated ${OUT_PATH}`);
}

main();
