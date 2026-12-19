/**
 * Reversible mutation check runner (`M1..M12`).
 * Saves exact original file contents in memory, applies one mutation at a time,
 * executes its targeted test expecting non-zero exit (CAUGHT), ALWAYS restores
 * the exact original files in `finally`, and writes `packages/qa/reports/mutations.json`.
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MUTATIONS } from "./mutations";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const REPORT_PATH = path.join(REPO_ROOT, "packages", "qa", "reports", "mutations.json");

async function runCmd(cwd: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(args[0]!, args.slice(1), {
      cwd,
      stdio: "pipe",
    });
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}

async function main() {
  const results: Array<{
    id: string;
    name: string;
    expectedCatchers: string[];
    status: "CAUGHT" | "SURVIVED" | "APPLY_ERROR";
    exitCode: number;
    durationMs: number;
  }> = [];

  for (const spec of MUTATIONS) {
    const backups = new Map<string, string>();
    const start = Date.now();
    try {
      for (const edit of spec.edits) {
        const abs = path.join(REPO_ROOT, edit.file);
        if (!backups.has(abs)) {
          backups.set(abs, readFileSync(abs, "utf8"));
        }
        const current = readFileSync(abs, "utf8");
        if (!current.includes(edit.target)) {
          throw new Error(`Target snippet not found in ${edit.file} for ${spec.id}`);
        }
        writeFileSync(abs, current.replace(edit.target, edit.replacement), "utf8");
      }

      const exitCode = await runCmd(path.join(REPO_ROOT, spec.cwd), spec.command);
      const status = exitCode !== 0 ? "CAUGHT" : "SURVIVED";
      const durationMs = Date.now() - start;
      console.log(`[${spec.id}] ${status} (exit=${exitCode}, ${durationMs}ms) — ${spec.name}`);
      results.push({
        id: spec.id,
        name: spec.name,
        expectedCatchers: spec.expectedCatchers,
        status,
        exitCode,
        durationMs,
      });
    } catch (err) {
      const durationMs = Date.now() - start;
      console.error(`[${spec.id}] APPLY_ERROR:`, err);
      results.push({
        id: spec.id,
        name: spec.name,
        expectedCatchers: spec.expectedCatchers,
        status: "APPLY_ERROR",
        exitCode: -1,
        durationMs,
      });
    } finally {
      for (const [abs, original] of backups) {
        writeFileSync(abs, original, "utf8");
      }
    }
  }

  const caughtCount = results.filter((r) => r.status === "CAUGHT").length;
  const passed = caughtCount === results.length;

  writeFileSync(
    REPORT_PATH,
    `${JSON.stringify(
      {
        total: results.length,
        caught: caughtCount,
        survived: results.filter((r) => r.status === "SURVIVED").length,
        errors: results.filter((r) => r.status === "APPLY_ERROR").length,
        passed,
        measuredAt: new Date().toISOString(),
        results,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  console.log(`\nMutations summary: ${caughtCount}/${results.length} CAUGHT`);
  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
