/**
 * Traceability gate:
 * 1. Every Must (`M`) requirement ID in `docs/SRS.md` must appear in `docs/TEST-PLAN.md` traceability table.
 * 2. Every test case ID (`TC-*` / `E2E-*`) listed in `docs/TEST-PLAN.md` must exist in the actual test suite files.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const SRS_PATH = path.join(REPO_ROOT, "docs", "SRS.md");
const TEST_PLAN_PATH = path.join(REPO_ROOT, "docs", "TEST-PLAN.md");

const TEST_DIRS = [
  path.join(REPO_ROOT, "packages", "domain", "src", "__tests__"),
  path.join(REPO_ROOT, "apps", "server", "src", "__tests__"),
  path.join(REPO_ROOT, "apps", "web", "e2e"),
];

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function main() {
  const srsText = readFileSync(SRS_PATH, "utf8");
  const planText = readFileSync(TEST_PLAN_PATH, "utf8");

  // 1. Extract all Must (`| M |`) requirement IDs from SRS.md.
  const mustReqs: string[] = [];
  for (const line of srsText.split("\n")) {
    const match = line.match(/^\|\s*((?:FR|NFR)-[A-Z]+-\d+)\s*\|.*\|\s*M\s*\|$/);
    if (match) {
      mustReqs.push(match[1]!);
    }
  }

  const traceIdx = planText.indexOf("## Traceability");
  const traceSection = traceIdx >= 0 ? planText.slice(traceIdx) : "";

  const missingReqs: string[] = [];
  for (const req of mustReqs) {
    // Match exact requirement ID OR range (e.g., FR-BKG-01 to 04) in traceability section.
    const prefixMatch = req.match(/^((?:FR|NFR)-[A-Z]+)-(\d+)$/);
    if (!prefixMatch) continue;
    const prefix = prefixMatch[1]!;
    const num = Number(prefixMatch[2]!);

    const exact = new RegExp(`\\b${req}\\b`).test(traceSection);
    let inRange = false;
    const rangeRegex = new RegExp(`${prefix}-(\\d+)\\s+to\\s+(\\d+)`, "g");
    for (const m of traceSection.matchAll(rangeRegex)) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (num >= start && num <= end) {
        inRange = true;
        break;
      }
    }
    const shortListRegex = new RegExp(`${prefix}-(\\d+),\\s*(\\d+)`, "g");
    for (const m of traceSection.matchAll(shortListRegex)) {
      if (num === Number(m[1]) || num === Number(m[2])) {
        inRange = true;
        break;
      }
    }

    if (!exact && !inRange) {
      missingReqs.push(req);
    }
  }

  // 2. Collect every TC-* and E2E-* test ID declared in TEST-PLAN.md.
  const planTestIds = new Set<string>();
  for (const m of planText.matchAll(/^\|\s*((?:TC-[A-Z]+(?:-[A-Z]+)?-\d+)|(?:E2E-[A-Z0-9-]+))\s*\|/gm)) {
    planTestIds.add(m[1]!);
  }

  // 3. Collect actual implemented test text across suites.
  const allTestCorpus = TEST_DIRS.flatMap(collectFiles)
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");

  const missingTests: string[] = [];
  for (const id of planTestIds) {
    if (!allTestCorpus.includes(id)) {
      missingTests.push(id);
    }
  }

  console.log(`SRS Must requirements checked: ${mustReqs.length}`);
  console.log(`TEST-PLAN.md test IDs checked: ${planTestIds.size}`);

  if (missingReqs.length > 0 || missingTests.length > 0) {
    if (missingReqs.length > 0) {
      console.error(`Missing SRS Must requirements in traceability:`, missingReqs);
    }
    if (missingTests.length > 0) {
      console.error(`Missing TEST-PLAN.md test IDs in test files:`, missingTests);
    }
    process.exit(1);
  }

  console.log("TRACEABILITY PASS: 100% Must requirements mapped & all test IDs present.");
}

main();
